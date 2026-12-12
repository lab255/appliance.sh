//! The host half: everything here runs on worker threads and only shells out
//! to the same binaries the Tauri shell uses (`appliance-vm`) or reads the
//! shared CLI profile file. No Tauri, no UI types.

use serde::Deserialize;
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vm {
    pub name: String,
    #[serde(default)]
    pub running: bool,
    #[serde(default)]
    pub cluster_ready: bool,
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub host_port: u16,
    #[serde(default)]
    pub api_port: u16,
    #[serde(default)]
    pub dev: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Cluster {
    pub id: String,
    pub api_url: String,
    pub active: bool,
    pub reachable: Option<bool>,
}

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

pub fn vm_binary() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("APPLIANCE_VM_BIN") {
        return Some(PathBuf::from(p));
    }
    let exe = if cfg!(windows) { "appliance-vm.exe" } else { "appliance-vm" };
    let p = home()?.join(".appliance").join("bin").join(exe);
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

pub fn list_vms() -> Result<Vec<Vm>, String> {
    let stdout = run_vm(&["list"])?;
    serde_json::from_str(stdout.trim()).map_err(|e| format!("appliance-vm list: bad JSON: {e}"))
}

pub fn start_vm(name: &str) -> Result<(), String> {
    run_vm(&["start", name]).map(|_| ())
}

pub fn stop_vm(name: &str) -> Result<(), String> {
    run_vm(&["stop", name]).map(|_| ())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfilesFile {
    active_profile: Option<String>,
    #[serde(default)]
    profiles: serde_json::Map<String, serde_json::Value>,
}

/// Cluster ids + API URLs from `~/.appliance/profiles.json`. Only `apiUrl`
/// is read; secrets in the file are never copied out.
pub fn list_clusters() -> Result<Vec<Cluster>, String> {
    let path = home()
        .ok_or("no home directory")?
        .join(".appliance")
        .join("profiles.json");
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    let file: ProfilesFile =
        serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))?;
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

/// TCP reachability of a cluster API URL (a spike stand-in for the SDK's
/// health call: the native client has no TS SDK until Bun bindings land).
pub fn probe(api_url: &str) -> bool {
    let (default_port, rest) = if let Some(r) = api_url.strip_prefix("https://") {
        (443, r)
    } else if let Some(r) = api_url.strip_prefix("http://") {
        (80, r)
    } else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or("");
    let addr = if authority.rsplit_once(':').is_some_and(|(_, p)| p.parse::<u16>().is_ok()) {
        authority.to_string()
    } else {
        format!("{authority}:{default_port}")
    };
    let Ok(mut addrs) = addr.to_socket_addrs() else {
        return false;
    };
    addrs.any(|a| TcpStream::connect_timeout(&a, Duration::from_millis(800)).is_ok())
}
