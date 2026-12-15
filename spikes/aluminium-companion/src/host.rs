//! The host half: everything here runs on worker threads and only shells out
//! to the same binaries the Tauri shell uses (`appliance-vm`) or reads the
//! same files the CLI reads (`~/.appliance/profiles.json`, the Runtime
//! registry and installed-app store). No Tauri, no UI types.
//!
//! Fakes for running without an Appliance install (all env-driven, so the
//! UI layer never branches on them):
//!
//! - `COMPANION_FAKE_VMS=1`: two in-memory VMs (`appliance` running,
//!   `appliance-runtime` stopped). Start/Stop flip their state after a
//!   short delay, like the real command.
//! - `COMPANION_FAKE_PHASE=1`: rewrites every running VM's phase on each
//!   list (keys unchanged), to check that rows re-render.
//! - `COMPANION_FAKE_CONSOLE=1`: the console is a shell loop printing a
//!   line every 200 ms instead of `appliance-vm console -f`. `burst:<n>`
//!   prints n lines as fast as it can, then stays open and silent; `long`
//!   prints a 400-column line every 200 ms.
//! - `COMPANION_FAKE_RUNTIME_URL=http://127.0.0.1:<port>/`: adds one
//!   running Runtime app ("Webtest") whose web UI is that URL.

use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vm {
    pub name: String,
    #[serde(default)]
    pub running: bool,
    #[serde(default)]
    pub cluster_ready: bool,
    /// Whether the VM runs a cluster at all. `cluster_ready` is also true
    /// for a ready VM without one.
    #[serde(default)]
    pub cluster: bool,
    /// Bring-up phase of the current boot. It stays `ready` (or `failed`)
    /// for as long as the VM runs.
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub phase_detail: Option<String>,
    #[serde(default)]
    pub host_port: u16,
    #[serde(default)]
    pub api_port: u16,
    #[serde(default)]
    pub dev: bool,
}

impl Vm {
    pub fn status(&self) -> String {
        match self.phase.as_deref() {
            _ if !self.running => "Stopped".into(),
            // Without the reason: a list row does not truncate its subtitle,
            // and a long one pushes the buttons out of the window.
            Some("failed") => "Failed to start".into(),
            Some(phase) if phase != "ready" => format!("Starting — {}", phase.replace('-', " ")),
            _ if self.cluster && self.cluster_ready => "Running · cluster ready".into(),
            _ => "Running".into(),
        }
    }

    /// Why a running VM's bring-up failed, in full.
    pub fn failure(&self) -> Option<String> {
        if !self.running || self.phase.as_deref() != Some("failed") {
            return None;
        }
        let why = self.phase_detail.as_deref().unwrap_or("no reason given");
        Some(format!("{} failed to start: {why}", self.name))
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Cluster {
    pub id: String,
    pub api_url: String,
    pub active: bool,
    pub reachable: Option<bool>,
}

/// An installed Runtime app, described the way
/// `appliance runtime open <app> --describe` does
/// (`packages/cli/src/appliance-runtime-open.ts`).
#[derive(Clone, Debug, PartialEq)]
pub struct RuntimeApp {
    pub app_id: String,
    pub name: String,
    pub version: String,
    /// `starting`, `running`, `degraded`, `stopped`, `exited` or `failed`.
    pub state: String,
    /// The manifest's `ui.type`: `web`, `native` or `none`.
    pub ui_type: String,
    /// The host port published for the manifest's UI port, if any.
    pub host_port: Option<u16>,
    /// `http://127.0.0.1:<hostPort><ui.path>`, when the UI port is published.
    pub url: Option<String>,
}

impl RuntimeApp {
    /// `isWarmRuntimeState` in `packages/cli/src/utils/runtime-reconcile.ts`.
    pub fn warm(&self) -> bool {
        matches!(self.state.as_str(), "starting" | "running" | "degraded")
    }

    /// Running, with a web UI the companion can open.
    pub fn openable(&self) -> bool {
        self.warm() && self.ui_type == "web" && self.url.is_some()
    }
}

fn flag(name: &str) -> bool {
    std::env::var_os(name).is_some_and(|v| !v.is_empty() && v != "0")
}

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

fn appliance_dir() -> Option<PathBuf> {
    Some(home()?.join(".appliance"))
}

pub fn vm_binary() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("APPLIANCE_VM_BIN") {
        return Some(PathBuf::from(p));
    }
    let exe = if cfg!(windows) { "appliance-vm.exe" } else { "appliance-vm" };
    let p = appliance_dir()?.join("bin").join(exe);
    p.is_file().then_some(p)
}

fn run_vm(args: &[&str]) -> Result<String, String> {
    let bin = vm_binary().ok_or("appliance-vm is not installed (~/.appliance/bin)")?;
    let out = Command::new(bin)
        .args(args)
        .output()
        .map_err(|e| format!("appliance-vm {}: {e}", args.join(" ")))?;
    if !out.status.success() {
        return Err(format!(
            "appliance-vm {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

// ---------------------------------------------------------------- VMs

static FAKE_VMS: Mutex<Option<Vec<Vm>>> = Mutex::new(None);
static FAKE_TICK: Mutex<u64> = Mutex::new(0);

fn fake_vms() -> Vec<Vm> {
    let mut slot = FAKE_VMS.lock().unwrap();
    slot.get_or_insert_with(|| {
        vec![
            Vm {
                name: "appliance".into(),
                running: true,
                cluster_ready: true,
                cluster: true,
                phase: None,
                phase_detail: None,
                host_port: 8081,
                api_port: 6443,
                dev: true,
            },
            Vm {
                name: "appliance-runtime".into(),
                running: false,
                cluster_ready: false,
                cluster: true,
                phase: None,
                phase_detail: None,
                host_port: 8082,
                api_port: 6444,
                dev: false,
            },
        ]
    })
    .clone()
}

fn set_fake_running(name: &str, running: bool) -> Result<(), String> {
    std::thread::sleep(Duration::from_millis(1200));
    let mut slot = FAKE_VMS.lock().unwrap();
    let vms = slot.as_mut().ok_or("no fake VMs")?;
    let vm = vms.iter_mut().find(|v| v.name == name).ok_or(format!("no VM {name}"))?;
    vm.running = running;
    vm.cluster_ready = running;
    Ok(())
}

pub fn list_vms() -> Result<Vec<Vm>, String> {
    let mut vms = if flag("COMPANION_FAKE_VMS") {
        fake_vms()
    } else {
        let stdout = run_vm(&["list"])?;
        serde_json::from_str(stdout.trim())
            .map_err(|e| format!("appliance-vm list: bad JSON: {e}"))?
    };
    if flag("COMPANION_FAKE_PHASE") {
        let mut tick = FAKE_TICK.lock().unwrap();
        *tick += 1;
        for v in vms.iter_mut().filter(|v| v.running) {
            v.phase = Some(format!("fake phase {}", *tick));
        }
    }
    Ok(vms)
}

pub fn start_vm(name: &str) -> Result<(), String> {
    if flag("COMPANION_FAKE_VMS") {
        return set_fake_running(name, true);
    }
    run_vm(&["start", name]).map(|_| ())
}

/// After `start_vm`: wait until the VM is ready, calling `seen` with every
/// listing. `start` only launches the process that hosts the VM, so a boot
/// that fails later shows up as the VM not running, with the reason in its
/// `host.log`. A VM stopped meanwhile is not an error.
pub fn watch_start(name: &str, mut seen: impl FnMut(Vec<Vm>)) -> Result<(), String> {
    let t0 = Instant::now();
    let mut ran = false;
    while t0.elapsed() < Duration::from_secs(15 * 60) {
        let vms = list_vms()?;
        let vm = vms.iter().find(|v| v.name == name).cloned();
        seen(vms);
        let Some(vm) = vm else { return Ok(()) };
        match vm.phase.as_deref() {
            Some("ready") if vm.running => return Ok(()),
            // No phase at all: an older appliance-vm, or one just launched.
            None if vm.running && vm.cluster_ready => return Ok(()),
            _ => {}
        }
        if let Some(why) = vm.failure() {
            return Err(why);
        }
        if !vm.running {
            let log = appliance_dir().map(|d| d.join("vm").join(name).join("host.log"));
            let log = log.and_then(|p| std::fs::read_to_string(p).ok()).unwrap_or_default();
            if let Some(error) = last_error(&log) {
                return Err(format!("{name} failed to start: {error}"));
            }
            // It may not have written its pid file yet.
            if ran || t0.elapsed() > Duration::from_secs(15) {
                return Ok(());
            }
        }
        ran |= vm.running;
        std::thread::sleep(Duration::from_secs(1));
    }
    Ok(())
}

/// The error a VM's host process ended with: its log's last line.
fn last_error(host_log: &str) -> Option<&str> {
    host_log.trim_end().lines().last()?.trim().strip_prefix("error: ")
}

pub fn stop_vm(name: &str) -> Result<(), String> {
    if flag("COMPANION_FAKE_VMS") {
        return set_fake_running(name, false);
    }
    run_vm(&["stop", name]).map(|_| ())
}

/// Runs `"$@"` and kills it when stdin reaches EOF, then exits with its
/// status.
///
/// Stdin is a pipe whose other end only the companion holds, so the kernel
/// closes it however the companion goes: `stop`, a crash or SIGKILL. The
/// command itself needs no change and may ignore signals or never write.
/// The shell gives up its own stdout so that the reader sees EOF when the
/// command ends, and survives Ctrl-C in a terminal to finish the job (the
/// command, started in the background, ignores it).
#[cfg(unix)]
const SUPERVISOR: &str = r#"
"$@" </dev/null &
child=$!
trap : HUP INT TERM
exec >/dev/null
read -r _
kill -9 "$child" 2>/dev/null
wait "$child" 2>/dev/null
"#;

/// A running console. It ends when this is stopped or dropped, or (on Unix)
/// when the companion dies.
pub struct Console(Child);

impl Console {
    /// Start `command` with its stdout piped.
    fn spawn(command: Command) -> std::io::Result<(Console, ChildStdout)> {
        #[cfg(unix)]
        let mut command = {
            let mut sh = Command::new("/bin/sh");
            sh.args(["-c", SUPERVISOR, "companion-console"])
                .arg(command.get_program())
                .args(command.get_args())
                .stdin(Stdio::piped());
            sh
        };
        // Windows would need a job object to survive a crash.
        #[cfg(not(unix))]
        let mut command = {
            let mut command = command;
            command.stdin(Stdio::null());
            command
        };
        let mut child = command.stdout(Stdio::piped()).stderr(Stdio::null()).spawn()?;
        let out = child.stdout.take().expect("piped stdout");
        Ok((Console(child), out))
    }

    /// Kill it if it still runs, and reap it.
    pub fn stop(mut self) -> Option<ExitStatus> {
        #[cfg(not(unix))]
        let _ = self.0.kill();
        // Closes stdin first, which is the supervisor's cue.
        self.0.wait().ok()
    }
}

/// `appliance-vm console -f <vm>`, and its stdout.
pub fn spawn_console(vm: &str) -> Result<(Console, ChildStdout), String> {
    let cmd = if flag("COMPANION_FAKE_CONSOLE") {
        let mode = std::env::var("COMPANION_FAKE_CONSOLE").unwrap_or_default();
        let mut c = Command::new("/bin/sh");
        if let Some(n) = mode.strip_prefix("burst:") {
            // Multibyte text, so reads split characters.
            c.args([
                "-c",
                "awk -v n=\"$2\" 'BEGIN{for(i=0;i<n;i++) print \"[burst] line \" i \": héllo → wörld ✓\"}'; exec sleep 86400",
                "sh",
                vm,
                n,
            ]);
        } else if mode == "long" {
            c.args([
                "-c",
                "pad=$(printf '%0360d' 0); i=0; while :; do echo \"[long] line $i: $pad END$i\"; i=$((i+1)); sleep 0.2; done",
                "sh",
                vm,
            ]);
        } else {
            c.args([
                "-c",
                "i=0; while :; do echo \"[fake console $1] line $i: the quick brown fox jumps over the lazy dog\"; i=$((i+1)); sleep 0.2; done",
                "sh",
                vm,
            ]);
        }
        c
    } else {
        let bin = vm_binary().ok_or("appliance-vm is not installed (~/.appliance/bin)")?;
        let mut c = Command::new(bin);
        c.args(["console", "-f", vm]);
        c
    };
    Console::spawn(cmd).map_err(|e| format!("console {vm}: {e}"))
}

/// Decodes a byte stream read in arbitrary chunks, holding back a
/// character split across two reads. Invalid bytes become U+FFFD.
///
/// A serial console writes `\r\n`, `\r\r\n` and `\r` before text, which a
/// text view shows as extra blank lines. Each becomes one `\n` or nothing;
/// a `\r` in the middle of a line starts a new one.
#[derive(Default)]
pub struct ConsoleText {
    tail: Vec<u8>,
    /// Held back until the next character shows what it means.
    cr: bool,
    in_line: bool,
}

impl ConsoleText {
    fn line_breaks(&mut self, text: &str) -> String {
        let mut out = String::with_capacity(text.len());
        for c in text.chars() {
            match c {
                '\r' => self.cr = true,
                '\n' => {
                    out.push(c);
                    (self.cr, self.in_line) = (false, false);
                }
                _ => {
                    if self.cr && self.in_line {
                        out.push('\n');
                    }
                    out.push(c);
                    (self.cr, self.in_line) = (false, true);
                }
            }
        }
        out
    }

    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.tail.extend_from_slice(bytes);
        // An incomplete character is at most the last 3 bytes.
        let keep = match std::str::from_utf8(&self.tail[self.tail.len().saturating_sub(4)..]) {
            Ok(_) => 0,
            Err(_) => (1..=self.tail.len().min(3))
                .find(|n| {
                    let end = &self.tail[self.tail.len() - n..];
                    end[0] >= 0xC0
                        && std::str::from_utf8(end).is_err_and(|e| e.error_len().is_none())
                })
                .unwrap_or(0),
        };
        let rest = self.tail.split_off(self.tail.len() - keep);
        let text = String::from_utf8_lossy(&self.tail).into_owned();
        self.tail = rest;
        self.line_breaks(&text)
    }

    /// What is left at the end of the stream.
    pub fn finish(&mut self) -> String {
        let text = String::from_utf8_lossy(&std::mem::take(&mut self.tail)).into_owned();
        self.line_breaks(&text)
    }
}

// ---------------------------------------------------------------- clusters

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfilesFile {
    active_profile: Option<String>,
    #[serde(default)]
    profiles: serde_json::Map<String, serde_json::Value>,
}

fn read_profiles() -> Result<Option<ProfilesFile>, String> {
    let path = appliance_dir().ok_or("no home directory")?.join("profiles.json");
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    serde_json::from_str(&text)
        .map(Some)
        .map_err(|e| format!("{}: {e}", path.display()))
}

/// Cluster ids + API URLs from `~/.appliance/profiles.json`. Only `apiUrl`
/// is read; secrets in the file are never copied out.
pub fn list_clusters() -> Result<Vec<Cluster>, String> {
    let Some(file) = read_profiles()? else {
        return Ok(Vec::new());
    };
    let mut out: Vec<Cluster> = file
        .profiles
        .iter()
        .map(|(id, v)| Cluster {
            id: id.clone(),
            api_url: v
                .get("apiUrl")
                .and_then(|u| u.as_str())
                .unwrap_or("")
                .to_string(),
            active: file.active_profile.as_deref() == Some(id),
            reachable: None,
        })
        .collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

/// Whether a cluster's API answers (a stand-in for the SDK's health call:
/// the native client has no TS SDK until Bun bindings land).
///
/// Over plain HTTP it must answer `/bootstrap/status`, as `appliance-vm`
/// requires of a ready VM: a VM's port forward accepts connections while
/// nothing behind it runs. An HTTPS URL is only checked for a TCP connection.
pub fn probe(api_url: &str) -> bool {
    let Some(u) = parse_url(api_url) else {
        return false;
    };
    let port = u.effective_port();
    let Ok(addrs) = (u.host.as_str(), port).to_socket_addrs() else {
        return false;
    };
    addrs.into_iter().any(|a| match TcpStream::connect_timeout(&a, Duration::from_millis(800)) {
        Ok(stream) => u.scheme != "http" || answers(stream, &format!("{}:{port}", u.host)),
        Err(_) => false,
    })
}

fn answers(mut stream: TcpStream, host: &str) -> bool {
    let limit = Some(Duration::from_secs(2));
    let request =
        format!("GET /bootstrap/status HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
    // `HTTP/1.1 200`
    let mut status = [0; 12];
    stream.set_read_timeout(limit).is_ok()
        && stream.set_write_timeout(limit).is_ok()
        && stream.write_all(request.as_bytes()).is_ok()
        && stream.read_exact(&mut status).is_ok()
        && status.starts_with(b"HTTP/1.")
        && status[8..10] == *b" 2"
}

// ---------------------------------------------------------------- Runtime apps

/// `currentWorkspaceTarget()` in `packages/cli/src/utils/installed-apps.ts`:
/// `APPLIANCE_PROFILE`, else the active profile, else `local`.
pub fn current_workspace_target() -> String {
    if let Ok(p) = std::env::var("APPLIANCE_PROFILE") {
        if !p.trim().is_empty() {
            return p.trim().to_string();
        }
    }
    read_profiles()
        .ok()
        .flatten()
        .and_then(|f| f.active_profile)
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .unwrap_or_else(|| "local".into())
}

/// `installedTargetDirectory()`'s directory name for a target.
pub fn installed_target_dir_name(target: &str) -> String {
    let t = target.trim();
    let simple = !t.is_empty()
        && t.len() <= 128
        && t.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && t.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        && t != "."
        && t != "..";
    if simple {
        t.to_string()
    } else {
        let hex: String = Sha256::digest(t.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
        format!("target-{}", &hex[..24])
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstalledApp {
    app_id: String,
    name: String,
    version: String,
    digest: String,
    bundle_path: String,
}

#[derive(Deserialize)]
struct InstalledStore {
    apps: Vec<InstalledApp>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostPort {
    name: String,
    host: u16,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeRecord {
    app_id: String,
    state: String,
    #[serde(default)]
    host_ports: Vec<HostPort>,
}

#[derive(Deserialize)]
struct Registry {
    version: u32,
    #[serde(default)]
    apps: Vec<RuntimeRecord>,
}

#[derive(Deserialize, Debug, PartialEq)]
pub struct ManifestUi {
    #[serde(rename = "type")]
    pub kind: String,
    pub port: Option<String>,
    pub service: Option<String>,
    pub path: Option<String>,
}

impl ManifestUi {
    /// `runtimeUiPortName()`: `service.port` for a compound app, else `port`.
    pub fn port_name(&self) -> Option<String> {
        if self.kind != "web" {
            return None;
        }
        let port = self.port.clone()?;
        Some(match &self.service {
            Some(s) => format!("{s}.{port}"),
            None => port,
        })
    }
}

/// The `ui` object of a bundle's `appliance.json` (None: no UI).
fn read_manifest_ui(bundle: &Path) -> Result<Option<ManifestUi>, String> {
    let file = std::fs::File::open(bundle).map_err(|e| format!("{}: {e}", bundle.display()))?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| format!("{}: {e}", bundle.display()))?;
    let mut entry = zip
        .by_name("appliance.json")
        .map_err(|e| format!("{}: appliance.json: {e}", bundle.display()))?;
    // DEFAULT_BUNDLE_LIMITS.maxManifestBytes is far below this.
    if entry.size() > 4 * 1024 * 1024 {
        return Err(format!("{}: appliance.json too large", bundle.display()));
    }
    let mut text = String::new();
    entry.read_to_string(&mut text).map_err(|e| e.to_string())?;
    let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    match v.get("ui") {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(ui) => serde_json::from_value(ui.clone()).map(Some).map_err(|e| e.to_string()),
    }
}

/// `resolveImmutableBundlePath()`: the canonical then legacy bundle file
/// for a digest, else the recorded path.
fn bundle_path(runtime: &Path, app: &InstalledApp) -> PathBuf {
    if let Some(hex) = app.digest.strip_prefix("sha256:") {
        let bundles = runtime.join("bundles");
        for name in [format!("sha256-{hex}.appliance.zip"), format!("{}.appliance.zip", app.digest)] {
            let p = bundles.join(name);
            if p.is_file() {
                return p;
            }
        }
    }
    PathBuf::from(&app.bundle_path)
}

pub fn runtime_open_url(host_port: u16, path: Option<&str>) -> String {
    format!("http://127.0.0.1:{host_port}{}", path.unwrap_or("/"))
}

/// Installed Runtime apps in the current workspace target, with their state
/// and web UI URL. A broken bundle is skipped (logged), not fatal.
pub fn list_runtime_apps() -> Result<Vec<RuntimeApp>, String> {
    let mut out = Vec::new();
    if let Ok(url) = std::env::var("COMPANION_FAKE_RUNTIME_URL") {
        let host_port = parse_url(&url).map(|u| u.effective_port());
        out.push(RuntimeApp {
            app_id: "dev.appliance.webtest".into(),
            name: "Webtest".into(),
            version: "0.0.0".into(),
            state: "running".into(),
            ui_type: "web".into(),
            host_port,
            url: Some(url),
        });
    }
    let Some(dir) = appliance_dir() else {
        return Ok(out);
    };
    let runtime = dir.join("runtime");
    let store = runtime
        .join("installed")
        .join(installed_target_dir_name(&current_workspace_target()))
        .join("apps.json");
    let installed: Vec<InstalledApp> = match std::fs::read_to_string(&store) {
        Ok(t) => serde_json::from_str::<InstalledStore>(&t)
            .map_err(|e| format!("{}: {e}", store.display()))?
            .apps,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
        Err(e) => return Err(format!("{}: {e}", store.display())),
    };
    let records: Vec<RuntimeRecord> = std::fs::read_to_string(runtime.join("registry.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Registry>(&t).ok())
        .filter(|r| r.version == 1)
        .map(|r| r.apps)
        .unwrap_or_default();
    for app in installed {
        let ui = match read_manifest_ui(&bundle_path(&runtime, &app)) {
            Ok(ui) => ui,
            Err(e) => {
                eprintln!("[host] skipping {}: {e}", app.app_id);
                continue;
            }
        };
        let record = records.iter().find(|r| r.app_id == app.app_id);
        let host_port = ui
            .as_ref()
            .and_then(|u| u.port_name())
            .and_then(|name| record?.host_ports.iter().find(|p| p.name == name).map(|p| p.host));
        let ui_type = ui.as_ref().map_or("none", |u| u.kind.as_str()).to_string();
        let path = ui.as_ref().filter(|u| u.kind == "web").and_then(|u| u.path.clone());
        out.push(RuntimeApp {
            url: host_port.map(|p| runtime_open_url(p, path.as_deref())),
            app_id: app.app_id,
            name: app.name,
            version: app.version,
            state: record.map_or("stopped".into(), |r| r.state.clone()),
            ui_type,
            host_port,
        });
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

// ---------------------------------------------------------------- URLs

#[derive(Debug, PartialEq)]
pub struct Url {
    pub scheme: String,
    pub host: String,
    /// The explicit port, as `url::Url::port()` reports it (None when it is
    /// absent or the scheme's default).
    pub port: Option<u16>,
}

impl Url {
    pub fn effective_port(&self) -> u16 {
        self.port.unwrap_or(if self.scheme == "https" { 443 } else { 80 })
    }
}

/// Enough of a URL parser for origin checks: scheme, host (lowercased,
/// IPv6 brackets kept) and port. Userinfo is dropped.
pub fn parse_url(url: &str) -> Option<Url> {
    let (scheme, rest) = url.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    let authority = rest.split(['/', '?', '#']).next()?;
    let authority = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let (host, port) = if let Some(end) = authority.find(']') {
        let host = &authority[..=end];
        let port = authority[end + 1..].strip_prefix(':');
        (host, port)
    } else {
        match authority.rsplit_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (authority, None),
        }
    };
    if host.is_empty() {
        return None;
    }
    let port = match port {
        None | Some("") => None,
        Some(p) => Some(p.parse::<u16>().ok()?),
    };
    let default = match scheme.as_str() {
        "http" | "ws" => Some(80),
        "https" | "wss" => Some(443),
        _ => None,
    };
    Some(Url {
        scheme,
        host: host.to_ascii_lowercase(),
        port: port.filter(|p| Some(*p) != default),
    })
}

/// `runtime_app_navigation_allowed` in
/// `packages/desktop/src-tauri/src/lib.rs`, minus the Tauri shell's own
/// `tauri://localhost` / `tauri.localhost` / dev-server origins (the
/// companion has no bundled frontend to navigate back to): only the app's
/// published loopback port.
pub fn runtime_app_navigation_allowed(url: &str, host_port: u16) -> bool {
    parse_url(url).is_some_and(|u| u.host == "127.0.0.1" && u.port == Some(host_port))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_policy_matches_tauri_shell() {
        // The same cases as the Tauri shell's test, minus tauri://.
        assert!(runtime_app_navigation_allowed("http://127.0.0.1:20421/next", 20421));
        assert!(!runtime_app_navigation_allowed("http://127.0.0.1:20422/", 20421));
        assert!(!runtime_app_navigation_allowed("https://example.com/", 20421));
        assert!(!runtime_app_navigation_allowed("http://localhost:20421/", 20421));
        assert!(!runtime_app_navigation_allowed("http://127.0.0.1.evil.test:20421/", 20421));
        assert!(!runtime_app_navigation_allowed("http://evil@127.0.0.2:20421/", 20421));
        assert!(runtime_app_navigation_allowed("http://user@127.0.0.1:20421/x?y#z", 20421));
        assert!(!runtime_app_navigation_allowed("about:blank", 20421));
        assert!(!runtime_app_navigation_allowed("tauri://localhost/index.html", 20421));
    }

    #[test]
    fn default_ports_are_not_explicit() {
        assert_eq!(parse_url("http://127.0.0.1:80/").unwrap().port, None);
        assert_eq!(parse_url("http://127.0.0.1:8765/").unwrap().port, Some(8765));
        assert_eq!(parse_url("https://a.test").unwrap().effective_port(), 443);
        assert_eq!(parse_url("http://[::1]:9/").unwrap().host, "[::1]");
        assert!(parse_url("http://h:notaport/").is_none());
    }

    #[test]
    fn target_dir_names_match_cli() {
        assert_eq!(installed_target_dir_name("local"), "local");
        assert_eq!(installed_target_dir_name(" prod.eu-1 "), "prod.eu-1");
        // `printf 'a b' | shasum -a 256 | cut -c1-24`
        assert_eq!(installed_target_dir_name("a b"), "target-c8687a08aa5d6ed2044328fa");
        assert!(installed_target_dir_name("..").starts_with("target-"));
        assert!(installed_target_dir_name(&"x".repeat(129)).starts_with("target-"));
    }

    #[test]
    fn port_name_follows_runtime_ui_port_name() {
        let ui = |service: Option<&str>| ManifestUi {
            kind: "web".into(),
            port: Some("http".into()),
            service: service.map(Into::into),
            path: Some("/".into()),
        };
        assert_eq!(ui(None).port_name().as_deref(), Some("http"));
        assert_eq!(ui(Some("web")).port_name().as_deref(), Some("web.http"));
        let native = ManifestUi { kind: "native".into(), port: None, service: None, path: None };
        assert_eq!(native.port_name(), None);
        assert_eq!(runtime_open_url(20421, None), "http://127.0.0.1:20421/");
        assert_eq!(runtime_open_url(20421, Some("/app")), "http://127.0.0.1:20421/app");
    }

    #[test]
    fn serial_line_breaks_are_normalised_across_any_split() {
        let raw = b" [ ok ]\r\r\n\r\r\nWelcome\r\n\rKernel\r\n10%\r20%\r\n\rlogin: ";
        let want = " [ ok ]\n\nWelcome\nKernel\n10%\n20%\nlogin: ";
        for size in 1..=raw.len() {
            let mut text = ConsoleText::default();
            let mut got: String = raw.chunks(size).map(|c| text.push(c)).collect();
            got.push_str(&text.finish());
            assert_eq!(got, want, "chunks of {size}");
        }
    }

    #[test]
    fn vm_status_follows_appliance_vm_list() {
        // As printed by `appliance-vm list`, without the ports.
        let status = |json: &str| serde_json::from_str::<Vm>(json).unwrap().status();
        let vm = |rest: &str| status(&format!(r#"{{"name":"x",{rest}}}"#));
        assert_eq!(vm(r#""running":false,"clusterReady":false,"cluster":true"#), "Stopped");
        let on = r#""running":true,"clusterReady"#;
        assert_eq!(vm(&format!(r#"{on}":false,"phase":"cluster-node""#)), "Starting — cluster node");
        assert_eq!(vm(&format!(r#"{on}":true,"cluster":false,"phase":"ready""#)), "Running");
        assert_eq!(
            vm(&format!(r#"{on}":true,"cluster":true,"phase":"ready""#)),
            "Running · cluster ready"
        );
        assert_eq!(
            vm(&format!(r#"{on}":false,"phase":"failed","phaseDetail":"no network""#)),
            "Failed to start"
        );
        let failure = |running: bool| {
            let json = format!(
                r#"{{"name":"x","running":{running},"phase":"failed","phaseDetail":"no network"}}"#
            );
            serde_json::from_str::<Vm>(&json).unwrap().failure()
        };
        assert_eq!(failure(true).as_deref(), Some("x failed to start: no network"));
        assert_eq!(failure(false), None);
    }

    #[test]
    fn a_cluster_is_reachable_only_when_its_api_answers() {
        let serve = |reply: &'static str| {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            std::thread::spawn(move || {
                let (mut s, _) = listener.accept().unwrap();
                let _ = s.read(&mut [0; 1024]);
                let _ = s.write_all(reply.as_bytes());
            });
            url
        };
        assert!(probe(&serve("HTTP/1.1 200 OK\r\n\r\n")));
        assert!(!probe(&serve("HTTP/1.1 404 Not Found\r\n\r\n")));
        // A port forward with nothing behind it accepts, then closes.
        assert!(!probe(&serve("")));
    }

    #[test]
    fn a_failed_start_is_told_from_a_stop() {
        assert_eq!(last_error("[+0.0s] media\nerror: too many CPUs\n"), Some("too many CPUs"));
        assert_eq!(last_error("stop requested — shutting down VM 'x'\n"), None);
        assert_eq!(last_error(""), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_console_ends_when_stopped_dropped_or_finished() {
        fn start(script: &str) -> (Console, ChildStdout, String) {
            let mut cmd = Command::new("/bin/sh");
            cmd.args(["-c", script]);
            let (console, mut out) = Console::spawn(cmd).unwrap();
            let (mut pid, mut byte) = (String::new(), [0]);
            while out.read(&mut byte).unwrap() == 1 && byte[0] != b'\n' {
                pid.push(byte[0] as char);
            }
            (console, out, pid)
        }
        fn alive(pid: &str) -> bool {
            let status = Command::new("/bin/kill").args(["-0", pid]).stderr(Stdio::null()).status();
            status.unwrap().success()
        }
        // Silent, and deaf to every catchable signal.
        let silent = "trap '' HUP INT TERM; echo $$; exec sleep 1000";

        let (console, mut out, pid) = start(silent);
        assert!(alive(&pid));
        console.stop().unwrap();
        assert!(!alive(&pid));
        assert_eq!(out.read(&mut [0]).unwrap(), 0, "the reader sees EOF");

        // Dropping only closes the lifeline, as the companion's death does.
        let (console, mut out, pid) = start(silent);
        drop(console);
        assert_eq!(out.read(&mut [0]).unwrap(), 0);
        assert!(!alive(&pid));

        // It ends by itself: EOF at once, and its own status.
        let (console, mut out, _) = start("echo $$; exit 7");
        assert_eq!(out.read(&mut [0]).unwrap(), 0);
        assert_eq!(console.stop().unwrap().code(), Some(7));
    }

    #[test]
    fn utf8_stream_survives_any_split() {
        let text = "a é → ✓ 🚀 z\n";
        for size in 1..=text.len() {
            let mut d = ConsoleText::default();
            let mut out: String = text.as_bytes().chunks(size).map(|c| d.push(c)).collect();
            out += &d.finish();
            assert_eq!(out, text, "chunks of {size}");
        }
        let mut d = ConsoleText::default();
        assert_eq!(d.push(b"a\xffb"), "a\u{fffd}b");
        assert_eq!(d.push(b"c\xe2\x86"), "c");
        assert_eq!(d.finish(), "\u{fffd}");
    }

    #[test]
    fn reads_ui_from_a_bundle() {
        let dir = std::env::temp_dir().join(format!("companion-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("b.appliance.zip");
        {
            let mut w = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
            w.start_file("appliance.json", zip::write::SimpleFileOptions::default()).unwrap();
            std::io::Write::write_all(
                &mut w,
                br#"{"name":"x","ui":{"path":"/app","port":"http","service":"web","type":"web"}}"#,
            )
            .unwrap();
            w.finish().unwrap();
        }
        let ui = read_manifest_ui(&path).unwrap().unwrap();
        assert_eq!(ui.port_name().as_deref(), Some("web.http"));
        assert_eq!(ui.path.as_deref(), Some("/app"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
