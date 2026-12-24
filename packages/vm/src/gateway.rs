//! The front door: one process on port 80 that takes every request for
//! `http://<name>.appliance.localhost` to the VM or cluster app it names.
//!
//! It is a process of its own, not part of any VM's, so stopping one VM
//! never drops another's connections. Running VMs start it when it is
//! missing (`keep_running`), and it leaves once none is left.
//!
//! What it promises, since it stands between browsers and code nobody
//! here has read:
//! - Only this computer can connect.
//! - Only names it knows are answered. A page elsewhere that points its own
//!   domain at 127.0.0.1 gets nothing.
//! - Every request is parsed and written out afresh, and routed by its own
//!   name, so nothing can ride along to another VM on a shared connection.
//! - An app cannot set cookies for its neighbours, or be told a false
//!   `X-Forwarded-*` by a client.
//! - No VM can use up the connections of another.
//!
//! People also type `<vm>.appliance.local`. That name is announced to this
//! computer alone and answered with a redirect, because browsers keep
//! encryption, service workers and the like from plain-http pages outside
//! `localhost`, and dev servers refuse names they do not know.

use crate::ports::{is_label, web_port, DOMAIN, LOCAL_DOMAIN};
use crate::spec::VmPaths;
use anyhow::{bail, Context as _, Result};
use bytes::Bytes;
use http_body_util::{combinators::BoxBody, BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::{self, HeaderMap, HeaderName, HeaderValue};
use hyper::{Method, Request, Response, StatusCode, Uri, Version};
use hyper_util::client::legacy::connect::{Connected, Connection};
use hyper_util::client::legacy::Client;
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use std::collections::BTreeMap;
use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::os::fd::FromRawFd;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex, RwLock};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

const PORT: u16 = 80;
/// Browser connections open at once; more wait to be accepted.
const MAX_CLIENTS: usize = 1024;
/// Connections into one VM, below what its relay allows (`shell.rs`) so
/// that `localhost:<port>` still works beside a busy page.
const MAX_PER_TARGET: usize = 96;
/// Shorter than dev servers keep an idle connection (Node: 5 s), so one is
/// never reused just as the server hangs up.
const IDLE: Duration = Duration::from_secs(2);
const DIAL_PATIENCE: Duration = Duration::from_secs(30);
/// How long to stay with nothing to route.
const LINGER: Duration = Duration::from_secs(15);
/// On every answer of our own, so we can tell ourselves from another
/// program on port 80.
const MARK: &str = "x-appliance";

type Body = BoxBody<Bytes, hyper::Error>;

// --- Where names lead --------------------------------------------------

#[derive(Default)]
struct Routes {
    vms: BTreeMap<String, Vm>,
    /// The cluster's own ingress here. It knows its apps' names; we do not.
    cluster: Option<u16>,
}

struct Vm {
    agent: PathBuf,
    /// The port its bare name opens.
    web: Option<u16>,
    ports: Vec<u16>,
}

impl Routes {
    fn read() -> Routes {
        let running: Vec<_> =
            crate::store::list_specs().into_iter().filter(|spec| crate::store::read_live_pid(&spec.name).is_some()).collect();
        let clusters = || running.iter().filter(|spec| spec.cluster);
        let cluster = clusters().find(|spec| spec.name == "appliance").or_else(|| clusters().next()).map(|spec| spec.host_port);
        let vms = running
            .iter()
            .filter(|spec| spec.forward_ports && is_label(&spec.name))
            .map(|spec| {
                let paths = VmPaths::for_name(&spec.name);
                let forwards = crate::ports::current(&paths.ports_status());
                let vm = Vm {
                    agent: paths.ports_sock(),
                    web: web_port(spec.web_port, &forwards),
                    ports: forwards.iter().map(|forward| forward.guest).collect(),
                };
                (spec.name.clone(), vm)
            })
            .collect();
        Routes { vms, cluster }
    }

    fn is_empty(&self) -> bool {
        self.vms.is_empty() && self.cluster.is_none()
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Go {
    /// An address only our connector understands: `vm.<name>` or `cluster`.
    To(String),
    Redirect(String),
    Say(StatusCode, String),
}

fn decide(host: &str, page: &str, routes: &Routes) -> Go {
    let host = host.to_ascii_lowercase();
    let host = host.strip_suffix(":80").unwrap_or(&host);
    if let Some(name) = host.strip_suffix(LOCAL_DOMAIN).filter(|name| is_label(name)) {
        return Go::Redirect(format!("http://{name}{DOMAIN}{page}"));
    }
    let Some(name) = host.strip_suffix(DOMAIN).filter(|name| is_label(name)) else {
        return Go::Say(
            StatusCode::MISDIRECTED_REQUEST,
            format!("Open http://<name>{DOMAIN} to see what a VM or app is showing.\n"),
        );
    };
    // `api` is the control plane's, whatever a VM is called.
    let vm = routes.vms.get(name).filter(|_| name != "api" || routes.cluster.is_none());
    let Some(vm) = vm else {
        return match routes.cluster {
            Some(port) => Go::To(format!("cluster:{port}")),
            None => Go::Say(StatusCode::BAD_GATEWAY, format!("Nothing called '{name}' is running.\n")),
        };
    };
    match vm.web {
        Some(port) => Go::To(format!("vm.{name}:{port}")),
        None if vm.ports.is_empty() => Go::Say(StatusCode::BAD_GATEWAY, format!("Nothing is running in '{name}' yet.\n")),
        None => {
            let ports: String = vm.ports.iter().map(|port| format!("  http://{name}{DOMAIN}:{port}\n")).collect();
            Go::Say(
                StatusCode::BAD_GATEWAY,
                format!("'{name}' has several servers:\n{ports}Choose the one to open here:  appliance-vm ports {name} --web <port>\n"),
            )
        }
    }
}

// --- Connections to them -----------------------------------------------

trait Io: AsyncRead + AsyncWrite + Send {}
impl<T: AsyncRead + AsyncWrite + Send> Io for T {}

/// A connection to a VM or the cluster, holding its place until it closes.
struct Link {
    io: Pin<Box<dyn Io>>,
    _place: OwnedSemaphorePermit,
}

impl AsyncRead for Link {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        self.io.as_mut().poll_read(cx, buf)
    }
}

impl AsyncWrite for Link {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        self.io.as_mut().poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        self.io.as_mut().poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        self.io.as_mut().poll_shutdown(cx)
    }
}

impl Connection for Link {
    fn connected(&self) -> Connected {
        Connected::new()
    }
}

#[derive(Clone)]
struct Connector {
    routes: Arc<RwLock<Routes>>,
    places: Arc<Mutex<BTreeMap<String, Arc<Semaphore>>>>,
}

impl tower_service::Service<Uri> for Connector {
    type Response = TokioIo<Link>;
    type Error = std::io::Error;
    type Future = Pin<Box<dyn std::future::Future<Output = std::io::Result<TokioIo<Link>>> + Send>>;

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, to: Uri) -> Self::Future {
        let host = to.host().unwrap_or_default().to_string();
        let port = to.port_u16().unwrap_or_default();
        let agent = host
            .strip_prefix("vm.")
            .and_then(|name| self.routes.read().unwrap().vms.get(name).map(|vm| vm.agent.clone()));
        let places = self.places.lock().unwrap().entry(host.clone()).or_insert_with(|| Arc::new(Semaphore::new(MAX_PER_TARGET))).clone();
        Box::pin(async move {
            let dial = async {
                let place = places.acquire_owned().await.map_err(std::io::Error::other)?;
                let io: Pin<Box<dyn Io>> = match agent {
                    Some(agent) => Box::pin(dial_vm(&agent, port).await?),
                    None if host == "cluster" => {
                        let stream = tokio::net::TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await?;
                        let _ = stream.set_nodelay(true);
                        Box::pin(stream)
                    }
                    None => return Err(ErrorKind::NotFound.into()),
                };
                Ok(TokioIo::new(Link { io, _place: place }))
            };
            tokio::time::timeout(DIAL_PATIENCE, dial).await.map_err(|_| std::io::Error::from(ErrorKind::TimedOut))?
        })
    }
}

/// Ask a VM's port agent for one of its ports (see `ports.rs`).
async fn dial_vm(agent: &std::path::Path, port: u16) -> std::io::Result<tokio::net::UnixStream> {
    let mut stream = loop {
        match tokio::net::UnixStream::connect(agent).await {
            // Its queue is full; the caller's time limit ends this.
            Err(e) if e.kind() == ErrorKind::ConnectionRefused => tokio::time::sleep(Duration::from_millis(10)).await,
            done => break done?,
        }
    };
    stream.write_all(format!("tcp {port}\n").as_bytes()).await?;
    let mut answer = [0u8; 3];
    stream.read_exact(&mut answer).await?;
    if &answer != b"ok\n" {
        return Err(ErrorKind::ConnectionRefused.into());
    }
    Ok(stream)
}

// --- Requests ----------------------------------------------------------

#[derive(Clone)]
struct Gateway {
    routes: Arc<RwLock<Routes>>,
    client: Client<Connector, Incoming>,
}

impl Gateway {
    fn new(routes: Arc<RwLock<Routes>>) -> Self {
        let connector = Connector { routes: routes.clone(), places: Default::default() };
        let client = Client::builder(TokioExecutor::new())
            .pool_timer(TokioTimer::new())
            .pool_idle_timeout(IDLE)
            .set_host(false)
            .build(connector);
        Gateway { routes, client }
    }

    async fn serve(self, listener: tokio::net::TcpListener) {
        let places = Arc::new(Semaphore::new(MAX_CLIENTS));
        loop {
            let place = places.clone().acquire_owned().await;
            let (stream, peer) = match listener.accept().await {
                Ok(accepted) => accepted,
                Err(_) => {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
            };
            if !peer.ip().to_canonical().is_loopback() {
                continue;
            }
            let _ = stream.set_nodelay(true);
            let gateway = self.clone();
            tokio::spawn(async move {
                let _place = place;
                let service = hyper::service::service_fn(move |request| {
                    let gateway = gateway.clone();
                    async move { Ok::<_, std::convert::Infallible>(gateway.answer(request).await) }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .timer(TokioTimer::new())
                    .header_read_timeout(Duration::from_secs(30))
                    .max_buf_size(64 * 1024)
                    .serve_connection(TokioIo::new(stream), service)
                    .with_upgrades()
                    .await;
            });
        }
    }

    async fn answer(&self, mut request: Request<Incoming>) -> Response<Body> {
        let Some(host) = host_of(&request) else {
            return say(StatusCode::BAD_REQUEST, "One Host header, please.\n");
        };
        if matches!(*request.method(), Method::CONNECT | Method::TRACE) {
            return say(StatusCode::METHOD_NOT_ALLOWED, "");
        }
        let page = request.uri().path_and_query().map_or("/", |page| page.as_str()).to_string();
        let page = if page.starts_with('/') { page } else { "/".to_string() };
        let target = match decide(&host, &page, &self.routes.read().unwrap()) {
            Go::To(target) => target,
            Go::Say(status, text) => return say(status, &text),
            Go::Redirect(address) => {
                let mut response = say(StatusCode::TEMPORARY_REDIRECT, "");
                match HeaderValue::try_from(address) {
                    Ok(address) => response.headers_mut().insert(header::LOCATION, address),
                    Err(_) => return say(StatusCode::BAD_REQUEST, ""),
                };
                return response;
            }
        };
        let Ok(uri) = format!("http://{target}{page}").parse::<Uri>() else {
            return say(StatusCode::BAD_REQUEST, "");
        };
        *request.uri_mut() = uri;
        *request.version_mut() = Version::HTTP_11;
        let browser = upgrade_of(request.headers()).map(|protocol| (protocol, hyper::upgrade::on(&mut request)));
        strip(request.headers_mut());
        let headers = request.headers_mut();
        for name in ["forwarded", "x-real-ip", "x-forwarded-port", "x-forwarded-prefix", "x-forwarded-server", "expect"] {
            headers.remove(name);
        }
        headers.insert("x-forwarded-for", HeaderValue::from_static("127.0.0.1"));
        headers.insert("x-forwarded-proto", HeaderValue::from_static("http"));
        if let Some(host) = headers.get(header::HOST).cloned() {
            headers.insert("x-forwarded-host", host);
        }
        if let Some((protocol, _)) = &browser {
            ask_upgrade(headers, protocol.clone());
        }

        let mut response = match self.client.request(request).await {
            Ok(response) => response,
            Err(_) => return say(StatusCode::BAD_GATEWAY, "It is not answering. It may still be starting; try again in a moment.\n"),
        };
        keep_cookies_home(response.headers_mut(), &host);
        if response.status() == StatusCode::SWITCHING_PROTOCOLS {
            let (Some((_, browser)), Some(protocol)) = (browser, upgrade_of(response.headers())) else {
                return say(StatusCode::BAD_GATEWAY, "");
            };
            let server = hyper::upgrade::on(&mut response);
            tokio::spawn(async move {
                if let (Ok(browser), Ok(server)) = tokio::join!(browser, server) {
                    let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(browser), &mut TokioIo::new(server)).await;
                }
            });
            strip(response.headers_mut());
            ask_upgrade(response.headers_mut(), protocol);
        } else {
            strip(response.headers_mut());
        }
        response.map(|body| body.boxed())
    }
}

fn say(status: StatusCode, text: &str) -> Response<Body> {
    let mut response = Response::new(Full::new(Bytes::from(text.to_string())).map_err(|never| match never {}).boxed());
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(MARK, HeaderValue::from_static("gateway"));
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// The one name a request is for. Two answers would let it be routed as
/// one and understood as the other.
fn host_of<B>(request: &Request<B>) -> Option<String> {
    let mut hosts = request.headers().get_all(header::HOST).iter();
    let host = hosts.next()?.to_str().ok()?;
    if hosts.next().is_some() {
        return None;
    }
    let agrees = request.uri().authority().is_none_or(|authority| authority.as_str().eq_ignore_ascii_case(host));
    agrees.then(|| host.to_string())
}

fn upgrade_of(headers: &HeaderMap) -> Option<HeaderValue> {
    let asks = headers.get_all(header::CONNECTION).iter().filter_map(|value| value.to_str().ok()).flat_map(|value| value.split(','));
    asks.into_iter().any(|word| word.trim().eq_ignore_ascii_case("upgrade")).then(|| headers.get(header::UPGRADE).cloned())?
}

fn ask_upgrade(headers: &mut HeaderMap, protocol: HeaderValue) {
    headers.insert(header::CONNECTION, HeaderValue::from_static("upgrade"));
    headers.insert(header::UPGRADE, protocol);
}

/// Drop what concerns one connection only, not the message.
fn strip(headers: &mut HeaderMap) {
    let named: Vec<HeaderName> = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .filter_map(|name| name.trim().parse().ok())
        // Naming these would hide from the app what we checked or set.
        .filter(|name: &HeaderName| *name != header::HOST && *name != header::CONTENT_LENGTH)
        .collect();
    for name in named {
        headers.remove(name);
    }
    for name in ["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"] {
        headers.remove(name);
    }
}

/// Every app shares the end of its address with its neighbours, so a cookie
/// for "appliance.localhost" would reach them all. Keep it to the app.
fn keep_cookies_home(headers: &mut HeaderMap, host: &str) {
    let host = host.to_ascii_lowercase();
    let host = host.split(':').next().unwrap_or_default();
    let cookies: Vec<HeaderValue> = headers.get_all(header::SET_COOKIE).iter().cloned().collect();
    headers.remove(header::SET_COOKIE);
    for cookie in cookies {
        let kept: Vec<&[u8]> = cookie
            .as_bytes()
            .split(|byte| *byte == b';')
            .enumerate()
            .filter(|(i, part)| {
                let part = String::from_utf8_lossy(part).trim().to_ascii_lowercase();
                let domain = part.split_once('=').filter(|(key, _)| *i > 0 && key.trim() == "domain").map(|(_, value)| value.trim());
                domain.is_none_or(|domain| domain.trim_start_matches('.') == host)
            })
            .map(|(_, part)| part)
            .collect();
        if let Ok(value) = HeaderValue::from_bytes(&kept.join(&b';')) {
            headers.append(header::SET_COOKIE, value);
        }
    }
}

// --- The process -------------------------------------------------------

/// Run until no VM needs it.
pub fn run() -> Result<()> {
    let listener = listen().context("port 80 is in use on this computer")?;
    let routes = Arc::new(RwLock::new(Routes::read()));
    let shared = routes.clone();
    std::thread::spawn(move || watch(&shared));
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?;
    runtime.block_on(async {
        let listener = tokio::net::TcpListener::from_std(listener)?;
        Gateway::new(routes).serve(listener).await;
        Ok(())
    })
}

/// Keep the routes and names current, and leave when done or replaced.
fn watch(routes: &RwLock<Routes>) {
    let version = our_file();
    let mut names: BTreeMap<String, LocalName> = BTreeMap::new();
    let mut needed = Instant::now();
    loop {
        let now = Routes::read();
        names.retain(|name, announced| now.vms.contains_key(name) && announced.is_alive());
        for name in now.vms.keys() {
            if !names.contains_key(name) {
                if let Some(announced) = LocalName::announce(name) {
                    names.insert(name.clone(), announced);
                }
            }
        }
        if !now.is_empty() {
            needed = Instant::now();
        }
        *routes.write().unwrap() = now;
        // A running VM starts the new version right away.
        if needed.elapsed() > LINGER || our_file().is_some_and(|file| version.is_some_and(|version| version != file)) {
            std::process::exit(0);
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

fn our_file() -> Option<(u64, std::time::SystemTime)> {
    use std::os::unix::fs::MetadataExt;
    let file = std::fs::metadata(std::env::current_exe().ok()?).ok()?;
    Some((file.ino(), file.modified().ok()?))
}

/// Port 80, for this computer only. macOS lets anyone have it, but only on
/// every address at once; tying the socket to the loopback interface keeps
/// the network out.
fn listen() -> Result<std::net::TcpListener> {
    if crate::ports::is_answered(PORT) {
        bail!("something answers there already");
    }
    unsafe {
        let fd = libc::socket(libc::AF_INET6, libc::SOCK_STREAM, 0);
        if fd < 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        let listener = std::net::TcpListener::from_raw_fd(fd);
        let loopback = libc::if_nametoindex(c"lo0".as_ptr());
        let set = |level: i32, option: i32, value: libc::c_int| {
            let size = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
            libc::setsockopt(fd, level, option, (&value as *const libc::c_int).cast(), size) == 0
        };
        let mut address: libc::sockaddr_in6 = std::mem::zeroed();
        address.sin6_len = std::mem::size_of::<libc::sockaddr_in6>() as u8;
        address.sin6_family = libc::AF_INET6 as u8;
        address.sin6_port = PORT.to_be();
        let ready = libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) == 0
            && loopback != 0
            && set(libc::SOL_SOCKET, libc::SO_REUSEADDR, 1)
            && set(libc::IPPROTO_IPV6, libc::IPV6_V6ONLY, 0)
            && set(libc::IPPROTO_IPV6, libc::IPV6_BOUND_IF, loopback as libc::c_int)
            && libc::bind(fd, (&address as *const libc::sockaddr_in6).cast(), address.sin6_len.into()) == 0
            && libc::listen(fd, 1024) == 0;
        if !ready {
            return Err(std::io::Error::last_os_error().into());
        }
        listener.set_nonblocking(true)?;
        Ok(listener)
    }
}

/// Start the gateway whenever this VM needs it and nothing has port 80,
/// for as long as this VM's process lives.
pub fn keep_running(vm: String) {
    std::thread::spawn(move || {
        let mut child: Option<std::process::Child> = None;
        let mut tried: Option<Instant> = None;
        loop {
            std::thread::sleep(Duration::from_secs(1));
            // Also lets a finished one go.
            if child.as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(None))) {
                continue;
            }
            let needed = matches!(crate::store::load_spec(&vm), Ok(Some(spec)) if spec.forward_ports || spec.cluster);
            let lately = tried.is_some_and(|at| at.elapsed() < Duration::from_secs(5));
            if needed && !lately && !crate::ports::is_answered(PORT) {
                tried = Some(Instant::now());
                child = start().map_err(|e| crate::bringup::hostlog(&format!("gateway: {e:#}"))).ok();
            }
        }
    });
}

fn start() -> Result<std::process::Child> {
    use std::os::unix::process::CommandExt;
    let root = crate::store::vm_root();
    let home = root.parent().context("no home folder")?;
    let log = std::fs::File::create(home.join("gateway.log")).context("create gateway.log")?;
    let mut command = std::process::Command::new(std::env::current_exe()?);
    // It needs nothing of ours but the way home.
    command.arg("gateway").env_clear().current_dir("/").process_group(0);
    if let Some(home) = std::env::var_os("HOME") {
        command.env("HOME", home);
    }
    command.stdin(std::process::Stdio::null()).stdout(log.try_clone()?).stderr(log);
    command.spawn().context("start the gateway")
}

/// Whether port 80 here is ours.
pub fn is_running() -> bool {
    let ask = || -> std::io::Result<String> {
        let address = SocketAddr::new(Ipv4Addr::LOCALHOST.into(), PORT);
        let mut stream = std::net::TcpStream::connect_timeout(&address, Duration::from_millis(500))?;
        stream.set_read_timeout(Some(Duration::from_secs(1)))?;
        stream.write_all(b"GET / HTTP/1.1\r\nHost: appliance.localhost\r\nConnection: close\r\n\r\n")?;
        // All of it: one read may hold only the first few bytes.
        let mut answer = Vec::new();
        stream.take(4096).read_to_end(&mut answer)?;
        Ok(String::from_utf8_lossy(&answer).to_ascii_lowercase())
    };
    ask().is_ok_and(|answer| answer.contains(&format!("\r\n{MARK}: gateway\r\n")))
}

// --- `.local` names ----------------------------------------------------

/// `<vm>.appliance.local`, known to this computer alone for as long as
/// this value lives. The network is never told.
struct LocalName(*mut std::ffi::c_void);

type Registered = extern "C" fn(*mut std::ffi::c_void, *mut std::ffi::c_void, u32, i32, *mut std::ffi::c_void);
extern "C" fn registered(_: *mut std::ffi::c_void, _: *mut std::ffi::c_void, _: u32, _: i32, _: *mut std::ffi::c_void) {}

// macOS's own name service (dns_sd.h), part of libSystem.
extern "C" {
    fn DNSServiceCreateConnection(service: *mut *mut std::ffi::c_void) -> i32;
    fn DNSServiceRegisterRecord(
        service: *mut std::ffi::c_void,
        record: *mut *mut std::ffi::c_void,
        flags: u32,
        interface: u32,
        name: *const std::ffi::c_char,
        kind: u16,
        class: u16,
        length: u16,
        data: *const std::ffi::c_void,
        ttl: u32,
        done: Registered,
        context: *mut std::ffi::c_void,
    ) -> i32;
    fn DNSServiceRefSockFD(service: *mut std::ffi::c_void) -> i32;
    fn DNSServiceProcessResult(service: *mut std::ffi::c_void) -> i32;
    fn DNSServiceRefDeallocate(service: *mut std::ffi::c_void);
}

impl LocalName {
    fn announce(vm: &str) -> Option<LocalName> {
        const UNIQUE: u32 = 0x20;
        const THIS_COMPUTER_ONLY: u32 = u32::MAX;
        let name = std::ffi::CString::new(format!("{vm}{LOCAL_DOMAIN}")).ok()?;
        let mut service = std::ptr::null_mut();
        if unsafe { DNSServiceCreateConnection(&mut service) } != 0 {
            return None;
        }
        let this = LocalName(service);
        // Both kinds: with one missing, every lookup waits five seconds.
        let (v4, v6) = (Ipv4Addr::LOCALHOST.octets(), Ipv6Addr::LOCALHOST.octets());
        for (kind, data) in [(1, &v4[..]), (28, &v6[..])] {
            let mut record = std::ptr::null_mut();
            let failed = unsafe {
                DNSServiceRegisterRecord(
                    service,
                    &mut record,
                    UNIQUE,
                    THIS_COMPUTER_ONLY,
                    name.as_ptr(),
                    kind,
                    1,
                    data.len() as u16,
                    data.as_ptr().cast(),
                    60,
                    registered,
                    std::ptr::null_mut(),
                )
            };
            if failed != 0 {
                return None;
            }
        }
        Some(this)
    }

    /// False once the name service has restarted and forgotten us.
    fn is_alive(&self) -> bool {
        let mut poll = libc::pollfd { fd: unsafe { DNSServiceRefSockFD(self.0) }, events: libc::POLLIN, revents: 0 };
        unsafe { libc::poll(&mut poll, 1, 0) <= 0 || DNSServiceProcessResult(self.0) == 0 }
    }
}

impl Drop for LocalName {
    fn drop(&mut self) {
        unsafe { DNSServiceRefDeallocate(self.0) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vm(agent: &str, web: Option<u16>, ports: &[u16]) -> Vm {
        Vm { agent: agent.into(), web, ports: ports.to_vec() }
    }

    fn routes() -> Routes {
        let vms = [
            ("formsg", vm("", Some(5173), &[1080, 5173])),
            ("many", vm("", None, &[3000, 4000])),
            ("quiet", vm("", None, &[])),
            ("api", vm("", Some(3000), &[3000])),
        ];
        Routes { vms: vms.into_iter().map(|(name, vm)| (name.to_string(), vm)).collect(), cluster: Some(8081) }
    }

    #[test]
    fn each_name_leads_to_its_own_place_and_unknown_domains_nowhere() {
        let routes = routes();
        let go = |host| decide(host, "/a?b", &routes);
        assert_eq!(go("formsg.appliance.localhost"), Go::To("vm.formsg:5173".into()));
        assert_eq!(go("FormSG.appliance.localhost:80"), Go::To("vm.formsg:5173".into()));
        assert_eq!(go("shop-dev.appliance.localhost"), Go::To("cluster:8081".into()));
        // A VM cannot stand in for the control plane by its name.
        assert_eq!(go("api.appliance.localhost"), Go::To("cluster:8081".into()));
        assert_eq!(go("formsg.appliance.local"), Go::Redirect("http://formsg.appliance.localhost/a?b".into()));
        for host in ["evil.test", "localhost", "127.0.0.1", "formsg.appliance.localhost.evil.test", "a.b.appliance.localhost", "formsg.appliance.localhost:81"] {
            assert!(matches!(go(host), Go::Say(StatusCode::MISDIRECTED_REQUEST, _)), "{host}");
        }
        assert!(matches!(go("many.appliance.localhost"), Go::Say(_, text) if text.contains(":4000")));
        assert!(matches!(go("quiet.appliance.localhost"), Go::Say(_, text) if text.contains("yet")));
        let alone = Routes { cluster: None, ..routes };
        assert!(matches!(decide("shop-dev.appliance.localhost", "/", &alone), Go::Say(StatusCode::BAD_GATEWAY, _)));
    }

    #[test]
    fn cookies_stay_with_the_app_that_set_them() {
        let mut headers = HeaderMap::new();
        for cookie in ["a=1; Domain=appliance.localhost; Path=/", "b=2; domain=.LOCALHOST", "c=3; Domain=formsg.appliance.localhost; Secure", "domain=x; HttpOnly"] {
            headers.append(header::SET_COOKIE, HeaderValue::from_static(cookie));
        }
        keep_cookies_home(&mut headers, "formsg.appliance.localhost:80");
        let kept: Vec<_> = headers.get_all(header::SET_COOKIE).iter().map(|value| value.to_str().unwrap()).collect();
        assert_eq!(kept, ["a=1; Path=/", "b=2", "c=3; Domain=formsg.appliance.localhost; Secure", "domain=x; HttpOnly"]);
    }

    /// Two VMs behind a real gateway: what each server heard comes back.
    #[test]
    fn requests_on_one_connection_each_reach_the_vm_they_name() {
        let dir = PathBuf::from(format!("/tmp/apgw-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut vms = BTreeMap::new();
        for name in ["one", "two"] {
            let agent = dir.join(name);
            let listener = std::os::unix::net::UnixListener::bind(&agent).unwrap();
            std::thread::spawn(move || {
                for stream in listener.incoming() {
                    std::thread::spawn(move || speak(name, stream.unwrap()));
                }
            });
            vms.insert(name.to_string(), vm(agent.to_str().unwrap(), Some(3000), &[3000]));
        }
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        let address = runtime.block_on(async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            tokio::spawn(Gateway::new(Arc::new(RwLock::new(Routes { vms, cluster: None }))).serve(listener));
            address
        });
        let connect = || {
            let stream = std::net::TcpStream::connect(address).unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
            stream
        };

        let mut browser = connect();
        for name in ["one", "two", "one"] {
            write!(browser, "GET /{name} HTTP/1.1\r\nHost: {name}.appliance.localhost\r\nX-Forwarded-For: 6.6.6.6\r\nConnection: x-secret\r\nX-Secret: 1\r\n\r\n").unwrap();
            let heard = message(&mut browser).to_ascii_lowercase();
            assert!(heard.contains(&format!("{name} heard get /{name} http/1.1")), "{heard}");
            assert!(heard.contains(&format!("\r\nhost: {name}.appliance.localhost\r\n")), "{heard}");
            assert!(heard.contains("x-forwarded-for: 127.0.0.1\r\n") && !heard.contains("6.6.6.6") && !heard.contains("x-secret"), "{heard}");
        }

        // Two hosts, or a length and chunks at once, must not get through as
        // anything but one plain request.
        let mut browser = connect();
        write!(browser, "GET / HTTP/1.1\r\nHost: one.appliance.localhost\r\nHost: two.appliance.localhost\r\n\r\n").unwrap();
        assert!(message(&mut browser).starts_with("HTTP/1.1 400"));
        let mut browser = connect();
        write!(browser, "GET http://two.appliance.localhost/ HTTP/1.1\r\nHost: one.appliance.localhost\r\n\r\n").unwrap();
        assert!(message(&mut browser).starts_with("HTTP/1.1 400"));

        let mut browser = connect();
        write!(browser, "POST / HTTP/1.1\r\nHost: one.appliance.localhost\r\nContent-Length: 40\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n").unwrap();
        let answer = message(&mut browser).to_ascii_lowercase();
        let heard = answer.split_once("\r\n\r\n").unwrap().1;
        assert!(answer.starts_with("http/1.1 400") || heard.contains("transfer-encoding: chunked") != heard.contains("content-length"), "{answer}");

        // A WebSocket-like connection carries bytes both ways.
        let mut browser = connect();
        write!(browser, "GET /up HTTP/1.1\r\nHost: two.appliance.localhost\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n").unwrap();
        let head = message(&mut browser).to_ascii_lowercase();
        assert!(head.starts_with("http/1.1 101") && head.contains("upgrade: echo"), "{head}");
        browser.write_all(b"ping").unwrap();
        let mut back = [0u8; 4];
        browser.read_exact(&mut back).unwrap();
        assert_eq!(&back, b"ping");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A VM's port agent with a server behind it that repeats what it hears.
    fn speak(name: &str, mut stream: std::os::unix::net::UnixStream) {
        let mut line = Vec::new();
        let mut byte = [0u8; 1];
        while line.last() != Some(&b'\n') {
            stream.read_exact(&mut byte).unwrap();
            line.push(byte[0]);
        }
        assert_eq!(line, b"tcp 3000\n");
        stream.write_all(b"ok\n").unwrap();
        loop {
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                if stream.read_exact(&mut byte).is_err() {
                    return;
                }
                head.push(byte[0]);
            }
            let head = String::from_utf8(head).unwrap();
            if head.starts_with("GET /up") {
                stream.write_all(b"HTTP/1.1 101 Switching Protocols\r\nConnection: upgrade\r\nUpgrade: echo\r\n\r\n").unwrap();
                let mut copy = stream.try_clone().unwrap();
                let _ = std::io::copy(&mut stream, &mut copy);
                return;
            }
            let body = format!("{name} heard {head}");
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        }
    }

    fn message(stream: &mut std::net::TcpStream) -> String {
        let mut text = Vec::new();
        let mut byte = [0u8; 1];
        while !text.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).unwrap();
            text.push(byte[0]);
        }
        let head = String::from_utf8(text).unwrap();
        let length = head.to_ascii_lowercase().split("content-length: ").nth(1).map_or(0, |rest| rest.lines().next().unwrap().parse().unwrap());
        let mut body = vec![0u8; length];
        stream.read_exact(&mut body).unwrap();
        head + &String::from_utf8(body).unwrap()
    }
}
