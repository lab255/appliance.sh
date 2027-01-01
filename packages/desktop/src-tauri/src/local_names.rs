//! Requests to names under `.localhost`, such as `http://api.appliance.localhost:8081`.
//! They are this computer (RFC 6761), but not every system knows them: macOS 15 does
//! not. So nothing here asks the system, or a proxy: there are only 127.0.0.1 and ::1.
//!
//! The web view asks the system, so on macOS and Linux the console's page hands these
//! requests over to here: see `src/local-names.ts`. On Windows the web view finds the
//! names itself. The server is asked by its name, as before, and so is its certificate.

/// Only names under `.localhost`. An address, and `localhost` itself, need no help.
fn is_local(url: &tauri::Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url
            .host_str()
            .is_some_and(|name| name.ends_with(".localhost"))
}

/// What curl needs to find such a name. The VMs' ports are only ever at 127.0.0.1.
pub fn curl_args(url: &str) -> Vec<String> {
    let Some(url) = tauri::Url::parse(url).ok().filter(is_local) else {
        return Vec::new();
    };
    let name = url.host_str().unwrap_or_default();
    let port = url.port_or_known_default().unwrap_or_default();
    vec![
        "--resolve".into(),
        format!("{name}:{port}:127.0.0.1"),
        "--noproxy".into(),
        name.into(),
    ]
}

#[cfg(unix)]
mod command {
    use super::is_local;
    use crate::switch::main_window;
    use base64::Engine as _;
    use reqwest::dns::{Addrs, Name, Resolve, Resolving};
    use reqwest::redirect::Policy;
    use std::collections::HashMap;
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
    use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
    use tauri::async_runtime::JoinHandle;
    use tauri::ipc::{Channel, InvokeResponseBody};

    type Failure = Box<dyn std::error::Error + Send + Sync>;

    /// Knows no other names, so nothing that is asked for here leaves this computer.
    struct Loopback;

    impl Resolve for Loopback {
        fn resolve(&self, name: Name) -> Resolving {
            let found = if name.as_str().ends_with(".localhost") {
                let addresses = [
                    SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
                    SocketAddr::from((Ipv6Addr::LOCALHOST, 0)),
                ];
                Ok(Box::new(addresses.into_iter()) as Addrs)
            } else {
                Err(Failure::from("not a name of this computer"))
            };
            Box::pin(std::future::ready(found))
        }
    }

    static CLIENT: LazyLock<Result<reqwest::Client, String>> = LazyLock::new(|| {
        reqwest::Client::builder()
            .dns_resolver(Arc::new(Loopback))
            .no_proxy()
            .redirect(Policy::custom(|to| {
                if to.previous().len() > 20 {
                    to.error("too many redirects")
                } else if is_local(to.url()) {
                    to.follow()
                } else {
                    to.error("a redirect to somewhere else")
                }
            }))
            .build()
            .map_err(|error| error.to_string())
    });

    #[derive(serde::Deserialize)]
    pub struct Asked {
        pub(super) url: String,
        pub(super) method: String,
        pub(super) headers: Vec<(String, String)>,
        /// In base64.
        pub(super) body: Option<String>,
    }

    #[derive(serde::Serialize)]
    struct Head {
        status: u16,
        #[serde(rename = "statusText")]
        status_text: &'static str,
        headers: Vec<(String, String)>,
    }

    #[derive(Default)]
    struct Running {
        last: u64,
        all: HashMap<u64, JoinHandle<()>>,
    }

    static RUNNING: LazyLock<Mutex<Running>> = LazyLock::new(Default::default);

    fn running() -> MutexGuard<'static, Running> {
        RUNNING.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn json(value: &impl serde::Serialize) -> Result<InvokeResponseBody, Failure> {
        Ok(InvokeResponseBody::Json(serde_json::to_string(value)?))
    }

    /// Sends the head of the answer, and then its body as it comes.
    pub(super) async fn answer(
        asked: Asked,
        page: &Channel<InvokeResponseBody>,
    ) -> Result<(), Failure> {
        let url = tauri::Url::parse(&asked.url)?;
        if !is_local(&url) {
            return Err("only for names under .localhost".into());
        }
        let method = reqwest::Method::from_bytes(asked.method.as_bytes())?;
        let mut request = CLIENT
            .as_ref()
            .map_err(String::as_str)?
            .request(method, url);
        for (name, value) in asked.headers {
            // The server is asked by the name in the URL, whatever the page says.
            if !name.eq_ignore_ascii_case("host") {
                request = request.header(name, value);
            }
        }
        if let Some(body) = asked.body {
            request = request.body(base64::engine::general_purpose::STANDARD.decode(body)?);
        }
        let mut response = request.send().await?;
        let text = |value: &[u8]| value.iter().map(|byte| *byte as char).collect::<String>();
        page.send(json(&Head {
            status: response.status().as_u16(),
            status_text: response.status().canonical_reason().unwrap_or_default(),
            headers: response
                .headers()
                .iter()
                .map(|(name, value)| (name.to_string(), text(value.as_bytes())))
                .collect(),
        })?)?;
        while let Some(part) = response.chunk().await? {
            page.send(InvokeResponseBody::Raw(part.into()))?;
        }
        Ok(())
    }

    /// What went wrong, down to its cause. None of it has the headers or the body.
    fn reason(error: &dyn std::error::Error) -> String {
        let mut all = error.to_string();
        let mut next = error.source();
        while let Some(cause) = next {
            all = format!("{all}: {cause}");
            next = cause.source();
        }
        all
    }

    /// Starts a request of the page, and says by which number it can be stopped.
    /// `on_part` gets the head, the parts of the body and, at the end, `null` or
    /// what went wrong.
    #[tauri::command]
    pub fn local_name_request<R: tauri::Runtime>(
        window: tauri::WebviewWindow<R>,
        asked: Asked,
        on_part: Channel<InvokeResponseBody>,
    ) -> Result<u64, String> {
        main_window(&window)?;
        // The task can't end before it is in the list: it needs the same lock for that.
        let mut running = running();
        running.last += 1;
        let number = running.last;
        let task = tauri::async_runtime::spawn(async move {
            let end = match answer(asked, &on_part).await {
                Ok(()) => serde_json::Value::Null,
                Err(error) => serde_json::json!({ "error": reason(error.as_ref()) }),
            };
            let _ = on_part.send(InvokeResponseBody::Json(end.to_string()));
            self::running().all.remove(&number);
        });
        running.all.insert(number, task);
        Ok(number)
    }

    /// Stops one request, or all: those of a page that is no longer there.
    #[tauri::command]
    pub fn local_name_stop<R: tauri::Runtime>(
        window: tauri::WebviewWindow<R>,
        number: Option<u64>,
    ) -> Result<(), String> {
        main_window(&window)?;
        let mut running = running();
        let stopped: Vec<_> = match number {
            Some(number) => running.all.remove(&number).into_iter().collect(),
            None => running.all.drain().map(|(_, task)| task).collect(),
        };
        for task in stopped {
            task.abort();
        }
        Ok(())
    }
}

#[cfg(unix)]
pub use command::*;

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::{mpsc, Arc, Mutex};
    use std::time::Duration;
    use tauri::ipc::{Channel, InvokeResponseBody};

    const NAME: &str = "api.appliance.localhost";
    const LONG: Duration = Duration::from_secs(10);

    fn asked(url: &str) -> Asked {
        Asked {
            url: url.into(),
            method: "GET".into(),
            headers: Vec::new(),
            body: None,
        }
    }

    /// What the page gets, as text: the head, and then the parts of the body.
    fn go(asked: Asked) -> (Result<(), String>, Vec<String>) {
        let parts = Arc::new(Mutex::new(Vec::new()));
        let kept = parts.clone();
        let page = Channel::new(move |part| {
            kept.lock().unwrap().push(match part {
                InvokeResponseBody::Json(json) => json,
                InvokeResponseBody::Raw(raw) => String::from_utf8(raw).unwrap(),
            });
            Ok(())
        });
        let done = tauri::async_runtime::block_on(async {
            tokio::time::timeout(LONG, answer(asked, &page)).await
        });
        let done = done.expect("in time").map_err(|error| format!("{error:?}"));
        let parts = parts.lock().unwrap().clone();
        (done, parts)
    }

    /// The head and the body of one request, in lower case where case says nothing.
    fn read(stream: &TcpStream) -> (Vec<String>, String) {
        stream.set_read_timeout(Some(LONG)).unwrap();
        let mut reader = BufReader::new(stream);
        let mut head = Vec::new();
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line.trim().is_empty() {
                break;
            }
            head.push(line.trim().to_ascii_lowercase());
        }
        let length = head
            .iter()
            .find_map(|line| line.strip_prefix("content-length: "))
            .map_or(0, |length| length.parse().unwrap());
        let mut body = vec![0; length];
        reader.read_exact(&mut body).unwrap();
        (head, String::from_utf8(body).unwrap())
    }

    /// A server that answers as many requests as there are answers.
    fn serve(address: &str, answers: Vec<String>) -> (u16, mpsc::Receiver<(Vec<String>, String)>) {
        // Nobody else has this port, at either address.
        let (listener, port) = (0..20)
            .find_map(|_| {
                let four = TcpListener::bind("127.0.0.1:0").unwrap();
                let port = four.local_addr().unwrap().port();
                if address == "127.0.0.1" {
                    return Some((four, port));
                }
                match TcpListener::bind((address, port)) {
                    Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => None,
                    own => Some((own.unwrap(), port)),
                }
            })
            .expect("a port that is free at both");
        let (heard, all) = mpsc::channel();
        std::thread::spawn(move || {
            for answer in answers {
                let (mut stream, _) = listener.accept().unwrap();
                heard.send(read(&stream)).unwrap();
                stream.write_all(answer.as_bytes()).unwrap();
            }
        });
        (port, all)
    }

    fn says(text: &str) -> String {
        let length = text.len();
        format!("HTTP/1.1 201 Created\r\nx-own: 1\r\ncontent-length: {length}\r\nconnection: close\r\n\r\n{text}")
    }

    fn sends_to(url: &str) -> String {
        format!("HTTP/1.1 302 Found\r\nlocation: {url}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
    }

    #[test]
    fn a_name_that_nothing_knows_is_this_computer() {
        for address in ["127.0.0.1", "::1"] {
            let (port, heard) = serve(address, vec![says("hello")]);
            let (done, parts) = go(Asked {
                url: format!("http://{NAME}:{port}/a?b=c"),
                method: "POST".into(),
                headers: vec![
                    ("signature".into(), "s".into()),
                    ("Host".into(), "other.test".into()),
                ],
                body: Some("eyJhIjoxfQ==".into()),
            });
            done.unwrap();
            let (head, body) = heard.recv_timeout(LONG).unwrap();
            assert_eq!(head[0], "post /a?b=c http/1.1");
            let hosts: Vec<_> = head
                .iter()
                .filter(|line| line.starts_with("host:"))
                .collect();
            assert_eq!(hosts, [&format!("host: {NAME}:{port}")]);
            assert!(head.contains(&"signature: s".into()), "{head:?}");
            assert_eq!(body, r#"{"a":1}"#);
            let answered: serde_json::Value = serde_json::from_str(&parts[0]).unwrap();
            assert_eq!(answered["status"], 201);
            assert_eq!(answered["statusText"], "Created");
            let headers = answered["headers"].as_array().unwrap();
            assert!(headers.contains(&serde_json::json!(["x-own", "1"])));
            assert_eq!(parts[1..].concat(), "hello");
        }
    }

    #[test]
    fn nothing_else_is_asked_for() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        for host in [
            "127.0.0.1",
            "localhost",
            "example.test",
            "applocalhost",
            "api.localhost.example.test",
            "api.localhost@127.0.0.1",
        ] {
            let url = format!("http://{host}:{port}/");
            let (done, parts) = go(asked(&url));
            assert!(done.unwrap_err().contains("only for names"), "{url}");
            assert!(parts.is_empty(), "{url}");
            assert_eq!(curl_args(&url), [""; 0], "{url}");

            let (own, _heard) = serve("127.0.0.1", vec![sends_to(&url)]);
            let (done, parts) = go(asked(&format!("http://{NAME}:{own}/")));
            assert!(done.unwrap_err().contains("somewhere else"), "{url}");
            assert!(parts.is_empty(), "{url}");
        }
        assert!(go(asked("file:///etc/hosts")).0.is_err());
        assert!(listener.accept().is_err(), "nobody came");
    }

    #[test]
    fn a_redirect_can_go_to_another_such_name() {
        let (port, heard) = serve("127.0.0.1", vec![says("there")]);
        let there = format!("other.appliance.localhost:{port}");
        let (own, _heard) = serve("127.0.0.1", vec![sends_to(&format!("http://{there}/b"))]);
        let (done, parts) = go(asked(&format!("http://{NAME}:{own}/")));
        done.unwrap();
        let (head, _) = heard.recv_timeout(LONG).unwrap();
        assert!(head.contains(&format!("host: {there}")), "{head:?}");
        assert_eq!(parts[1..].concat(), "there");
    }

    #[test]
    fn a_certificate_that_nobody_trusts_is_refused() {
        use std::process::{Command, Stdio};
        let folder = std::env::temp_dir().join(format!("appliance-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&folder).unwrap();
        let made = Command::new("openssl")
            .current_dir(&folder)
            .args([
                "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
            ])
            .args([
                "-subj",
                &format!("/CN={NAME}"),
                "-keyout",
                "key",
                "-out",
                "cert",
            ])
            .stderr(Stdio::null())
            .status();
        assert!(made.unwrap().success());
        let free = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = free.local_addr().unwrap().port();
        drop(free);
        let mut server = Command::new("openssl")
            .current_dir(&folder)
            .args(["s_server", "-www", "-key", "key", "-cert", "cert"])
            .args(["-accept", &port.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let up = (0..100).any(|_| {
            std::thread::sleep(Duration::from_millis(50));
            TcpStream::connect(("127.0.0.1", port)).is_ok()
        });
        let (done, parts) = go(asked(&format!("https://{NAME}:{port}/")));
        let _ = server.kill();
        let _ = server.wait();
        std::fs::remove_dir_all(&folder).unwrap();
        assert!(up);
        let error = done.unwrap_err().to_ascii_lowercase();
        assert!(
            error.contains("certificate") || error.contains("trust"),
            "{error}"
        );
        assert!(parts.is_empty());
    }

    #[test]
    fn curl_gets_the_address_of_such_a_name() {
        let args = |name: &str, port| {
            let resolve = format!("{name}:{port}:127.0.0.1");
            vec!["--resolve".into(), resolve, "--noproxy".into(), name.into()]
        };
        assert_eq!(
            curl_args("http://api.appliance.localhost:8081/a"),
            args(NAME, 8081)
        );
        assert_eq!(
            curl_args("http://API.appliance.localhost/a"),
            args(NAME, 80)
        );
        assert_eq!(curl_args("https://api.example.test"), [""; 0]);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn only_the_own_page_in_the_main_window_can_ask() {
        use tauri::ipc::{CallbackFn, InvokeBody};
        use tauri::test::{get_ipc_response, mock_builder, mock_context, noop_assets, INVOKE_KEY};
        use tauri::Manager;

        let app = mock_builder()
            .invoke_handler(tauri::generate_handler![
                local_name_request,
                local_name_stop
            ])
            .build(mock_context(noop_assets()))
            .unwrap();
        let call = |label: &str, page: &str, cmd: &str, body: serde_json::Value| {
            let window = app.get_webview_window(label).unwrap_or_else(|| {
                tauri::WebviewWindowBuilder::new(&app, label, Default::default())
                    .build()
                    .unwrap()
            });
            get_ipc_response(
                &window,
                tauri::webview::InvokeRequest {
                    cmd: cmd.into(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: page.parse().unwrap(),
                    body: InvokeBody::Json(body),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.to_string(),
                },
            )
            .map(|body| body.deserialize::<serde_json::Value>().unwrap())
            .map_err(|error| error.to_string())
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let request = serde_json::json!({
            "asked": { "url": format!("http://{NAME}:{port}/"), "method": "GET", "headers": [], "body": null },
            "onPart": "__CHANNEL__:7",
        });
        let own = "tauri://localhost";
        for (cmd, body) in [
            ("local_name_request", request.clone()),
            ("local_name_stop", serde_json::json!({})),
        ] {
            let other_window = call("app-notes", own, cmd, body.clone()).unwrap_err();
            assert!(other_window.contains("main window"), "{other_window}");
            let elsewhere = call("main", "http://127.0.0.1:18080", cmd, body).unwrap_err();
            assert!(elsewhere.contains("not allowed"), "{elsewhere}");
        }

        // Only the page's own request arrives, and it ends when the page stops it.
        let number = call("main", own, "local_name_request", request).unwrap();
        let (mut stream, _) = listener.accept().unwrap();
        assert!(read(&stream).0[0].starts_with("get / "));
        let one = serde_json::json!({ "number": number });
        call("main", own, "local_name_stop", one).unwrap();
        assert_eq!(stream.read(&mut [0]).unwrap(), 0, "closed");
        listener.set_nonblocking(true).unwrap();
        assert!(listener.accept().is_err(), "no other request");
    }
}
