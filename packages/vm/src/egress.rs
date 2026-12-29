//! Outbound-traffic control for a microVM.
//!
//! Borrowing Docker's sandbox model: all of the guest's egress is
//! routed through a forward proxy that Appliance runs and the desktop
//! controls. The proxy enforces an allow/deny policy by destination
//! host, so a workload can be confined to a known set of endpoints —
//! the desktop edits the policy file, the proxy picks it up live.
//!
//! This module is the policy + proxy core. It handles HTTP `CONNECT`
//! (the HTTPS path: decide by the tunnel host, then splice or refuse)
//! and plain-HTTP forwarding (decide by the Host header). It does not
//! yet decrypt TLS — host-level control needs only the CONNECT target
//! and SNI, which travel in the clear. TLS interception (a generated
//! CA + per-host leaf certs, for payload inspection) layers on top in
//! a later pass; the CA scaffolding lives alongside this.
//!
//! Routing the guest's traffic into the proxy (HTTP(S)_PROXY in the
//! workloads, or a transparent redirect) is a separate wiring step —
//! the proxy is independently runnable and testable on the host
//! (`curl -x http://127.0.0.1:<port> https://example.com`).

use anyhow::{bail, Context, Result};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use crate::mitm;
use crate::netstack::guard::is_local_target;
use crate::spec::{NetLink, VmPaths, WslMode};

/// What the proxy does with a connection no explicit rule covers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Allow,
    Deny,
}

fn default_action() -> Action {
    // Allow by default: the policy is opt-in confinement, not a
    // breaking change to existing workloads. A user (or the desktop)
    // tightens it by switching the default to "deny" + an allowlist.
    Action::Allow
}

/// Desktop-controlled outbound policy. Persisted as JSON next to the
/// VM's other state; reloaded per connection so edits apply live.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EgressPolicy {
    #[serde(default = "default_action")]
    pub default: Action,
    /// Host suffixes to allow (e.g. `github.com` matches `github.com`
    /// and `api.github.com`).
    #[serde(default)]
    pub allow: Vec<String>,
    /// Host suffixes to deny. Deny wins over allow.
    #[serde(default)]
    pub deny: Vec<String>,
    /// Intercept TLS on allowed HTTPS connections — terminate with a
    /// minted leaf (guest trusts the VM CA), inspect/log the decrypted
    /// request, re-originate upstream. Off by default: blind tunnel.
    #[serde(default)]
    pub mitm: bool,
}

/// Whether policy is a hard host boundary or a bypassable guest proxy.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EgressBoundary {
    Enforced,
    Cooperative,
}

/// Effective enforcement capability, kept separate from the flattened policy
/// fields and stable `boundary` scalar.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EgressEnforcement {
    pub backend: String,
    pub bypassable: bool,
    pub scope: Vec<String>,
}

impl EgressBoundary {
    pub fn for_link(netstack: bool) -> Self {
        if netstack {
            Self::Enforced
        } else {
            Self::Cooperative
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Enforced => "enforced (netstack)",
            Self::Cooperative => "cooperative (in-guest proxy)",
        }
    }
}

/// Machine-readable effective policy returned by `egress policy`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EgressPolicyOutput {
    #[serde(flatten)]
    pub policy: EgressPolicy,
    pub boundary: EgressBoundary,
    pub enforcement: EgressEnforcement,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wsl_mode: Option<WslMode>,
    /// Authenticated Runtime policies, present for WSL Runtime pools. Secret
    /// selectors are deliberately not part of this observation shape.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub apps: Option<Vec<RuntimeAppPolicyOutput>>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeAppPolicyOutput {
    pub app: String,
    pub principal: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
    pub hosts: Vec<RuntimeHostPolicyOutput>,
    pub mitm: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeHostPolicyOutput {
    pub host: String,
    pub ports: Vec<u16>,
}

impl EgressPolicyOutput {
    pub fn for_backend(policy: EgressPolicy, netstack: bool, backend: &str, wsl_mode: WslMode) -> Self {
        let enforced = netstack && backend != "wsl";
        Self {
            policy,
            boundary: EgressBoundary::for_link(enforced),
            enforcement: EgressEnforcement {
                backend: backend.to_string(),
                bypassable: !enforced,
                scope: if enforced {
                    vec!["tcp".into(), "udp".into(), "dns".into()]
                } else {
                    vec!["http".into(), "https".into()]
                },
            },
            wsl_mode: (backend == "wsl").then_some(wsl_mode),
            apps: None,
        }
    }
}

/// Host-enforced policy for one runnable app/service leaf. The runtime
/// controller writes this resolved record to
/// `~/.appliance/runtime/<app>/effective.json`; it is deliberately free of
/// manifest/requested state so the engine can consume only granted policy.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimePolicy {
    pub version: u32,
    pub app: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
    pub vm: String,
    pub principal: String,
    pub source: Ipv4Addr,
    pub policy: EgressPolicy,
    /// Granted destination ports for each normalized allow suffix. Every
    /// runtime allow entry must have a non-empty port set.
    pub allow_ports: BTreeMap<String, Vec<u16>>,
    /// Host-minted per-start proxy bearer. It is persisted only in the
    /// ACL-protected effective state and never included in policy output or
    /// logs. `None` means this principal has no live proxy session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) proxy_credential: Option<ProxyCredential>,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(transparent)]
pub(crate) struct ProxyCredential(String);

impl std::fmt::Debug for ProxyCredential {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("<redacted>")
    }
}

impl RuntimePolicy {
    pub fn allowed_ports_for(&self, host: &str) -> Vec<u16> {
        let mut ports = self
            .allow_ports
            .iter()
            .filter(|(suffix, _)| host_matches(host, suffix))
            .flat_map(|(_, ports)| ports.iter().copied())
            .collect::<Vec<_>>();
        ports.sort_unstable();
        ports.dedup();
        ports
    }

    pub fn allows_host_port(&self, host: &str, port: u16) -> bool {
        self.policy.allows(host) && self.allowed_ports_for(host).contains(&port)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RuntimePolicyFile {
    version: u32,
    app: String,
    principals: Vec<RuntimePolicy>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RuntimeFileStamp {
    modified: Option<SystemTime>,
    len: u64,
    #[cfg(unix)]
    inode: u64,
}

#[derive(Debug, Clone)]
struct CachedRuntimeFile {
    stamp: RuntimeFileStamp,
    policies: Option<Vec<RuntimePolicy>>,
}

#[derive(Debug, Default)]
struct RuntimePolicyCache {
    root: PathBuf,
    files: BTreeMap<PathBuf, CachedRuntimeFile>,
}

static RUNTIME_POLICY_CACHE: OnceLock<Mutex<RuntimePolicyCache>> = OnceLock::new();

#[cfg(test)]
pub(crate) static RUNTIME_ENV_TEST_LOCK: Mutex<()> = Mutex::new(());

/// The selected policy context. Only the VM's historical `.2` lease may use
/// `Legacy`; all other addresses are runtime principals and fail closed when
/// their effective policy is absent or invalid.
#[derive(Debug, Clone)]
pub enum PolicyContext {
    Legacy(EgressPolicy),
    Runtime(RuntimePolicy),
    Unknown { source: Ipv4Addr },
}

impl PolicyContext {
    pub fn policy(&self) -> EgressPolicy {
        match self {
            Self::Legacy(policy) => policy.clone(),
            Self::Runtime(runtime) => runtime.policy.clone(),
            Self::Unknown { .. } => EgressPolicy {
                default: Action::Deny,
                allow: Vec::new(),
                deny: Vec::new(),
                mitm: false,
            },
        }
    }

    pub fn principal(&self) -> String {
        match self {
            Self::Legacy(_) => "vm".to_string(),
            Self::Runtime(runtime) => runtime.principal.clone(),
            Self::Unknown { source, .. } => format!("unknown:{source}"),
        }
    }

    pub fn is_runtime(&self) -> bool {
        !matches!(self, Self::Legacy(_))
    }
}

impl Default for EgressPolicy {
    fn default() -> Self {
        Self {
            default: default_action(),
            allow: Vec::new(),
            deny: Vec::new(),
            mitm: false,
        }
    }
}

pub fn host_matches(host: &str, suffix: &str) -> bool {
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    let suffix = suffix
        .trim()
        .trim_start_matches('.')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if suffix.is_empty() {
        return false;
    }
    host == suffix || host.ends_with(&format!(".{suffix}"))
}

impl EgressPolicy {
    /// Is this policy doing anything? A permissive default with no
    /// rules and no interception is inert — workloads need not be
    /// routed through the proxy at all.
    pub fn is_active(&self) -> bool {
        self.default == Action::Deny || !self.allow.is_empty() || !self.deny.is_empty() || self.mitm
    }

    /// Allow this destination host? Deny rules win, then allow rules,
    /// then the default. `host` may carry a `:port` — it's stripped.
    pub fn allows(&self, host_port: &str) -> bool {
        let host = match host_port.rsplit_once(':') {
            Some((host, port)) if port.bytes().all(|b| b.is_ascii_digit()) => host,
            _ => host_port,
        };
        // An IPv6 literal arrives bracketed (`[::1]`); the rsplit above
        // also trims a trailing `:port`, leaving the brackets — fine
        // for suffix matching, which only cares about names.
        if self.deny.iter().any(|s| host_matches(host, s)) {
            return false;
        }
        if self.allow.iter().any(|s| host_matches(host, s)) {
            return true;
        }
        self.default == Action::Allow
    }
}

fn policy_path(name: &str) -> PathBuf {
    VmPaths::for_name(name).dir.join("egress-policy.json")
}

/// The baked sane default allowlist for `net_link = Netstack` VMs
/// (docs/egress-firewall.md; docs/multi-agent-adapters.md §5): the package
/// mirrors, registries, git hosts, and the model APIs a fresh agent/dev VM
/// needs, suffix-matched by [`host_matches`]. `githubusercontent.com` is the
/// suffix form of the doc's `*.githubusercontent.com` wildcard;
/// `githubcopilot.com` covers `api.githubcopilot.com` + `*.githubcopilot.com`.
pub const NETSTACK_ALLOWLIST: &[&str] = &[
    // api / model
    "api.anthropic.com",
    "api.openai.com", // codex (OpenAI Codex CLI) — docs/multi-agent-adapters.md §5
    "githubcopilot.com", // copilot model leg: api.githubcopilot.com + *.githubcopilot.com — §5
    // alpine packages
    "dl-cdn.alpinelinux.org",
    // language package registries
    "registry.npmjs.org",
    "pypi.org",
    "files.pythonhosted.org",
    "crates.io",
    "static.crates.io",
    // git  (these ALSO cover Copilot's github hosts: github.com covers
    // api.github.com — the PAT-broker leg — and githubusercontent.com covers
    // copilot-proxy. + origin-tracker.githubusercontent.com)
    "github.com",
    "codeload.github.com",
    "githubusercontent.com",
    // container registries
    "registry-1.docker.io",
    "auth.docker.io",
    "production.cloudflare.docker.com",
    "ghcr.io",
];

/// The **effective** egress policy for a Netstack VM: a hard default-DENY
/// boundary plus the baked allowlist, merged over the operator's persisted
/// allow/deny rules (deny always wins, via [`EgressPolicy::allows`]).
///
/// This is opt-in and Netstack-only: the global [`EgressPolicy::default`]
/// stays `Allow` so the legacy NAT proxy and its callers are untouched
/// (the global default-flip is F4). For the host-mediated boundary the
/// default is **Deny** regardless of the persisted file's serde-default
/// `Allow`, so an operator can never accidentally leave the boundary wide
/// open — they tighten with `deny` rules and widen with `allow` rules.
pub fn netstack_policy(name: &str) -> EgressPolicy {
    let mut p = load_policy(name);
    p.default = Action::Deny;
    for h in NETSTACK_ALLOWLIST {
        if !p.allow.iter().any(|a| a.eq_ignore_ascii_case(h)) {
            p.allow.push((*h).to_string());
        }
    }
    p
}

fn appliance_home() -> PathBuf {
    let home = crate::store::user_home().unwrap_or_else(|| PathBuf::from("."));
    home.join(".appliance")
}

pub fn runtime_root() -> PathBuf {
    std::env::var_os("APPLIANCE_RUNTIME_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| appliance_home().join("runtime"))
}

fn valid_component(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn validate_runtime_identity(policy: &RuntimePolicy) -> Result<()> {
    if policy.version != 1 {
        bail!("unsupported runtime policy version {}", policy.version);
    }
    if !valid_component(&policy.app) || !valid_component(&policy.vm) {
        bail!("runtime app and VM names must be safe path components");
    }
    if policy.source.octets()[3] < 10
        || policy.source == Ipv4Addr::new(192, 168, 127, 255)
        || policy.source.octets()[..3] != crate::netstack::GUEST_IP.octets()[..3]
    {
        bail!("runtime principal source must be in 192.168.127.10-254");
    }
    let expected = match &policy.service {
        Some(service) if valid_component(service) => format!("{}/{service}", policy.app),
        Some(_) => bail!("runtime service must be a safe path component"),
        None => policy.app.clone(),
    };
    if policy.principal != expected {
        bail!(
            "principal '{}' does not match app/service identity '{expected}'",
            policy.principal
        );
    }
    Ok(())
}

/// Normalize and validate a runtime hostname suffix. Runtime policy never
/// accepts the legacy raw-IP/CIDR hatch, URLs, ports, or single public-suffix
/// labels. `*.` is accepted only as spelling for ordinary suffix matching.
pub fn normalize_runtime_host(raw: &str) -> Result<String> {
    let raw = raw.trim().trim_end_matches('.');
    let raw = raw.strip_prefix("*.").unwrap_or(raw);
    if raw.is_empty()
        || raw.contains(['/', '\\', '@', ':'])
        || raw.contains("..")
        || raw.parse::<IpAddr>().is_ok()
        || raw
            .split_once('/')
            .is_some_and(|(ip, bits)| ip.parse::<IpAddr>().is_ok() && bits.parse::<u8>().is_ok())
    {
        bail!("runtime egress entry must be a DNS hostname suffix, got '{raw}'");
    }
    let host = idna::domain_to_ascii(raw)
        .map_err(|_| anyhow::anyhow!("invalid internationalized hostname '{raw}'"))?
        .to_ascii_lowercase();
    const PUBLIC_SUFFIXES: &[&str] = &[
        "com", "net", "org", "edu", "gov", "mil", "io", "dev", "app", "co.uk", "org.uk",
        "com.au", "co.jp",
    ];
    if host.len() > 253
        || !host.contains('.')
        || PUBLIC_SUFFIXES.contains(&host.as_str())
        || host.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    {
        bail!("invalid or public-suffix-only runtime egress host '{raw}'");
    }
    Ok(host)
}

fn validate_runtime_policy(mut runtime: RuntimePolicy) -> Result<RuntimePolicy> {
    validate_runtime_identity(&runtime)?;
    if let Some(credential) = &runtime.proxy_credential {
        let decoded = URL_SAFE_NO_PAD
            .decode(credential.0.as_bytes())
            .context("runtime proxy credential must be base64url without padding")?;
        if decoded.len() != 32 || credential.0.len() != 43 {
            bail!("runtime proxy credential must encode exactly 32 random bytes");
        }
    }
    runtime.policy.default = Action::Deny;
    runtime.policy.allow = runtime
        .policy
        .allow
        .iter()
        .map(|host| normalize_runtime_host(host))
        .collect::<Result<Vec<_>>>()?;
    runtime.policy.deny = runtime
        .policy
        .deny
        .iter()
        .map(|host| normalize_runtime_host(host))
        .collect::<Result<Vec<_>>>()?;
    runtime.policy.allow.sort();
    runtime.policy.allow.dedup();
    runtime.policy.deny.sort();
    runtime.policy.deny.dedup();
    let mut normalized_ports = BTreeMap::new();
    for (host, mut ports) in runtime.allow_ports {
        let host = normalize_runtime_host(&host)?;
        ports.sort_unstable();
        ports.dedup();
        if ports.is_empty() || ports.contains(&0) {
            bail!("runtime allow port sets must contain non-zero TCP ports");
        }
        if normalized_ports.insert(host.clone(), ports).is_some() {
            bail!("duplicate normalized runtime allow host '{host}'");
        }
    }
    if runtime.policy.allow.iter().any(|host| !normalized_ports.contains_key(host))
        || normalized_ports.keys().any(|host| !runtime.policy.allow.contains(host))
    {
        bail!("runtime policy allow and allowPorts must name the same normalized hosts");
    }
    runtime.allow_ports = normalized_ports;
    Ok(runtime)
}

pub fn parse_runtime_policy(raw: &str) -> Result<RuntimePolicy> {
    let value: serde_json::Value =
        serde_json::from_str(raw).context("parse runtime effective policy")?;
    if value
        .pointer("/policy/mitm")
        .and_then(serde_json::Value::as_bool)
        .is_none()
    {
        bail!("runtime effective policy must resolve the inspection default as policy.mitm");
    }
    validate_runtime_policy(serde_json::from_str(raw).context("parse runtime effective policy")?)
}

fn runtime_policy_path(app: &str) -> Result<PathBuf> {
    if !valid_component(app) {
        bail!("runtime app must be a safe path component");
    }
    Ok(runtime_root().join(app).join("effective.json"))
}

pub fn save_runtime_policy(runtime: &RuntimePolicy) -> Result<()> {
    save_runtime_policy_inner(runtime, true)
}

fn save_runtime_policy_inner(runtime: &RuntimePolicy, preserve_credential: bool) -> Result<()> {
    let mut runtime = validate_runtime_policy(runtime.clone())?;
    let path = runtime_policy_path(&runtime.app)?;
    let parent = path.parent().context("runtime policy parent")?;
    std::fs::create_dir_all(parent)?;
    let existing = if path.exists() {
        load_runtime_file(&path)
            .with_context(|| format!("refuse to replace invalid {}", path.display()))?
    } else {
        Vec::new()
    };
    if preserve_credential && runtime.proxy_credential.is_none() {
        runtime.proxy_credential = existing
            .iter()
            .find(|stored| stored.vm == runtime.vm && stored.principal == runtime.principal)
            .and_then(|stored| stored.proxy_credential.clone());
    }
    let mut principals = existing
        .into_iter()
        .filter(|existing| existing.principal != runtime.principal)
        .collect::<Vec<_>>();
    principals.push(runtime.clone());
    principals.sort_by(|a, b| a.principal.cmp(&b.principal));
    let stored = RuntimePolicyFile {
        version: 1,
        app: runtime.app.clone(),
        principals,
    };
    crate::fs_acl::write_secret_file(&path, &serde_json::to_vec_pretty(&stored)?)?;
    invalidate_runtime_policy_cache(&path);
    Ok(())
}

pub fn remove_runtime_policy(vm: &str, principal: &str) -> Result<bool> {
    let path = runtime_policy_path(principal)?;
    if !path.exists() {
        return Ok(false);
    }
    let mut principals = load_runtime_file(&path)
        .with_context(|| format!("refuse to edit invalid {}", path.display()))?;
    let before = principals.len();
    principals.retain(|runtime| runtime.vm != vm || runtime.principal != principal);
    if principals.len() == before {
        return Ok(false);
    }
    if principals.is_empty() {
        std::fs::remove_file(&path).with_context(|| format!("remove {}", path.display()))?;
    } else {
        let stored = RuntimePolicyFile {
            version: 1,
            app: principal.to_string(),
            principals,
        };
        crate::fs_acl::write_secret_file(&path, &serde_json::to_vec_pretty(&stored)?)?;
    }
    invalidate_runtime_policy_cache(&path);
    Ok(true)
}

fn load_runtime_file(path: &Path) -> Result<Vec<RuntimePolicy>> {
    let raw = std::fs::read_to_string(path)?;
    if let Ok(single) = parse_runtime_policy(&raw) {
        return Ok(vec![single]);
    }
    let stored: RuntimePolicyFile =
        serde_json::from_str(&raw).context("parse runtime effective policy file")?;
    if stored.version != 1 || !valid_component(&stored.app) {
        bail!("invalid runtime effective policy file identity");
    }
    stored
        .principals
        .into_iter()
        .map(|runtime| {
            if runtime.app != stored.app {
                bail!("runtime policy app does not match effective policy directory");
            }
            validate_runtime_policy(runtime)
        })
        .collect()
}

fn runtime_file_stamp(path: &Path) -> Option<RuntimeFileStamp> {
    let metadata = std::fs::metadata(path).ok()?;
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    Some(RuntimeFileStamp {
        modified: metadata.modified().ok(),
        len: metadata.len(),
        #[cfg(unix)]
        inode: metadata.ino(),
    })
}

fn runtime_cache() -> &'static Mutex<RuntimePolicyCache> {
    RUNTIME_POLICY_CACHE.get_or_init(|| Mutex::new(RuntimePolicyCache::default()))
}

fn invalidate_runtime_policy_cache(path: &Path) {
    let mut cache = runtime_cache()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    cache.files.remove(path);
}

#[cfg(test)]
pub(crate) fn clear_runtime_policy_cache() {
    let mut cache = runtime_cache()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    *cache = RuntimePolicyCache::default();
}

#[cfg(test)]
pub(crate) fn with_runtime_test_root<T>(label: &str, test: impl FnOnce(&Path) -> T) -> T {
    struct Restore {
        old: Option<std::ffi::OsString>,
        root: PathBuf,
    }
    impl Drop for Restore {
        fn drop(&mut self) {
            if let Some(old) = self.old.take() {
                std::env::set_var("APPLIANCE_RUNTIME_ROOT", old);
            } else {
                std::env::remove_var("APPLIANCE_RUNTIME_ROOT");
            }
            clear_runtime_policy_cache();
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    let _lock = RUNTIME_ENV_TEST_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let root = std::env::temp_dir().join(format!(
        "appliance-runtime-{label}-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let restore = Restore {
        old: std::env::var_os("APPLIANCE_RUNTIME_ROOT"),
        root: root.clone(),
    };
    std::env::set_var("APPLIANCE_RUNTIME_ROOT", &root);
    clear_runtime_policy_cache();
    let result = test(&root);
    drop(restore);
    result
}

fn all_runtime_policies() -> Vec<RuntimePolicy> {
    let root = runtime_root();
    let mut cache = runtime_cache()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    if cache.root != root {
        cache.root = root.clone();
        cache.files.clear();
    }
    let Ok(entries) = std::fs::read_dir(&root) else {
        cache.files.clear();
        return Vec::new();
    };
    let mut seen = BTreeSet::new();
    let mut policies = Vec::new();
    for entry in entries.flatten() {
        let app = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path().join("effective.json");
        let Some(stamp) = runtime_file_stamp(&path) else {
            continue;
        };
        seen.insert(path.clone());
        let cached = cache
            .files
            .get(&path)
            .filter(|cached| cached.stamp == stamp);
        let loaded = if let Some(cached) = cached {
            cached.policies.clone()
        } else {
            let loaded = load_runtime_file(&path)
                .ok()
                .filter(|items| items.iter().all(|runtime| runtime.app == app));
            cache.files.insert(
                path,
                CachedRuntimeFile {
                    stamp,
                    policies: loaded.clone(),
                },
            );
            loaded
        };
        if let Some(mut loaded) = loaded {
            policies.append(&mut loaded);
        }
    }
    cache.files.retain(|path, _| seen.contains(path));
    policies
}

fn runtime_app_policy_outputs(vm: &str) -> Vec<RuntimeAppPolicyOutput> {
    let mut apps = all_runtime_policies()
        .into_iter()
        .filter(|runtime| runtime.vm == vm)
        .map(|runtime| RuntimeAppPolicyOutput {
            app: runtime.app,
            principal: runtime.principal,
            service: runtime.service,
            hosts: runtime
                .allow_ports
                .into_iter()
                .map(|(host, ports)| RuntimeHostPolicyOutput { host, ports })
                .collect(),
            mitm: runtime.policy.mitm,
        })
        .collect::<Vec<_>>();
    apps.sort_by(|left, right| left.principal.cmp(&right.principal));
    apps
}

/// Best-effort removal of every Runtime principal owned by a deleted VM.
/// Results stay per-principal so VM deletion can report store failures without
/// resurrecting or failing an otherwise-complete backend deletion.
pub fn prune_runtime_policies_for_vm(vm: &str) -> Vec<(String, Result<bool>)> {
    let mut principals = all_runtime_policies()
        .into_iter()
        .filter(|runtime| runtime.vm == vm)
        .map(|runtime| runtime.principal)
        .collect::<Vec<_>>();
    principals.sort();
    principals.dedup();
    principals
        .into_iter()
        .map(|principal| {
            let result = remove_runtime_policy(vm, &principal);
            (principal, result)
        })
        .collect()
}

pub fn runtime_policy_for_principal(vm: &str, principal: &str) -> Option<RuntimePolicy> {
    let mut matches = all_runtime_policies()
        .into_iter()
        .filter(|runtime| runtime.vm == vm && runtime.principal == principal);
    let found = matches.next()?;
    matches.next().is_none().then_some(found)
}

/// Rotate the per-app proxy bearer for a new task start. Issuing happens only
/// after the start plan has matched the persisted Runtime pool spec, so a
/// rejected plan never gains a credential.
pub fn issue_runtime_proxy_credential(vm: &str, principal: &str) -> Result<String> {
    let mut runtime = runtime_policy_for_principal(vm, principal)
        .with_context(|| format!("no runtime policy for {vm}/{principal}"))?;
    if runtime.app != principal || runtime.principal != principal || runtime.service.is_some() {
        bail!("runtime proxy credentials may only be issued to an app principal");
    }
    let mut random = [0u8; 32];
    SystemRandom::new()
        .fill(&mut random)
        .map_err(|_| anyhow::anyhow!("generate runtime proxy credential"))?;
    let credential = URL_SAFE_NO_PAD.encode(random);
    runtime.proxy_credential = Some(ProxyCredential(credential.clone()));
    save_runtime_policy_inner(&runtime, false)?;
    Ok(credential)
}

/// Revoke only the live proxy bearer while retaining the resolved policy for
/// inspection/retry. Normal stop/uninstall/delete remove the complete policy;
/// this narrower path is used when a start fails after credential issuance.
pub fn revoke_runtime_proxy_credential(vm: &str, principal: &str) -> Result<bool> {
    let Some(mut runtime) = runtime_policy_for_principal(vm, principal) else {
        return Ok(false);
    };
    if runtime.proxy_credential.take().is_none() {
        return Ok(false);
    }
    save_runtime_policy_inner(&runtime, false)?;
    Ok(true)
}

pub fn policy_for(vm: &str, source: Ipv4Addr) -> PolicyContext {
    // Residual compatibility: pooled guest-root .2 retains the legacy baked
    // dev allowlist and credential broker.
    // TODO(runtime-spec): a future runtime:true VmSpec flag must switch .2
    // to a default-deny runtime context instead.
    if source == crate::netstack::GUEST_IP {
        return PolicyContext::Legacy(netstack_policy(vm));
    }
    let mut matches = all_runtime_policies()
        .into_iter()
        .filter(|runtime| runtime.vm == vm && runtime.source == source);
    let Some(found) = matches.next() else {
        return PolicyContext::Unknown { source };
    };
    if matches.next().is_some() {
        PolicyContext::Unknown { source }
    } else {
        PolicyContext::Runtime(found)
    }
}

pub fn should_inspect_runtime(policy: &EgressPolicy, allowed: bool) -> bool {
    policy.mitm && allowed
}

/// Does this VM enforce the host-side netstack boundary? True when the
/// VM's resolved link is `Netstack` (persisted, or forced by the global
/// `APPLIANCE_NETSTACK=1` override). This is the gate the effective-policy
/// display keys off: a Netstack VM enforces default-Deny + the baked
/// allowlist regardless of the persisted file's serde-default `Allow`,
/// whereas a NAT VM enforces exactly its (cooperative) persisted policy.
/// Mirrors the `spec.net_link()` gate the backend uses to wire the link
/// (`backend/vz/mod.rs`), so what we show is what is enforced.
pub fn is_netstack(name: &str) -> bool {
    match crate::store::load_spec(name).ok().flatten() {
        Some(spec) => spec.net_link() == NetLink::Netstack,
        // No persisted spec yet: only the global override can force it on.
        None => std::env::var("APPLIANCE_NETSTACK")
            .map(|v| v == "1")
            .unwrap_or(false),
    }
}

/// Persisted WSL posture, or the global default captured by a fresh spec when
/// this VM has not been created yet. Missing/corrupt state always fails safe.
pub fn wsl_mode(name: &str) -> WslMode {
    crate::store::load_spec(name)
        .ok()
        .flatten()
        .map(|spec| spec.wsl_mode)
        .unwrap_or_else(|| crate::spec::VmSpec::defaults(name).wsl_mode)
}

fn is_wsl_runtime(name: &str, backend: &str) -> bool {
    backend == "wsl"
        && crate::store::load_spec(name)
            .ok()
            .flatten()
            .is_some_and(|spec| spec.runtime)
}

fn effective_policy_for_backend(name: &str, backend: &str) -> EgressPolicy {
    if is_wsl_runtime(name, backend) {
        runtime_proxy_summary_policy(name)
    } else if is_netstack(name) && backend != "wsl" {
        netstack_policy(name)
    } else {
        load_policy(name)
    }
}

fn runtime_proxy_summary_policy(name: &str) -> EgressPolicy {
    EgressPolicy {
        default: Action::Deny,
        allow: Vec::new(),
        deny: load_policy(name).deny,
        mitm: false,
    }
}

fn proxy_policy_for_backend(name: &str, backend: &str) -> EgressPolicy {
    if is_wsl_runtime(name, backend) {
        runtime_proxy_summary_policy(name)
    } else {
        load_policy(name)
    }
}

/// The policy actually enforced at the boundary for this VM — the single
/// source of truth for display, so `egress policy`/`list` never lie about
/// what's enforced (Quinn's F2 observability nit). A Netstack VM's
/// enforced policy is the hard default-Deny + baked allowlist boundary
/// ([`netstack_policy`]); a NAT VM's is exactly its persisted cooperative
/// policy ([`load_policy`], default-Allow). Keeping NAT on `load_policy`
/// is what leaves NAT-VM behaviour unchanged.
pub fn effective_policy(name: &str) -> EgressPolicy {
    effective_policy_for_backend(name, crate::backend::platform_backend_name())
}

pub fn effective_policy_output(name: &str) -> EgressPolicyOutput {
    let backend = crate::backend::platform_backend_name();
    let netstack = is_netstack(name);
    let mut output = EgressPolicyOutput::for_backend(
        effective_policy_for_backend(name, backend),
        netstack,
        backend,
        wsl_mode(name),
    );
    if is_wsl_runtime(name, backend) {
        output.enforcement.scope.push("per-app".into());
        output.apps = Some(runtime_app_policy_outputs(name));
    }
    output
}

/// Render the **effective** egress policy as a human-readable report.
///
/// For a Netstack VM this reconciles the persisted file (which keeps the
/// serde-default `Allow` so the legacy callers are untouched) with what
/// the netstack forces in memory: a hard default-**Deny** plus the baked
/// [`NETSTACK_ALLOWLIST`]. It distinguishes the three categories an
/// operator needs to reason about reachability — **baked-allow**
/// (always-on for Netstack VMs), **operator-allow** (rules you added),
/// and **operator-deny** (which win over either) — annotating any
/// allow entry a deny rule overrides. For a NAT VM it shows the persisted
/// cooperative policy as-is. Pure (takes the persisted policy + the link
/// kind) so the rendering is unit-tested without a VM.
pub fn render_effective_policy_for_backend(
    name: &str,
    persisted: &EgressPolicy,
    netstack: bool,
    backend: &str,
    wsl_mode: WslMode,
) -> String {
    render_effective_policy_for_backend_inner(
        name,
        persisted,
        netstack,
        backend,
        wsl_mode,
        is_wsl_runtime(name, backend),
    )
}

fn render_effective_policy_for_backend_inner(
    name: &str,
    persisted: &EgressPolicy,
    netstack: bool,
    backend: &str,
    wsl_mode: WslMode,
    runtime_wsl: bool,
) -> String {
    let denied = |h: &str| persisted.deny.iter().any(|d| host_matches(h, d));
    let mut out = String::new();
    let enforced = netstack && backend != "wsl";

    if runtime_wsl {
        out.push_str(match wsl_mode {
            WslMode::Cooperative => {
                "WSL NAT - cooperative proxy, bypassable; direct TCP/UDP is not blocked\n"
            }
            WslMode::Strict => "WSL NAT - strict: apps with egress grants are refused\n",
        });
        let default = match persisted.default {
            Action::Allow => "ALLOW",
            Action::Deny => "DENY",
        };
        out.push_str(&format!(
            "EFFECTIVE egress policy for '{name}'  (boundary: {})\n",
            match wsl_mode {
                WslMode::Strict => "strict",
                WslMode::Cooperative => EgressBoundary::Cooperative.label(),
            }
        ));
        out.push_str(&format!("  default: {default}\n"));
    } else if enforced {
        let boundary = EgressBoundary::for_link(true);
        out.push_str(&format!(
            "EFFECTIVE egress policy for '{name}'  (boundary: {})\n",
            boundary.label()
        ));
        out.push_str(
            "  default: DENY  (host-enforced; the persisted file keeps the serde-default allow, the netstack forces deny)\n",
        );
    } else {
        let boundary = EgressBoundary::for_link(false);
        let default = match persisted.default {
            Action::Allow => "ALLOW",
            Action::Deny => "DENY",
        };
        out.push_str(&format!(
            "egress policy for '{name}'  (boundary: {})\n",
            boundary.label()
        ));
        out.push_str(&format!("  default: {default}\n"));
    }

    // Deny rules first — they win over every allow (baked or operator).
    out.push_str("\n  operator deny rules (deny wins over any allow):\n");
    if persisted.deny.is_empty() {
        out.push_str("    (none)\n");
    } else {
        for h in &persisted.deny {
            out.push_str(&format!("    ✗ {h}\n"));
        }
    }

    if enforced {
        out.push_str("\n  baked allowlist (always-on for Netstack VMs):\n");
        for h in NETSTACK_ALLOWLIST {
            if denied(h) {
                out.push_str(&format!(
                    "    ✗ {h}  (overridden by an operator deny rule)\n"
                ));
            } else {
                out.push_str(&format!("    ✓ {h}\n"));
            }
        }
    }

    // Operator allow rules: the hosts the operator added beyond the baked
    // set (a Netstack VM merges the baked list into `allow`, so filter it
    // out here to keep the two categories distinct).
    let is_baked = |h: &str| NETSTACK_ALLOWLIST.iter().any(|b| b.eq_ignore_ascii_case(h));
    let operator_allow: Vec<&String> = persisted
        .allow
        .iter()
        .filter(|h| !(enforced && is_baked(h)))
        .collect();
    out.push_str("\n  operator allow rules:\n");
    if operator_allow.is_empty() {
        out.push_str("    (none)\n");
    } else {
        for h in operator_allow {
            if denied(h) {
                out.push_str(&format!(
                    "    ✗ {h}  (overridden by an operator deny rule)\n"
                ));
            } else {
                out.push_str(&format!("    ✓ {h}\n"));
            }
        }
    }

    out.push_str(&format!(
        "\n  TLS interception (mitm): {}\n",
        if persisted.mitm { "on" } else { "off" }
    ));
    if runtime_wsl {
        let apps = runtime_app_policy_outputs(name);
        out.push_str("\n  authenticated per-app Runtime policies:\n");
        if apps.is_empty() {
            out.push_str("    (none)\n");
        } else {
            for app in apps {
                out.push_str(&format!(
                    "    {}  (principal: {}, mitm: {})\n",
                    app.app,
                    app.principal,
                    if app.mitm { "on" } else { "off" }
                ));
                if app.hosts.is_empty() {
                    out.push_str("      (no hosts)\n");
                } else {
                    for host in app.hosts {
                        let ports = host
                            .ports
                            .iter()
                            .map(u16::to_string)
                            .collect::<Vec<_>>()
                            .join(",");
                        out.push_str(&format!("      ✓ {}  tcp/{ports}\n", host.host));
                    }
                }
            }
        }
        out.push_str("    no credential: denied with 407 Proxy Authentication Required\n");
    }
    out
}

/// Load the VM's policy, or a permissive default when none is set.
pub fn load_policy(name: &str) -> EgressPolicy {
    let path = policy_path(name);
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// Persist the VM's policy (creating the state dir if needed).
pub fn save_policy(name: &str, policy: &EgressPolicy) -> Result<()> {
    let path = policy_path(name);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(policy)?;
    std::fs::write(&path, json).with_context(|| format!("write {}", path.display()))?;
    Ok(())
}

/// Run the forward proxy until killed. Reloads the policy per
/// connection so the desktop's edits take effect without a restart.
pub fn run_proxy(name: &str, addr: SocketAddr, log: bool) -> Result<()> {
    let (listener, ctx) = build(name, addr, log)?;
    let policy = proxy_policy_for_backend(name, crate::backend::platform_backend_name());
    println!(
        "egress proxy for VM '{name}' listening on {}",
        listener.local_addr().unwrap_or(addr)
    );
    println!(
        "policy: default={:?}, {} allow, {} deny rules, mitm={}",
        policy.default,
        policy.allow.len(),
        policy.deny.len(),
        policy.mitm
    );
    accept_loop(listener, ctx); // blocks until the listener dies
    Ok(())
}

/// Start the proxy on a background thread (used by `vm run`, so the
/// proxy lives exactly as long as the VM host process). Returns once
/// it's bound; the accept loop runs detached.
pub fn spawn(name: &str, addr: SocketAddr, log: bool) -> Result<()> {
    let (listener, ctx) = build(name, addr, log)?;
    std::thread::spawn(move || accept_loop(listener, ctx));
    Ok(())
}

/// Bind the listener and assemble the per-connection context (policy
/// name + TLS material). The CA is generated on first use so an
/// intercepted connection doesn't pay for it; it's harmless (unused)
/// when MITM is off.
fn build(name: &str, addr: SocketAddr, log: bool) -> Result<(TcpListener, Arc<ProxyCtx>)> {
    let listener = TcpListener::bind(addr).with_context(|| format!("bind {addr}"))?;
    let ca = Arc::new(mitm::ensure_ca(name)?);
    let ctx = Arc::new(ProxyCtx {
        name: name.to_string(),
        log,
        network: Network::system(),
        patience: Patience { answer: Duration::from_secs(300), rest: Duration::from_secs(10) },
        server_cfg: mitm::server_config(ca)?,
        client_cfg: mitm::client_config()?,
    });
    Ok((listener, ctx))
}

fn accept_loop(listener: TcpListener, ctx: Arc<ProxyCtx>) {
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let ctx = ctx.clone();
        std::thread::spawn(move || {
            if let Err(e) = handle_conn(stream, &ctx) {
                if ctx.log {
                    eprintln!("egress: connection error: {e:#}");
                }
            }
        });
    }
}

struct ProxyCtx {
    name: String,
    log: bool,
    network: Network,
    patience: Patience,
    server_cfg: Arc<rustls::ServerConfig>,
    client_cfg: Arc<rustls::ClientConfig>,
}

/// How the proxy looks up a `host:port` and connects to an address. Tests
/// bring their own.
struct Network {
    resolve: Box<Resolve>,
    connect: Box<Connect>,
}

type Resolve = dyn Fn(&str) -> std::io::Result<Vec<SocketAddr>> + Send + Sync;
type Connect = dyn Fn(SocketAddr) -> std::io::Result<TcpStream> + Send + Sync;

impl Network {
    fn system() -> Self {
        Network {
            resolve: Box::new(|target| Ok(target.to_socket_addrs()?.collect())),
            connect: Box::new(TcpStream::connect),
        }
    }
}

/// How long nothing may move once one side of a plain HTTP request has ended.
/// `answer` also limits a server that takes nothing more of the request.
#[derive(Clone, Copy)]
struct Patience {
    /// The client has ended, and the server still owes the answer.
    answer: Duration,
    /// The answer is complete, and the client has not ended.
    rest: Duration,
}

/// Where an allowed request may go: the addresses of `host`, looked up once,
/// without this computer's, its VMs' and link-local ones. Nothing left means
/// that the host has only such addresses.
fn upstreams(ctx: &ProxyCtx, host: &str, port: u16) -> Result<Vec<SocketAddr>> {
    let target = format!("{host}:{port}");
    let found = (ctx.network.resolve)(&target).with_context(|| format!("resolve {target}"))?;
    let vms = vm_addresses();
    Ok(found.into_iter().filter(|addr| !is_local_target(addr.ip(), &vms)).collect())
}

/// The address and the gateway that each VM on this computer has recorded.
/// From the folders, so that a VM counts whatever state its `vm.json` is in.
fn vm_addresses() -> Vec<IpAddr> {
    let folders = std::fs::read_dir(crate::store::vm_root()).into_iter().flatten().flatten();
    folders
        .filter_map(|folder| folder.file_name().into_string().ok())
        .flat_map(|name| [guest_ip_v4(&name), recorded_gateway(&name)])
        .flatten()
        .map(IpAddr::V4)
        .collect()
}

/// Read an HTTP request head (up to and including the blank line).
/// Byte-at-a-time so we don't over-read into a CONNECT tunnel's body.
fn read_head(stream: &mut TcpStream) -> Result<String> {
    let mut buf = Vec::with_capacity(256);
    let mut byte = [0u8; 1];
    loop {
        let n = stream.read(&mut byte)?;
        if n == 0 {
            break;
        }
        buf.push(byte[0]);
        if buf.ends_with(b"\r\n\r\n") {
            break;
        }
        if buf.len() > 64 * 1024 {
            anyhow::bail!("request head too large");
        }
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ProxyRequestHead {
    method: String,
    target: String,
    proxy_authorization: Option<String>,
}

fn parse_proxy_request_head(head: &str) -> ProxyRequestHead {
    let request_line = head.lines().next().unwrap_or_default();
    let mut parts = request_line.split_whitespace();
    ProxyRequestHead {
        method: parts.next().unwrap_or_default().to_string(),
        target: parts.next().unwrap_or_default().to_string(),
        proxy_authorization: header_value(head, "proxy-authorization"),
    }
}

#[derive(Debug)]
enum ProxyPolicySelection {
    Legacy(EgressPolicy),
    Runtime(RuntimePolicy),
    /// Authentication failed. A Runtime policy is retained only when the
    /// presented username names one unique, credential-revoked app, allowing
    /// the deny event to remain attributable without granting any access.
    Unauthorized(Option<RuntimePolicy>),
}

fn parse_basic_proxy_authorization(value: &str) -> Option<(String, String)> {
    let (scheme, encoded) = value.trim().split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("basic") || encoded.is_empty() {
        return None;
    }
    let decoded = STANDARD.decode(encoded.trim()).ok()?;
    let colon = decoded.iter().position(|byte| *byte == b':')?;
    let username = std::str::from_utf8(&decoded[..colon]).ok()?.to_string();
    let credential = std::str::from_utf8(&decoded[colon + 1..]).ok()?.to_string();
    Some((username, credential))
}

/// Compare fixed-size base64url credentials without data-dependent byte
/// exits. Presented values are normalized to the expected width before
/// [`subtle::ConstantTimeEq::ct_eq`] runs; length validity is checked only
/// afterwards.
fn constant_time_credential_eq(stored: &str, presented: &str) -> bool {
    const ENCODED_LEN: usize = 43;
    let mut candidate = [0u8; ENCODED_LEN];
    let bytes = presented.as_bytes();
    let copied = bytes.len().min(ENCODED_LEN);
    candidate[..copied].copy_from_slice(&bytes[..copied]);
    let equal = bool::from(stored.as_bytes().ct_eq(&candidate));
    equal && bytes.len() == ENCODED_LEN
}

fn select_runtime_proxy_policy(
    vm: &str,
    authorization: Option<&str>,
    mode: WslMode,
    runtimes: &[RuntimePolicy],
) -> ProxyPolicySelection {
    let Some(authorization) = authorization else {
        return ProxyPolicySelection::Unauthorized(None);
    };
    // Strict mode issues no credentials and rejects any stale value presented
    // after a mode change. Runtime WSL never has a credential-less fallback.
    if mode == WslMode::Strict {
        return ProxyPolicySelection::Unauthorized(None);
    }
    let Some((username, presented)) = parse_basic_proxy_authorization(authorization) else {
        return ProxyPolicySelection::Unauthorized(None);
    };
    let mut selected = None;
    let mut revoked = None;
    for runtime in runtimes.iter().filter(|runtime| runtime.vm == vm) {
        if runtime.app == username && runtime.proxy_credential.is_none() {
            if revoked.is_some() {
                return ProxyPolicySelection::Unauthorized(None);
            }
            revoked = Some(runtime.clone());
        }
        let credential_matches = runtime
            .proxy_credential
            .as_ref()
            .is_some_and(|stored| constant_time_credential_eq(&stored.0, &presented));
        if credential_matches && runtime.app == username {
            if selected.is_some() {
                return ProxyPolicySelection::Unauthorized(None);
            }
            selected = Some(runtime.clone());
        }
    }
    selected.map_or(
        ProxyPolicySelection::Unauthorized(revoked),
        ProxyPolicySelection::Runtime,
    )
}

fn wsl_runtime_mode(name: &str, backend: &str) -> Option<WslMode> {
    if backend != "wsl" {
        return None;
    }
    crate::store::load_spec(name)
        .ok()
        .flatten()
        .filter(|spec| spec.runtime)
        .map(|spec| spec.wsl_mode)
}

fn handle_conn(mut client: TcpStream, ctx: &ProxyCtx) -> Result<()> {
    let log = ctx.log;
    // Guard against being an open proxy: only the guest (the VM's
    // subnet) and the local host may use it. This matters because the
    // proxy is meant to be bound where the guest can reach it
    // (0.0.0.0 / the gateway), which would otherwise expose an
    // allow-by-default forward proxy to the whole LAN.
    //
    // We also keep the peer around: brokered injection is re-attributed
    // against the EXACT lease at intercept time (see should_intercept),
    // not the coarse pre-lease /24 admission gate below — so a sibling on
    // the shared vz /24 can never have this VM's credential injected.
    let peer_ip = match client.peer_addr() {
        Ok(peer) => {
            if !peer_allowed(peer.ip(), &ctx.name) {
                if log {
                    eprintln!("egress: refusing non-guest peer {}", peer.ip());
                }
                return Ok(());
            }
            Some(peer.ip())
        }
        // No peer address (rare): admit (legacy behaviour) but never
        // broker-inject — an unattributable peer can't be the exact lease.
        Err(_) => None,
    };
    let head = read_head(&mut client)?;
    let request = parse_proxy_request_head(&head);
    let method = request.method;
    let target = request.target;
    let backend = crate::backend::platform_backend_name();
    // Read vm.json once for this connection: runtime identity and mode are a
    // single decision, so auth does not perform repeated state-dir reads.
    let runtime_wsl_mode = wsl_runtime_mode(&ctx.name, backend);
    let runtime_wsl = runtime_wsl_mode.is_some();
    let selection = if let Some(mode) = runtime_wsl_mode {
        let runtimes = all_runtime_policies();
        select_runtime_proxy_policy(
            &ctx.name,
            request.proxy_authorization.as_deref(),
            mode,
            &runtimes,
        )
    } else {
        // VZ's standalone front door retains its historical VM policy. Its
        // enforced per-principal path remains the netstack `PolicyContext`.
        ProxyPolicySelection::Legacy(load_policy(&ctx.name))
    };

    if let ProxyPolicySelection::Unauthorized(runtime) = &selection {
        if log {
            eprintln!("egress: proxy authentication failed -> deny");
        }
        let (host, port) = if method.eq_ignore_ascii_case("CONNECT") {
            split_host_port(&target)
        } else {
            http_destination(&head, &target).unwrap_or_default()
        };
        crate::traffic::record_proxy_auth_failure(
            &ctx.name,
            runtime.as_ref(),
            &host,
            port,
            &method,
        );
        return require_proxy_authentication(&mut client);
    }
    let operator_policy = load_policy(&ctx.name);

    if method.eq_ignore_ascii_case("CONNECT") {
        // target is `host:port`.
        let (host, port) = split_host_port(&target);
        let allowed = selection_allows(&selection, &operator_policy, &host, port);
        // Scope TLS interception to hosts that actually carry a credential
        // rule, and only when the connecting peer is THIS VM's exact leased
        // guest IP (re-attributed here — see should_intercept).
        let intercept = match &selection {
            ProxyPolicySelection::Runtime(runtime) => {
                should_inspect_runtime(&runtime.policy, allowed)
            }
            ProxyPolicySelection::Legacy(policy) => {
                !runtime_wsl
                    && peer_ip.is_some_and(|ip| {
                        should_intercept(&ctx.name, ip, allowed, policy.mitm, &host)
                    })
            }
            ProxyPolicySelection::Unauthorized(_) => false,
        };
        if log {
            let action = if !allowed {
                "deny"
            } else if intercept {
                "allow+mitm"
            } else {
                "allow"
            };
            let _ = write_connect_log(
                &mut std::io::stderr().lock(),
                selection_principal(&selection),
                &target,
                action,
            );
        }
        if !allowed {
            record_proxy_decision(
                &ctx.name,
                &selection,
                &host,
                port,
                "CONNECT",
                None,
                "deny",
                Some("policy"),
            );
            return refuse(&mut client, &target, &method);
        }
        let upstreams = upstreams(ctx, &host, port);
        if matches!(&upstreams, Ok(left) if left.is_empty()) {
            return refuse_local(&mut client, ctx, &selection, &host, port, "CONNECT");
        }
        let upstreams = upstreams?;
        if intercept {
            // The client expects the tunnel up before its TLS hello.
            // intercept() records the decrypted request line itself.
            client.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")?;
            // No pre-validated addr on the legacy front door: `intercept`
            // rejects any forbidden (private/internal/host-LAN) one of these
            // before dialing — a legit public CONNECT host resolves public,
            // so it still works.
            let target = mitm::MitmTarget {
                host: &host,
                port,
                upstream: None,
                resolved: &upstreams,
            };
            return match &selection {
                ProxyPolicySelection::Runtime(runtime) => mitm::intercept_observe(
                    &ctx.name,
                    runtime,
                    client,
                    target,
                    ctx.server_cfg.clone(),
                    ctx.client_cfg.clone(),
                    log,
                ),
                ProxyPolicySelection::Legacy(_) => mitm::intercept(
                    &ctx.name,
                    client,
                    target,
                    ctx.server_cfg.clone(),
                    ctx.client_cfg.clone(),
                    log,
                ),
                ProxyPolicySelection::Unauthorized(_) => unreachable!(),
            };
        }
        record_proxy_decision(
            &ctx.name,
            &selection,
            &host,
            port,
            "CONNECT",
            None,
            "allow",
            None,
        );
        let upstream = mitm::dial_first(&upstreams, &ctx.network.connect)?;
        client.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")?;
        splice(client, upstream)
    } else {
        // Plain HTTP: decide by the Host header (or the absolute-URI
        // authority in the request line).
        let (host, port) = http_destination(&head, &target).unwrap_or_default();
        let allowed = !host.is_empty() && selection_allows(&selection, &operator_policy, &host, port);
        if log {
            eprintln!(
                "egress [{}]: {method} {host}:{port} -> {}",
                selection_principal(&selection),
                if allowed { "allow" } else { "deny" }
            );
        }
        let upstreams = if allowed { upstreams(ctx, &host, port) } else { Ok(Vec::new()) };
        if allowed && matches!(&upstreams, Ok(left) if left.is_empty()) {
            return refuse_local(&mut client, ctx, &selection, &host, port, &method);
        }
        let req_path = target_path(&target);
        record_proxy_decision(
            &ctx.name,
            &selection,
            &host,
            port,
            &method,
            Some(&req_path),
            if allowed { "allow" } else { "deny" },
            (!allowed).then_some("policy"),
        );
        if !allowed {
            return refuse(&mut client, &host, &method);
        }
        let body = match mitm::request_body(&head) {
            Ok(body) => body,
            Err(error) => {
                mitm::write_bad_request(&mut client, &method, &error)?;
                return close_after_refusal(&client);
            }
        };
        let mut upstream = mitm::dial_first(&upstreams?, &ctx.network.connect)?;
        // Never forward the proxy bearer to the destination origin.
        let forwarded_head = remove_header(&head, "proxy-authorization");
        // With a body it is an ordinary request, which a server may always make of it.
        let upgrade = matches!(body, mitm::Body::None | mitm::Body::Length(0)) && asks_for_upgrade(&head);
        if upgrade {
            upstream.write_all(forwarded_head.as_bytes())?;
        } else {
            // One request for each connection: the next one may name another
            // host, so it has to come back here for its own decision.
            let forwarded_head = remove_header(&forwarded_head, "upgrade");
            upstream.write_all(mitm::force_connection_close(&forwarded_head).as_bytes())?;
        }
        exchange(client, upstream, body, upgrade, ctx.patience)
    }
}

fn write_connect_log(
    output: &mut impl Write,
    principal: &str,
    target: &str,
    action: &str,
) -> std::io::Result<()> {
    writeln!(output, "egress [{principal}]: CONNECT {target} -> {action}")
}

fn selection_principal(selection: &ProxyPolicySelection) -> &str {
    match selection {
        ProxyPolicySelection::Legacy(_) => "vm",
        ProxyPolicySelection::Runtime(runtime) => &runtime.principal,
        ProxyPolicySelection::Unauthorized(Some(runtime)) => &runtime.principal,
        ProxyPolicySelection::Unauthorized(None) => "unknown",
    }
}

fn selection_allows(
    selection: &ProxyPolicySelection,
    operator_policy: &EgressPolicy,
    host: &str,
    port: u16,
) -> bool {
    match selection {
        ProxyPolicySelection::Legacy(policy) => policy.allows(&format!("{host}:{port}")),
        ProxyPolicySelection::Runtime(runtime) => {
            runtime.allows_host_port(host, port)
                && !operator_policy.deny.iter().any(|deny| host_matches(host, deny))
        }
        ProxyPolicySelection::Unauthorized(_) => false,
    }
}

#[allow(clippy::too_many_arguments)]
fn record_proxy_decision(
    name: &str,
    selection: &ProxyPolicySelection,
    host: &str,
    port: u16,
    method: &str,
    path: Option<&str>,
    decision: &str,
    reason: Option<&str>,
) {
    match selection {
        ProxyPolicySelection::Runtime(runtime) => crate::traffic::record_runtime(
            runtime,
            host,
            port,
            method,
            path,
            decision,
            crate::traffic::TrafficDetails { reason, ..Default::default() },
        ),
        ProxyPolicySelection::Legacy(_) => {
            crate::traffic::record(name, host, port, method, path, decision)
        }
        ProxyPolicySelection::Unauthorized(_) => {}
    }
}

fn refuse(client: &mut TcpStream, host: &str, method: &str) -> Result<()> {
    forbidden(client, method, &format!("egress blocked by policy: {host}\n"))
}

/// The policy allows the host, but it is this computer, a VM or link-local.
fn refuse_local(
    client: &mut TcpStream,
    ctx: &ProxyCtx,
    selection: &ProxyPolicySelection,
    host: &str,
    port: u16,
    method: &str,
) -> Result<()> {
    if ctx.log {
        eprintln!("egress [{}]: {method} {host}:{port} -> deny (local address)", selection_principal(selection));
    }
    record_proxy_decision(&ctx.name, selection, host, port, method, None, "deny", Some("local-address"));
    forbidden(
        client,
        method,
        &format!("The proxy does not connect to {host}, because it is this computer, one of its VMs or a link-local address.\n"),
    )
}

fn forbidden(client: &mut TcpStream, method: &str, body: &str) -> Result<()> {
    let mut resp = format!(
        "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    // The answer to HEAD ends with its head.
    if !method.eq_ignore_ascii_case("HEAD") {
        resp.push_str(body);
    }
    client.write_all(resp.as_bytes())?;
    close_after_refusal(client)
}

/// Closing with a part of the request unread resets the connection, which can
/// cost the client the reason. So take what it is still sending, for a moment.
fn close_after_refusal(mut client: &TcpStream) -> Result<()> {
    client.shutdown(std::net::Shutdown::Write)?;
    let end = Instant::now() + Duration::from_secs(2);
    loop {
        let left = end.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ok(());
        }
        client.set_read_timeout(Some(left))?;
        if !matches!(client.read(&mut [0; 16 * 1024]), Ok(1..)) {
            return Ok(());
        }
    }
}

fn require_proxy_authentication(client: &mut TcpStream) -> Result<()> {
    client.write_all(proxy_authentication_response().as_bytes())?;
    close_after_refusal(client)
}

fn proxy_authentication_response() -> String {
    let body = "proxy authentication required\n";
    format!(
        "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"appliance-runtime\"\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

/// Does the request ask to change the protocol? The header alone does not.
fn asks_for_upgrade(head: &str) -> bool {
    header_value(head, "upgrade").is_some()
        && mitm::header_list(head, "connection").any(|option| option.eq_ignore_ascii_case("upgrade"))
}

/// Pass on the body of one request and its answer. Ends when both sides have,
/// or when one has and nothing moves any more. When the server agrees to the
/// `upgrade` that the request asked for, everything passes from then on.
fn exchange(
    client: TcpStream,
    upstream: TcpStream,
    body: mitm::Body,
    upgrade: bool,
    patience: Patience,
) -> Result<()> {
    use std::net::Shutdown;
    let request = Arc::new(Direction::new(&client, &upstream, Some(patience.answer))?);
    let answer = Arc::new(Direction::new(&upstream, &client, None)?);
    let (client_ended, client_end) = mpsc::channel::<()>();
    let (answer_ended, answer_end) = mpsc::channel::<()>();
    let (agree, agreed) = mpsc::channel::<()>();
    let client_side = std::thread::spawn({
        let (request, answer) = (request.clone(), answer.clone());
        move || {
            let _client_ended = client_ended;
            if mitm::copy_body(&mut &*request, &mut &*request, body).is_err() {
                // The server does not wait for the rest.
                let _ = request.to.shutdown(Shutdown::Write);
            }
            if upgrade {
                if let Some(early) = wait_for_upgrade(&agreed, &request.from) {
                    let _ = (&*request).write_all(&early);
                    return;
                }
            }
            // Nothing after the body is passed on; this only sees the client end.
            if std::io::copy(&mut &*request, &mut std::io::sink()).is_ok() {
                // It may have closed only its own direction and still be reading,
                // so the server hears the same and may finish.
                let _ = request.to.shutdown(Shutdown::Write);
                wait_while_moving(&answer_end, &answer.moved, patience.answer);
            }
            answer.stop.store(true, Ordering::Relaxed);
        }
    });
    let mut from_server = BufReader::new(&*answer);
    let head = pass_answer_head(&mut from_server, &mut &*answer, upgrade);
    if matches!(head, Ok(true)) {
        let passed = (&*answer).write_all(from_server.buffer());
        let _ = agree.send(());
        drop(answer_ended);
        let _ = client_side.join();
        passed?;
        client.set_nonblocking(false)?;
        upstream.set_nonblocking(false)?;
        return splice(client, upstream);
    }
    drop(agree);
    if head.is_ok() {
        let _ = std::io::copy(&mut from_server, &mut &*answer);
    } else {
        let _ = (&*answer).write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    }
    drop(answer_ended);
    let _ = client.shutdown(Shutdown::Write);
    // Closing under a client that is still sending could cost it the answer.
    wait_while_moving(&client_end, &request.moved, patience.rest);
    request.stop.store(true, Ordering::Relaxed);
    let _ = client_side.join();
    Ok(())
}

/// Wait for the server's answer to an upgrade. Returns what the client has sent
/// until then, or None when the server did not agree or the client is gone.
fn wait_for_upgrade(agreed: &mpsc::Receiver<()>, mut client: &TcpStream) -> Option<Vec<u8>> {
    let mut early = Vec::new();
    loop {
        match agreed.recv_timeout(Duration::from_millis(100)) {
            Ok(()) => return Some(early),
            Err(mpsc::RecvTimeoutError::Disconnected) => return None,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        let mut buf = [0; 16 * 1024];
        match client.read(&mut buf) {
            Ok(n @ 1..) if early.len() + n <= 64 * 1024 => early.extend_from_slice(&buf[..n]),
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted) => {}
            Ok(1..) => {
                // More than can be held for an answer that may not come.
                let _ = client.shutdown(std::net::Shutdown::Both);
                return None;
            }
            _ => return None,
        }
    }
}

/// Pass on the head of the answer, and say in it that the connection closes:
/// a client that kept it would lose its next request. Interim answers before
/// it pass as they are. True when the server agreed to change the protocol; an
/// error when there is no whole head of HTTP, which leaves the client without one.
fn pass_answer_head(server: &mut impl BufRead, client: &mut impl Write, upgrade: bool) -> std::io::Result<bool> {
    const LIMIT: usize = 256 * 1024;
    loop {
        let mut head = Vec::new();
        loop {
            let line = head.len();
            server.by_ref().take((LIMIT - line) as u64).read_until(b'\n', &mut head)?;
            if !head.starts_with(b"HTTP/") || !head[line..].ends_with(b"\n") {
                return Err(std::io::ErrorKind::InvalidData.into());
            }
            if matches!(&head[line..], b"\r\n" | b"\n") {
                break;
            }
        }
        let status = String::from_utf8_lossy(&head).split_whitespace().nth(1).and_then(|code| code.parse::<u16>().ok());
        match status {
            Some(101) if upgrade => {
                client.write_all(&head)?;
                return Ok(true);
            }
            Some(100 | 102..=199) => client.write_all(&head)?,
            _ => {
                client.write_all(&closing(&head))?;
                return Ok(false);
            }
        }
    }
}

/// The head of an answer, with `Connection: close` for what it said about the
/// connection. Its other bytes stay as they are.
fn closing(head: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(head.len() + 20);
    let mut dropping = false;
    for (n, line) in head.split_inclusive(|byte| *byte == b'\n').enumerate() {
        if matches!(line, b"\r\n" | b"\n") {
            break;
        }
        // A line that starts with a space belongs to the one before.
        if !line.starts_with(b" ") && !line.starts_with(b"\t") {
            let name = line.split(|byte| *byte == b':').next().unwrap_or_default().trim_ascii();
            dropping = n > 0
                && ["connection", "proxy-connection", "keep-alive"]
                    .iter()
                    .any(|about| name.eq_ignore_ascii_case(about.as_bytes()));
        }
        if !dropping {
            out.extend_from_slice(line);
        }
    }
    out.extend_from_slice(b"Connection: close\r\n\r\n");
    out
}

/// Wait until `end` closes, or until `moved` has not changed for `limit`.
fn wait_while_moving(end: &mpsc::Receiver<()>, moved: &AtomicU64, limit: Duration) {
    let mut before = moved.load(Ordering::Relaxed);
    while end.recv_timeout(limit) == Err(mpsc::RecvTimeoutError::Timeout) {
        let now = moved.load(Ordering::Relaxed);
        if now == before {
            return;
        }
        before = now;
    }
}

/// One direction of an exchange: reads `from` one side and writes `to` the
/// other. Counts what moves, and ends when told to. The sockets do not block,
/// because a shutdown from another thread does not wake a waiting call on
/// Windows, and a write that times out there leaves the connection undefined.
struct Direction {
    from: TcpStream,
    to: TcpStream,
    moved: AtomicU64,
    stop: AtomicBool,
    /// How long a write may wait for the other side to take something.
    stall: Option<Duration>,
}

impl Direction {
    fn new(from: &TcpStream, to: &TcpStream, stall: Option<Duration>) -> Result<Self> {
        let (from, to) = (from.try_clone()?, to.try_clone()?);
        from.set_nonblocking(true)?;
        to.set_nonblocking(true)?;
        Ok(Direction { from, to, moved: AtomicU64::new(0), stop: AtomicBool::new(false), stall })
    }

    /// Try until something moves. None when told to stop or stalled.
    fn attempt(
        &self,
        stream: &TcpStream,
        event: i16,
        stall: Option<Duration>,
        mut attempt: impl FnMut() -> std::io::Result<usize>,
    ) -> Option<std::io::Result<usize>> {
        let mut since = None;
        while !self.stop.load(Ordering::Relaxed) {
            match attempt() {
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                done => {
                    if let Ok(n) = done {
                        self.moved.fetch_add(n as u64, Ordering::Relaxed);
                    }
                    return Some(done);
                }
            }
            let since = since.get_or_insert_with(Instant::now);
            if stall.is_some_and(|limit| since.elapsed() >= limit) {
                return None;
            }
            wait_for(stream, event, Duration::from_secs(1).min(stall.unwrap_or(Duration::MAX)));
        }
        None
    }
}

impl Read for &Direction {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.attempt(&self.from, READABLE, None, || (&self.from).read(buf)).unwrap_or(Ok(0))
    }
}

impl Write for &Direction {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.attempt(&self.to, WRITABLE, self.stall, || (&self.to).write(buf))
            .unwrap_or_else(|| Err(std::io::ErrorKind::TimedOut.into()))
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[cfg(unix)]
const READABLE: i16 = libc::POLLIN;
#[cfg(unix)]
const WRITABLE: i16 = libc::POLLOUT;
#[cfg(windows)]
const READABLE: i16 = windows_sys::Win32::Networking::WinSock::POLLRDNORM;
#[cfg(windows)]
const WRITABLE: i16 = windows_sys::Win32::Networking::WinSock::POLLWRNORM;

/// Wait until `stream` is ready or has failed, at most for `limit`.
fn wait_for(stream: &TcpStream, event: i16, limit: Duration) {
    let limit = limit.as_millis().clamp(1, 60_000) as i32;
    #[cfg(unix)]
    let ready = {
        use std::os::fd::AsRawFd;
        let mut poll = libc::pollfd { fd: stream.as_raw_fd(), events: event, revents: 0 };
        unsafe { libc::poll(&mut poll, 1, limit) }
    };
    #[cfg(windows)]
    let ready = {
        use std::os::windows::io::AsRawSocket;
        use windows_sys::Win32::Networking::WinSock::{WSAPoll, WSAPOLLFD};
        let mut poll = WSAPOLLFD { fd: stream.as_raw_socket() as _, events: event, revents: 0 };
        unsafe { WSAPoll(&mut poll, 1, limit) }
    };
    if ready < 0 {
        // The next attempt says what is wrong; this only must not spin.
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Pump bytes both directions until either side closes.
fn splice(client: TcpStream, upstream: TcpStream) -> Result<()> {
    let mut c_read = client.try_clone()?;
    let mut u_write = upstream.try_clone()?;
    let up = std::thread::spawn(move || {
        let _ = std::io::copy(&mut c_read, &mut u_write);
        let _ = u_write.shutdown(std::net::Shutdown::Write);
    });
    let mut u_read = upstream;
    let mut c_write = client;
    let _ = std::io::copy(&mut u_read, &mut c_write);
    let _ = c_write.shutdown(std::net::Shutdown::Write);
    let _ = up.join();
    Ok(())
}

fn header_value(head: &str, name: &str) -> Option<String> {
    head.lines()
        .skip(1)
        .filter_map(|line| line.split_once(':'))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case(name))
        .map(|(_, v)| v.trim().to_string())
}

fn remove_header(head: &str, name: &str) -> String {
    head.split_inclusive('\n')
        .filter(|line| {
            line.trim_end_matches(['\r', '\n'])
                .split_once(':')
                .is_none_or(|(key, _)| !key.trim().eq_ignore_ascii_case(name))
        })
        .collect()
}

fn http_destination(head: &str, target: &str) -> Option<(String, u16)> {
    if let Some(rest) = target.strip_prefix("http://") {
        return Some(split_authority_port(rest.split('/').next().unwrap_or(rest), 80));
    }
    if let Some(rest) = target.strip_prefix("https://") {
        return Some(split_authority_port(rest.split('/').next().unwrap_or(rest), 443));
    }
    header_value(head, "host").map(|authority| split_authority_port(&authority, 80))
}

fn split_authority_port(authority: &str, default_port: u16) -> (String, u16) {
    match authority.rsplit_once(':') {
        // The last colon of `[::1]` is not the one before a port.
        Some((host, raw_port)) if !host.is_empty() && !raw_port.ends_with(']') => {
            (host.to_string(), raw_port.parse().unwrap_or(default_port))
        }
        _ => (authority.to_string(), default_port),
    }
}

/// Pull the authority out of an absolute request URI
/// (`http://host:port/path` → `host:port` → `host`).
#[cfg(test)]
fn authority_of(target: &str) -> Option<String> {
    let (host, _) = http_destination("", target)?;
    (!host.is_empty()).then(|| host.to_string())
}

/// The path of a proxy request target: origin-form (`/path`) is
/// returned as-is; absolute-form (`http://host/path`) is reduced to
/// its path. Defaults to `/`.
fn target_path(target: &str) -> String {
    if let Some(rest) = target
        .strip_prefix("http://")
        .or_else(|| target.strip_prefix("https://"))
    {
        match rest.find('/') {
            Some(i) => rest[i..].to_string(),
            None => "/".to_string(),
        }
    } else if target.starts_with('/') {
        target.to_string()
    } else {
        "/".to_string()
    }
}

/// May this peer use the proxy *at all*? Loopback (local testing) always;
/// the guest otherwise. This is the coarse open-proxy admission gate, NOT
/// the brokered-injection gate: once this VM's leased guest IP is known we
/// pin to the EXACT address, but until then (very early boot) we fall back
/// to the backend-recorded subnet (WSL /20, vz /24) — tight enough to keep the wider LAN out of a
/// gateway/0.0.0.0-bound open proxy, while still admitting the guest before
/// its lease file lands so early-boot egress isn't refused.
///
/// The /24 fallback is deliberately coarse, so it must NEVER be what
/// authorises credential injection: a sibling VM sharing the vz /24 could
/// pass it during the victim's boot window. Brokered injection is gated
/// separately on the EXACT lease, re-attributed at intercept time
/// ([`peer_is_lease`]/[`should_intercept`]), so passing this gate only ever
/// buys a blind tunnel under the default policy — never another VM's key.
fn peer_allowed(peer: std::net::IpAddr, name: &str) -> bool {
    if peer.is_loopback() {
        return true;
    }
    let std::net::IpAddr::V4(peer) = peer else {
        return false; // vz NAT is IPv4-only
    };
    match guest_ip_v4(name) {
        // Steady state: only this VM's own guest IP.
        Some(ip) => peer == ip,
        // Pre-lease window only: the backend's last recorded NAT range.
        None => {
            let (anchor, prefix_len) = guest_admission_prefix(name);
            crate::network_lease::same_prefix(anchor, peer, prefix_len)
        }
    }
}

/// Should this allowed CONNECT be TLS-intercepted (decrypted, so the
/// proxy can broker the credential)?
///
/// Three gates beyond `allowed && mitm`:
///   * the host must carry a credential rule — decrypting *every* allowed
///     HTTPS host forces one request per CONNECT (the interceptor sends
///     `Connection: close`), breaking keep-alive + streaming (Anthropic's
///     SSE, the npm registry). Confining MITM to brokered hosts keeps
///     every other allowed host a blind, streaming-preserving tunnel.
///   * `peer` must be THIS VM's EXACT leased guest IP (or loopback — the
///     trusted local operator). The injection re-attributes the peer HERE,
///     at intercept time, rather than trusting the coarse pre-lease /24
///     admission gate ([`peer_allowed`]). That closes a TOCTOU on the NAT
///     path: during a victim's ~120s boot window `discover_guest_ip` is
///     still blocking, so the victim's guest-IP lease file isn't written
///     and `peer_allowed` falls back to the /24 — a co-resident sibling
///     sharing the vz /24 could pass that gate, stall its CONNECT (it
///     controls `read_head`'s pace) until the victim's lease lands, then
///     have THIS VM's brokered Anthropic credential injected into the
///     sibling's own request (billing/usage theft; the key never escapes).
///     Pinning injection to `peer == lease` refuses the sibling even inside
///     that window: until the lease is known there is no exact IP to match
///     (the brokered host stays a blind tunnel), and once known only the
///     lease holder is injected. The netstack path has no such window — its
///     per-VM link is L2-isolated, so every flow is intrinsically this VM's
///     own guest (the guard passes that deterministic guest IP).
pub(crate) fn should_intercept(
    name: &str,
    peer: std::net::IpAddr,
    allowed: bool,
    mitm: bool,
    host: &str,
) -> bool {
    allowed && mitm && peer_is_lease(peer, name) && crate::creds::has_cred_rule(name, host)
}

/// Is `peer` THIS VM's exact leased guest IP (or trusted loopback)? Unlike
/// [`peer_allowed`]'s coarse pre-lease /24 fallback, this never admits a
/// sibling: until the lease is known there is no exact address to match, so
/// it fails closed; once known, only the leased guest IP matches. This is
/// what the brokered-credential injection gate keys off, so the coarse /24
/// admission window can't be abused to borrow another VM's credential.
fn peer_is_lease(peer: std::net::IpAddr, name: &str) -> bool {
    if peer.is_loopback() {
        return true; // the host/operator testing locally
    }
    matches!((peer, guest_ip_v4(name)), (std::net::IpAddr::V4(p), Some(g)) if p == g)
}

/// This VM's leased guest IPv4, when known (written by the engine at
/// boot). `None` until the lease is discovered.
fn guest_ip_v4(name: &str) -> Option<std::net::Ipv4Addr> {
    std::fs::read_to_string(VmPaths::for_name(name).guest_ip())
        .ok()
        .and_then(|raw| raw.trim().parse::<std::net::Ipv4Addr>().ok())
}

/// Backend-recorded admission range retained across boots. WSL records
/// its gateway and dynamic prefix (normally /20); vz needs no files and
/// falls back to its stable 192.168.64.0/24 NAT.
fn guest_admission_prefix(name: &str) -> (std::net::Ipv4Addr, u8) {
    let paths = VmPaths::for_name(name);
    let gateway = std::fs::read_to_string(paths.gateway_ip())
        .ok()
        .and_then(|raw| raw.trim().parse().ok());
    let prefix_len = std::fs::read_to_string(paths.guest_prefix_len())
        .ok()
        .and_then(|raw| parse_guest_prefix_len(&raw));
    match (gateway, prefix_len) {
        (Some(gateway), Some(prefix_len)) => (gateway, prefix_len),
        _ => (std::net::Ipv4Addr::new(192, 168, 64, 1), 24),
    }
}

fn parse_guest_prefix_len(raw: &str) -> Option<u8> {
    raw.trim()
        .parse::<u8>()
        .ok()
        .filter(|prefix| (8..=32).contains(prefix))
}

/// The proxy URL a guest workload should point `HTTPS_PROXY` at,
/// derived from the VM's subnet gateway and the egress port.
///
/// A backend-recorded `gateway-ip` (the guest's real default gateway)
/// wins: the WSL NAT hands out a /20 whose gateway is NOT the `.1` of
/// the guest's /24, so deriving it from the guest IP points at nothing
/// there. Without the file (vz), fall back to the `.1` of the guest's
/// /24 — where the host sits on the vz NAT — and to the vz default
/// subnet when the guest IP isn't known yet.
pub fn guest_proxy_url(name: &str, port: u16) -> String {
    format!("http://{}:{port}", guest_gateway(name))
}

/// The computer's address as this VM sees it.
fn guest_gateway(name: &str) -> Ipv4Addr {
    recorded_gateway(name).unwrap_or(Ipv4Addr::new(192, 168, 64, 1))
}

/// The same, or `None` before the VM's first start has recorded an address.
fn recorded_gateway(name: &str) -> Option<Ipv4Addr> {
    let paths = VmPaths::for_name(name);
    if let Some(gw) = std::fs::read_to_string(paths.gateway_ip())
        .ok()
        .and_then(|raw| raw.trim().parse::<std::net::Ipv4Addr>().ok())
    {
        return Some(gw);
    }
    guest_ip_v4(name).map(|ip| {
        let o = ip.octets();
        Ipv4Addr::new(o[0], o[1], o[2], 1)
    })
}

/// Mint a fresh app credential and return the standards-compatible proxy URL
/// injected into that principal's task environment. Both CONNECT and
/// absolute-form HTTP clients translate URL userinfo into
/// `Proxy-Authorization: Basic`; the proxy removes that header before origin
/// forwarding and never prints this URL.
pub fn authenticated_guest_proxy_url(name: &str, principal: &str, port: u16) -> Result<String> {
    let credential = issue_runtime_proxy_credential(name, principal)?;
    let proxy = guest_proxy_url(name, port);
    let authority = proxy
        .strip_prefix("http://")
        .context("guest proxy URL must use http scheme")?;
    Ok(format!("http://{principal}:{credential}@{authority}"))
}

/// Split a CONNECT `host:port` target, defaulting to 443.
fn split_host_port(target: &str) -> (String, u16) {
    match target.rsplit_once(':') {
        Some((h, p)) => (h.to_string(), p.parse().unwrap_or(443)),
        None => (target.to_string(), 443),
    }
}

/// Default proxy port — clear of the k3d (5050) and microVM (5052)
/// registry ports and the ingress/api forwards. The default VM keeps
/// this; additional VMs get an allocated port (see VmSpec::allocate_ports).
pub const DEFAULT_EGRESS_PORT: u16 = 5053;

/// The egress port this VM actually binds, read from its persisted
/// spec so concurrent VMs don't collide. Falls back to the default
/// when the spec is missing (e.g. a not-yet-created VM).
pub fn vm_egress_port(name: &str) -> u16 {
    crate::store::load_spec(name)
        .ok()
        .flatten()
        .map(|spec| spec.egress_port)
        .unwrap_or(DEFAULT_EGRESS_PORT)
}

/// Kubernetes namespace the api-server + workloads live in (mirrors
/// DEFAULT_LOCAL_NAMESPACE in @appliance.sh/infra).
const CLUSTER_NAMESPACE: &str = "appliance";

/// NO_PROXY value for confined workloads: bypass the proxy for
/// cluster-internal destinations (kube API, services, the k3s pod/
/// service CIDRs) so only real outbound traffic is policed.
fn default_no_proxy() -> &'static str {
    "localhost,127.0.0.1,::1,.svc,.svc.cluster.local,.cluster.local,10.42.0.0/16,10.43.0.0/16,kubernetes.default"
}

pub fn runtime_no_proxy() -> &'static str {
    // Runtime principals share loopback only with their compound siblings;
    // every external host must remain on the cooperative proxy path.
    "localhost,127.0.0.1,::1"
}

fn which_kubectl() -> Option<PathBuf> {
    // HOME on Unix; USERPROFILE for PowerShell/desktop launches on
    // Windows, which don't set HOME (same fallback as store::vm_root).
    if let Some(home) = crate::store::user_home() {
        let managed = home.join(".appliance").join("bin").join("kubectl");
        if managed.is_file() {
            return Some(managed);
        }
    }
    // Fall back to PATH resolution by name.
    Some(PathBuf::from("kubectl"))
}

/// Render the `appliance-egress` ConfigMap the in-VM api-server reads
/// to inject proxy + CA into workloads. `ca` (PEM) is embedded only
/// when interception is on.
fn render_configmap(proxy_url: &str, no_proxy: &str, mitm: bool, ca: Option<&str>) -> String {
    let mut out = format!(
        "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: appliance-egress\n  namespace: {CLUSTER_NAMESPACE}\n  labels:\n    app.kubernetes.io/managed-by: appliance.sh\ndata:\n  proxyUrl: {proxy_url:?}\n  noProxy: {no_proxy:?}\n  mitm: {:?}\n",
        if mitm { "true" } else { "false" }
    );
    if let Some(pem) = ca {
        out.push_str("  ca.crt: |\n");
        for line in pem.lines() {
            out.push_str("    ");
            out.push_str(line);
            out.push('\n');
        }
    }
    out
}

/// Publish the current egress policy into the cluster as the
/// `appliance-egress` ConfigMap. Best-effort: needs the VM up
/// (kubeconfig present) and kubectl available; silently no-ops
/// otherwise so policy edits never fail on a down cluster.
pub fn publish_configmap(name: &str) -> Result<()> {
    let kubeconfig = VmPaths::for_name(name).kubeconfig();
    if !kubeconfig.exists() {
        return Ok(());
    }
    let Some(kubectl) = which_kubectl() else {
        return Ok(());
    };
    let kc = kubeconfig.to_string_lossy();
    let policy = load_policy(name);

    // Inert policy → no confinement: remove any prior ConfigMap so the
    // api-server stops routing workloads through the proxy.
    if !policy.is_active() {
        let _ = Command::new(&kubectl)
            .args([
                "--kubeconfig",
                &kc,
                "-n",
                CLUSTER_NAMESPACE,
                "delete",
                "configmap",
                "appliance-egress",
                "--ignore-not-found",
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        return Ok(());
    }

    let proxy_url = guest_proxy_url(name, vm_egress_port(name));
    let ca = if policy.mitm {
        std::fs::read_to_string(mitm::ca_cert_path(name)).ok()
    } else {
        None
    };
    let manifest = render_configmap(&proxy_url, default_no_proxy(), policy.mitm, ca.as_deref());

    let mut child = match Command::new(&kubectl)
        .args(["--kubeconfig", &kc, "apply", "-f", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => return Ok(()), // kubectl missing → skip
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(manifest.as_bytes());
    }
    let _ = child.wait();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy(default: Action, allow: &[&str], deny: &[&str]) -> EgressPolicy {
        EgressPolicy {
            default,
            allow: allow.iter().map(|s| s.to_string()).collect(),
            deny: deny.iter().map(|s| s.to_string()).collect(),
            mitm: false,
        }
    }

    #[test]
    fn default_allow_passes_everything() {
        let p = policy(Action::Allow, &[], &[]);
        assert!(p.allows("example.com:443"));
        assert!(p.allows("anything.test:80"));
    }

    #[test]
    fn default_deny_blocks_unless_allowlisted() {
        let p = policy(Action::Deny, &["github.com"], &[]);
        assert!(p.allows("github.com:443"));
        assert!(p.allows("api.github.com:443"));
        assert!(!p.allows("evil.test:443"));
    }

    #[test]
    fn deny_wins_over_allow() {
        let p = policy(Action::Allow, &["github.com"], &["gist.github.com"]);
        assert!(p.allows("github.com:443"));
        assert!(!p.allows("gist.github.com:443"));
    }

    #[test]
    fn suffix_does_not_match_substring() {
        let p = policy(Action::Deny, &["github.com"], &[]);
        // notgithub.com must NOT be treated as a subdomain of github.com
        assert!(!p.allows("notgithub.com:443"));
    }

    #[test]
    fn host_without_port_is_handled() {
        let p = policy(Action::Deny, &["example.com"], &[]);
        assert!(p.allows("example.com"));
    }

    #[test]
    fn peer_guard_allows_loopback_and_guest_subnet() {
        // No guest-ip file for this fake name → default vz subnet.
        let name = "egress-peer-test-unused";
        assert!(peer_allowed("127.0.0.1".parse().unwrap(), name));
        assert!(peer_allowed("::1".parse().unwrap(), name));
        assert!(peer_allowed("192.168.64.7".parse().unwrap(), name));
    }

    #[test]
    fn peer_guard_refuses_lan_and_ipv6() {
        let name = "egress-peer-test-unused";
        // A typical home-LAN address must not be able to use the proxy.
        assert!(!peer_allowed("192.168.1.50".parse().unwrap(), name));
        assert!(!peer_allowed("10.0.0.5".parse().unwrap(), name));
        // Non-loopback IPv6 isn't on the vz NAT.
        assert!(!peer_allowed("fd00::1".parse().unwrap(), name));
    }

    #[test]
    fn peer_guard_uses_recorded_wsl_prefix_before_exact_lease() {
        let name = "egress-peer-test-wsl-prefix";
        let paths = VmPaths::for_name(name);
        let _ = std::fs::remove_dir_all(&paths.dir);
        std::fs::create_dir_all(&paths.dir).unwrap();
        std::fs::write(paths.gateway_ip(), "172.25.64.1\n").unwrap();
        std::fs::write(paths.guest_prefix_len(), "20\n").unwrap();

        assert!(peer_allowed("172.25.66.42".parse().unwrap(), name));
        assert!(peer_allowed("172.25.79.254".parse().unwrap(), name));
        assert!(!peer_allowed("172.25.80.1".parse().unwrap(), name));

        let _ = std::fs::remove_dir_all(&paths.dir);
    }

    #[test]
    fn peer_guard_rejects_corrupt_overbroad_prefixes() {
        for prefix in ["0", "2", "7", "33"] {
            assert_eq!(parse_guest_prefix_len(prefix), None);
        }
        assert_eq!(parse_guest_prefix_len("8\n"), Some(8));
        assert_eq!(parse_guest_prefix_len("32"), Some(32));
    }

    #[test]
    fn peer_guard_pins_exact_guest_ip_when_known() {
        // With the lease known, only this VM's exact guest IP is allowed:
        // a sibling VM sharing the /24 (which the old subnet gate let
        // through) must be refused so it can't borrow the brokered key.
        let name = "egress-peer-test-exact";
        let dir = VmPaths::for_name(name).dir;
        let _ = std::fs::create_dir_all(&dir);
        std::fs::write(VmPaths::for_name(name).guest_ip(), "192.168.64.7\n").unwrap();
        assert!(peer_allowed("192.168.64.7".parse().unwrap(), name)); // this VM
        assert!(peer_allowed("127.0.0.1".parse().unwrap(), name)); // loopback always
        assert!(!peer_allowed("192.168.64.8".parse().unwrap(), name)); // sibling VM
        assert!(!peer_allowed("192.168.64.1".parse().unwrap(), name)); // the gateway/host
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn proxy_url_prefers_the_recorded_gateway() {
        // WSL's NAT is a /20 — the real gateway (recorded by the backend
        // at boot) must win over the vz-style ".1 of the guest's /24"
        // derivation, which points at nothing there.
        let name = "egress-gateway-test";
        let dir = VmPaths::for_name(name).dir;
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::create_dir_all(&dir);
        std::fs::write(VmPaths::for_name(name).guest_ip(), "172.25.66.42\n").unwrap();
        // No recorded gateway → the /24 fallback.
        assert_eq!(guest_proxy_url(name, 5053), "http://172.25.66.1:5053");
        // Recorded gateway → used verbatim.
        std::fs::write(VmPaths::for_name(name).gateway_ip(), "172.25.64.1\n").unwrap();
        assert_eq!(guest_proxy_url(name, 5053), "http://172.25.64.1:5053");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn brokered_injection_requires_exact_lease_peer() {
        // The pre-lease TOCTOU fix (A2a): brokered injection is gated on the
        // peer being THIS VM's exact leased guest IP, re-attributed at
        // intercept time — never the coarse pre-lease /24 admission gate. So
        // a co-resident sibling sharing the vz /24 (which `peer_allowed`'s
        // pre-lease fallback would admit) is refused injection even if it
        // stalls its CONNECT until the victim's lease lands mid-window.
        let name = "egress-intercept-exact-lease";
        let _cleanup = crate::creds::CredentialTestDir::new(name);
        let dir = VmPaths::for_name(name).dir;
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::create_dir_all(&dir);
        crate::creds::upsert_rule(
            name,
            crate::creds::CredentialRule {
                host: "api.anthropic.com".into(),
                capture: false,
                inject: true,
                header: "x-api-key".into(),
                helper: Some(crate::creds::resolving_test_helper()),
            },
        )
        .unwrap();

        let this_vm: std::net::IpAddr = "192.168.64.7".parse().unwrap();
        let sibling: std::net::IpAddr = "192.168.64.8".parse().unwrap();
        let loopback: std::net::IpAddr = "127.0.0.1".parse().unwrap();

        // Pre-lease (no guest-ip file): there is no exact IP to match, so
        // even the eventual lease holder gets a blind tunnel, not injection.
        assert!(!should_intercept(
            name,
            this_vm,
            true,
            true,
            "api.anthropic.com"
        ));
        // And the sibling that passed the coarse /24 admission gate is refused.
        assert!(!should_intercept(
            name,
            sibling,
            true,
            true,
            "api.anthropic.com"
        ));

        // The victim's lease lands mid-window: injection resumes — but ONLY
        // for this VM's exact IP. The sibling that stalled its CONNECT across
        // the lease write is STILL refused; re-attributing at intercept time
        // is what closes the TOCTOU.
        std::fs::write(VmPaths::for_name(name).guest_ip(), "192.168.64.7\n").unwrap();
        assert!(should_intercept(
            name,
            this_vm,
            true,
            true,
            "api.anthropic.com"
        ));
        assert!(!should_intercept(
            name,
            sibling,
            true,
            true,
            "api.anthropic.com"
        ));
        // Loopback (the trusted local operator) is always injectable.
        assert!(should_intercept(
            name,
            loopback,
            true,
            true,
            "api.anthropic.com"
        ));

        // The other gates still hold: brokered host only, allowed + mitm.
        assert!(!should_intercept(name, this_vm, true, true, "example.com"));
        assert!(!should_intercept(
            name,
            this_vm,
            false,
            true,
            "api.anthropic.com"
        ));
        assert!(!should_intercept(
            name,
            this_vm,
            true,
            false,
            "api.anthropic.com"
        ));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn authority_of_extracts_host() {
        assert_eq!(
            authority_of("http://example.com/path").as_deref(),
            Some("example.com")
        );
        assert_eq!(
            authority_of("http://example.com:8080/p").as_deref(),
            Some("example.com")
        );
        assert_eq!(
            authority_of("https://api.test").as_deref(),
            Some("api.test")
        );
        assert_eq!(authority_of("/just/a/path"), None);
    }

    #[test]
    fn configmap_embeds_policy_and_quotes_values() {
        let cm = render_configmap(
            "http://192.168.64.1:5053",
            "localhost,.svc",
            true,
            Some("PEMDATA"),
        );
        assert!(cm.contains("kind: ConfigMap"));
        assert!(cm.contains("name: appliance-egress"));
        assert!(cm.contains("namespace: appliance"));
        assert!(cm.contains("proxyUrl: \"http://192.168.64.1:5053\""));
        assert!(cm.contains("noProxy: \"localhost,.svc\""));
        assert!(cm.contains("mitm: \"true\""));
        // CA embedded as an indented block scalar.
        assert!(cm.contains("ca.crt: |\n    PEMDATA"));
    }

    #[test]
    fn configmap_omits_ca_when_mitm_off() {
        let cm = render_configmap("http://x:5053", "localhost", false, None);
        assert!(cm.contains("mitm: \"false\""));
        assert!(!cm.contains("ca.crt"));
    }

    #[test]
    fn split_host_port_defaults_to_443() {
        assert_eq!(
            split_host_port("example.com:8443"),
            ("example.com".to_string(), 8443)
        );
        assert_eq!(
            split_host_port("example.com"),
            ("example.com".to_string(), 443)
        );
        // Garbage port falls back to 443 rather than panicking.
        assert_eq!(
            split_host_port("example.com:notaport"),
            ("example.com".to_string(), 443)
        );
    }

    #[test]
    fn netstack_policy_forces_deny_and_bakes_allowlist() {
        // The persisted file keeps the serde-default Allow + an operator
        // rule; the effective Netstack policy forces Deny and merges the
        // baked allowlist over the operator's allow (deny still wins).
        let name = "egress-netstack-policy-test";
        let dir = VmPaths::for_name(name).dir;
        let _ = std::fs::create_dir_all(&dir);
        save_policy(
            name,
            &EgressPolicy {
                default: Action::Allow,
                allow: vec!["internal.corp".into()],
                deny: vec!["gist.github.com".into()],
                mitm: false,
            },
        )
        .unwrap();

        let eff = netstack_policy(name);
        // Default flipped to Deny regardless of the persisted Allow.
        assert_eq!(eff.default, Action::Deny);
        // Baked hosts are reachable; the operator's own allow survives.
        assert!(eff.allows("api.anthropic.com:443"));
        assert!(eff.allows("github.com:443"));
        assert!(eff.allows("internal.corp:443"));
        // Multi-agent bakes: Codex's api.openai.com and Copilot's model leg
        // (suffix-matched: api.githubcopilot.com) are reachable. Copilot's
        // PAT-broker leg api.github.com is covered by the github.com suffix.
        assert!(eff.allows("api.openai.com:443"));
        assert!(eff.allows("api.githubcopilot.com:443"));
        assert!(eff.allows("api.github.com:443"));
        // Deny still wins, and everything off-list is refused.
        assert!(!eff.allows("gist.github.com:443"));
        assert!(!eff.allows("evil.test:443"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn render_effective_distinguishes_baked_operator_and_deny_for_netstack() {
        let persisted = EgressPolicy {
            default: Action::Allow, // persisted serde-default — overridden on display
            allow: vec!["internal.corp".into(), "github.com".into()],
            deny: vec!["gist.github.com".into()],
            mitm: false,
        };
        let out = render_effective_policy_for_backend(
            "agent",
            &persisted,
            true,
            "vz",
            WslMode::Strict,
        );

        // The EFFECTIVE boundary is shown as Deny, not the persisted Allow.
        assert!(out.contains("boundary: enforced (netstack)"));
        assert!(out.contains("default: DENY"));
        assert!(!out.contains("default: ALLOW"));

        // Baked-allow is its own section and lists the baked hosts.
        assert!(out.contains("baked allowlist (always-on for Netstack VMs):"));
        assert!(out.contains("✓ api.anthropic.com"));
        assert!(out.contains("✓ github.com")); // baked, shown under baked

        // Operator-allow is distinct from baked: `internal.corp` is the
        // operator's own rule; `github.com` is filtered out as baked.
        assert!(out.contains("operator allow rules:"));
        assert!(out.contains("✓ internal.corp"));

        // Operator-deny wins and is called out.
        assert!(out.contains("operator deny rules (deny wins over any allow):"));
        assert!(out.contains("✗ gist.github.com"));
    }

    #[test]
    fn render_effective_keeps_nat_persisted_default() {
        // A NAT VM shows its persisted (cooperative) policy as-is — default
        // Allow, no baked allowlist, behaviour unchanged.
        let persisted = EgressPolicy {
            default: Action::Allow,
            allow: vec!["example.com".into()],
            deny: vec![],
            mitm: true,
        };
        let out = render_effective_policy_for_backend(
            "dev",
            &persisted,
            false,
            "vz",
            WslMode::Strict,
        );
        assert!(out.contains("boundary: cooperative (in-guest proxy)"));
        assert!(out.contains("default: ALLOW"));
        assert!(!out.contains("baked allowlist"));
        assert!(out.contains("✓ example.com"));
        assert!(out.contains("TLS interception (mitm): on"));
    }

    #[test]
    fn policy_output_labels_both_boundary_kinds() {
        let policy = EgressPolicy::default();
        let enforced = EgressPolicyOutput::for_backend(policy.clone(), true, "vz", WslMode::Strict);
        let cooperative =
            EgressPolicyOutput::for_backend(policy, false, "wsl", WslMode::Cooperative);

        assert_eq!(enforced.boundary, EgressBoundary::Enforced);
        assert_eq!(enforced.boundary.label(), "enforced (netstack)");
        assert_eq!(cooperative.boundary, EgressBoundary::Cooperative);
        assert_eq!(cooperative.boundary.label(), "cooperative (in-guest proxy)");
        let enforced_json = serde_json::to_value(enforced).unwrap();
        let cooperative_json = serde_json::to_value(cooperative).unwrap();
        assert_eq!(enforced_json["boundary"], "enforced");
        assert_eq!(enforced_json["enforcement"]["backend"], "vz");
        assert_eq!(enforced_json["enforcement"]["bypassable"], false);
        assert_eq!(cooperative_json["boundary"], "cooperative");
        assert_eq!(cooperative_json["enforcement"]["backend"], "wsl");
        assert_eq!(cooperative_json["enforcement"]["bypassable"], true);
        assert_eq!(cooperative_json["enforcement"]["scope"], serde_json::json!(["http", "https"]));
        assert_eq!(cooperative_json["wslMode"], "cooperative");
    }

    #[test]
    fn wsl_rendering_uses_truthful_mode_headers_and_never_host_enforced() {
        let policy = EgressPolicy { default: Action::Deny, allow: vec![], deny: vec![], mitm: false };
        let strict = render_effective_policy_for_backend_inner(
            "runtime",
            &policy,
            true,
            "wsl",
            WslMode::Strict,
            true,
        );
        assert!(strict.starts_with("WSL NAT - strict: apps with egress grants are refused\n"));
        assert!(strict.contains("EFFECTIVE egress policy for 'runtime'  (boundary: strict)"));
        assert!(!strict.contains("host-enforced"));
        let cooperative =
            render_effective_policy_for_backend_inner(
                "runtime",
                &policy,
                true,
                "wsl",
                WslMode::Cooperative,
                true,
            );
        assert!(cooperative.starts_with(
            "WSL NAT - cooperative proxy, bypassable; direct TCP/UDP is not blocked\n"
        ));
        assert!(cooperative.contains(
            "EFFECTIVE egress policy for 'runtime'  (boundary: cooperative (in-guest proxy))"
        ));
        assert!(!cooperative.contains("host-enforced"));

        let non_runtime = render_effective_policy_for_backend_inner(
            "dev",
            &policy,
            false,
            "wsl",
            WslMode::Cooperative,
            false,
        );
        assert!(!non_runtime.contains("authenticated per-app Runtime policies:"));
        assert!(!non_runtime.contains("no credential: denied with 407"));
    }

    #[test]
    fn render_effective_marks_baked_host_overridden_by_deny() {
        // The recommended hardening (doc §8.1 #6): deny `github.com` on a
        // Netstack VM. The baked entry must render as overridden, not as a
        // live allow, so the operator sees the boundary really blocks it.
        let persisted = EgressPolicy {
            default: Action::Allow,
            allow: vec![],
            deny: vec!["github.com".into()],
            mitm: false,
        };
        let out = render_effective_policy_for_backend(
            "agent",
            &persisted,
            true,
            "vz",
            WslMode::Strict,
        );
        assert!(out.contains("✗ github.com  (overridden by an operator deny rule)"));
    }

    fn runtime_json(allow: &[&str], mitm: bool) -> String {
        let allow_ports = allow
            .iter()
            .map(|host| ((*host).to_string(), vec![443u16]))
            .collect::<BTreeMap<_, _>>();
        serde_json::json!({
            "version": 1,
            "app": "journal",
            "vm": "appliance-runtime",
            "principal": "journal",
            "source": "192.168.127.10",
            "policy": { "default": "allow", "allow": allow, "deny": [], "mitm": mitm },
            "allowPorts": allow_ports
        })
        .to_string()
    }

    #[test]
    fn only_a_port_is_left_out_of_a_host() {
        let policy = EgressPolicy {
            default: Action::Deny,
            allow: vec!["example.com".into()],
            deny: Vec::new(),
            mitm: false,
        };
        for host in ["example.com", "example.com:443", "api.example.com:80", "Example.com."] {
            assert!(policy.allows(host), "{host}");
        }
        for host in ["example.com:x", "example.com.other.test", "other.test:443"] {
            assert!(!policy.allows(host), "{host}");
        }
    }

    fn runtime_policy(app: &str, source: Ipv4Addr, port: u16) -> RuntimePolicy {
        RuntimePolicy {
            version: 1,
            app: app.to_string(),
            service: None,
            vm: "appliance-runtime".to_string(),
            principal: app.to_string(),
            source,
            policy: EgressPolicy {
                default: Action::Deny,
                allow: vec!["example.com".to_string()],
                deny: Vec::new(),
                mitm: true,
            },
            allow_ports: BTreeMap::from([("example.com".to_string(), vec![port])]),
            proxy_credential: None,
        }
    }

    fn proxy_credential(byte: u8) -> String {
        URL_SAFE_NO_PAD.encode([byte; 32])
    }

    fn basic_proxy_auth(app: &str, credential: &str) -> String {
        format!("Basic {}", STANDARD.encode(format!("{app}:{credential}")))
    }

    fn credentialed(mut runtime: RuntimePolicy, byte: u8) -> (RuntimePolicy, String) {
        let credential = proxy_credential(byte);
        runtime.proxy_credential = Some(ProxyCredential(credential.clone()));
        (runtime, credential)
    }

    #[test]
    fn proxy_auth_parses_connect_and_absolute_form_http() {
        let credential = proxy_credential(7);
        let authorization = basic_proxy_auth("journal", &credential);
        for (request, method, target) in [
            (
                format!(
                    "CONNECT api.example.com:443 HTTP/1.1\r\nProxy-Authorization: {authorization}\r\n\r\n"
                ),
                "CONNECT",
                "api.example.com:443",
            ),
            (
                format!(
                    "GET http://api.example.com/v1 HTTP/1.1\r\nHost: api.example.com\r\nproxy-authorization: {authorization}\r\n\r\n"
                ),
                "GET",
                "http://api.example.com/v1",
            ),
        ] {
            let parsed = parse_proxy_request_head(&request);
            assert_eq!(parsed.method, method);
            assert_eq!(parsed.target, target);
            assert_eq!(
                parsed
                    .proxy_authorization
                    .as_deref()
                    .and_then(parse_basic_proxy_authorization),
                Some(("journal".to_string(), credential.clone()))
            );
        }
    }

    #[test]
    fn authenticated_runtime_selection_never_unions_apps_or_ports() {
        let (mut journal, journal_credential) = credentialed(
            runtime_policy("journal", Ipv4Addr::new(192, 168, 127, 10), 443),
            1,
        );
        journal.policy.allow = vec!["shared.example.com".into(), "journal.example.com".into()];
        journal.allow_ports = BTreeMap::from([
            ("shared.example.com".into(), vec![443]),
            ("journal.example.com".into(), vec![443]),
        ]);
        let (mut notes, notes_credential) = credentialed(
            runtime_policy("notes", Ipv4Addr::new(192, 168, 127, 11), 8443),
            2,
        );
        notes.policy.allow = vec!["shared.example.com".into(), "notes.example.com".into()];
        notes.allow_ports = BTreeMap::from([
            ("shared.example.com".into(), vec![8443]),
            ("notes.example.com".into(), vec![8443]),
        ]);
        let operator = EgressPolicy::default();
        let runtimes = [journal, notes];

        let journal_selection = select_runtime_proxy_policy(
            "appliance-runtime",
            Some(&basic_proxy_auth("journal", &journal_credential)),
            WslMode::Cooperative,
            &runtimes,
        );
        assert!(matches!(
            &journal_selection,
            ProxyPolicySelection::Runtime(runtime) if runtime.app == "journal"
        ));
        assert!(selection_allows(
            &journal_selection,
            &operator,
            "shared.example.com",
            443
        ));
        assert!(!selection_allows(
            &journal_selection,
            &operator,
            "shared.example.com",
            8443
        ));
        assert!(!selection_allows(
            &journal_selection,
            &operator,
            "notes.example.com",
            8443
        ));

        let notes_selection = select_runtime_proxy_policy(
            "appliance-runtime",
            Some(&basic_proxy_auth("notes", &notes_credential)),
            WslMode::Cooperative,
            &runtimes,
        );
        assert!(selection_allows(
            &notes_selection,
            &operator,
            "notes.example.com",
            8443
        ));
        assert!(!selection_allows(
            &notes_selection,
            &operator,
            "journal.example.com",
            443
        ));
    }

    #[test]
    fn unknown_revoked_and_strict_credentials_fail_closed_without_union_fallback() {
        let (runtime, credential) = credentialed(
            runtime_policy("journal", Ipv4Addr::new(192, 168, 127, 10), 443),
            3,
        );
        let unknown = select_runtime_proxy_policy(
            "appliance-runtime",
            Some(&basic_proxy_auth("journal", &proxy_credential(9))),
            WslMode::Cooperative,
            std::slice::from_ref(&runtime),
        );
        assert!(matches!(unknown, ProxyPolicySelection::Unauthorized(None)));
        assert!(proxy_authentication_response().starts_with(
            "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic"
        ));

        let mut revoked = runtime.clone();
        revoked.proxy_credential = None;
        let revoked = select_runtime_proxy_policy(
            "appliance-runtime",
            Some(&basic_proxy_auth("journal", &credential)),
            WslMode::Cooperative,
            &[revoked],
        );
        assert!(matches!(
            revoked,
            ProxyPolicySelection::Unauthorized(Some(runtime)) if runtime.app == "journal"
        ));

        let strict = select_runtime_proxy_policy(
            "appliance-runtime",
            Some(&basic_proxy_auth("journal", &credential)),
            WslMode::Strict,
            std::slice::from_ref(&runtime),
        );
        assert!(matches!(strict, ProxyPolicySelection::Unauthorized(None)));
        assert!(matches!(
            select_runtime_proxy_policy(
                "appliance-runtime",
                None,
                WslMode::Cooperative,
                &[]
            ),
            ProxyPolicySelection::Unauthorized(None)
        ));

        for malformed in [
            "Bearer x".to_string(),
            "Basic !!!".to_string(),
            "Basic".to_string(),
            "Basic ".to_string(),
            format!("Basic {}", STANDARD.encode("journal:")),
            format!("Basic {}", STANDARD.encode([0xff, b':', b'x'])),
            format!("Basic {}", STANDARD.encode("no-colon")),
        ] {
            assert!(matches!(
                select_runtime_proxy_policy(
                    "appliance-runtime",
                    Some(&malformed),
                    WslMode::Cooperative,
                    std::slice::from_ref(&runtime),
                ),
                ProxyPolicySelection::Unauthorized(_)
            ));
        }
    }

    #[test]
    fn proxy_credentials_compare_constant_time_and_never_enter_logs() {
        let (runtime, credential) = credentialed(
            runtime_policy("journal", Ipv4Addr::new(192, 168, 127, 10), 443),
            4,
        );
        assert!(constant_time_credential_eq(&credential, &credential));
        assert!(!constant_time_credential_eq(&credential, &proxy_credential(5)));
        assert!(!constant_time_credential_eq(&credential, "short"));
        assert!(!constant_time_credential_eq(&credential, ""));
        assert!(!constant_time_credential_eq(
            &credential,
            &format!("{credential}x")
        ));
        let selection = ProxyPolicySelection::Runtime(runtime.clone());
        let mut captured_stderr = Vec::new();
        write_connect_log(
            &mut captured_stderr,
            selection_principal(&selection),
            "api.example.com:443",
            "allow",
        )
        .unwrap();
        let captured_stderr = String::from_utf8(captured_stderr).unwrap();
        assert!(!captured_stderr.contains(&credential));
        assert!(!format!("{runtime:?}").contains(&credential));
        let forwarded = remove_header(
            &format!(
                "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: {}\r\n\r\n",
                basic_proxy_auth("journal", &credential)
            ),
            "proxy-authorization",
        );
        assert!(!forwarded.to_ascii_lowercase().contains("proxy-authorization"));
        assert!(!forwarded.contains(&credential));
    }

    #[test]
    fn issued_proxy_credential_rotates_and_revokes_with_effective_state() {
        with_runtime_test_root("proxy-credential", |_root| {
            let runtime = runtime_policy("journal", Ipv4Addr::new(192, 168, 127, 10), 443);
            save_runtime_policy(&runtime).unwrap();
            let first = issue_runtime_proxy_credential("appliance-runtime", "journal").unwrap();
            // An entitlement policy rewrite must not strand the running task
            // by silently clearing its live proxy bearer.
            save_runtime_policy(&runtime).unwrap();
            assert_eq!(
                runtime_policy_for_principal("appliance-runtime", "journal")
                    .unwrap()
                    .proxy_credential
                    .as_ref()
                    .map(|value| value.0.as_str()),
                Some(first.as_str())
            );
            let second = issue_runtime_proxy_credential("appliance-runtime", "journal").unwrap();
            assert_ne!(first, second);
            assert_eq!(URL_SAFE_NO_PAD.decode(&second).unwrap().len(), 32);
            let apps = runtime_app_policy_outputs("appliance-runtime");
            let json = serde_json::to_string(&apps).unwrap();
            assert!(json.contains("\"app\":\"journal\""));
            assert!(json.contains("\"hosts\":[{\"host\":\"example.com\",\"ports\":[443]}]"));
            assert!(!json.contains(&second));
            let rendered = render_effective_policy_for_backend_inner(
                "appliance-runtime",
                &EgressPolicy::default(),
                false,
                "wsl",
                WslMode::Cooperative,
                true,
            );
            assert!(rendered.contains("authenticated per-app Runtime policies:"));
            assert!(rendered.contains("journal  (principal: journal, mitm: on)"));
            assert!(rendered.contains("example.com  tcp/443"));
            assert!(!rendered.contains(&second));
            assert!(revoke_runtime_proxy_credential("appliance-runtime", "journal").unwrap());
            assert!(!revoke_runtime_proxy_credential("appliance-runtime", "journal").unwrap());
            let revoked = runtime_policy_for_principal("appliance-runtime", "journal").unwrap();
            assert!(revoked.proxy_credential.is_none());
            assert!(remove_runtime_policy("appliance-runtime", "journal").unwrap());
            assert!(runtime_policy_for_principal("appliance-runtime", "journal").is_none());
        });
    }

    #[test]
    fn proxy_credentials_are_written_privately() {
        with_runtime_test_root("private", |_root| {
            let runtime = runtime_policy("journal", Ipv4Addr::new(192, 168, 127, 10), 443);
            save_runtime_policy(&runtime).unwrap();
            let path = runtime_policy_path("journal").unwrap();
            // The temporary name that the file used to have is easy to guess.
            let guessed = path.with_file_name(".effective.json.tmp");
            crate::fs_acl::tests::assert_written_privately(
                &path,
                &guessed,
                "proxyCredential",
                || {
                    issue_runtime_proxy_credential("appliance-runtime", "journal").unwrap();
                },
            );

            // Removing one principal writes the file again for the others.
            let mut service = runtime.clone();
            service.service = Some("api".into());
            service.principal = "journal/api".into();
            service.source = Ipv4Addr::new(192, 168, 127, 11);
            save_runtime_policy(&service).unwrap();
            crate::fs_acl::tests::assert_written_privately(&path, &guessed, "journal/api", || {
                assert!(remove_runtime_policy("appliance-runtime", "journal").unwrap());
            });
        });
    }

    #[test]
    fn app_credential_is_never_issued_to_or_selected_from_a_compound_service_principal() {
        with_runtime_test_root("compound-proxy-credential", |_root| {
            let app = runtime_policy("notes", Ipv4Addr::new(192, 168, 127, 10), 443);
            save_runtime_policy(&app).unwrap();

            let mut service = app.clone();
            service.service = Some("api".into());
            service.principal = "notes/api".into();
            service.source = Ipv4Addr::new(192, 168, 127, 11);
            save_runtime_policy(&service).unwrap();

            let app_credential = issue_runtime_proxy_credential("appliance-runtime", "notes").unwrap();
            assert!(
                issue_runtime_proxy_credential("appliance-runtime", "notes/api")
                    .unwrap_err()
                    .to_string()
                    .contains("only be issued to an app principal")
            );
            assert!(
                runtime_policy_for_principal("appliance-runtime", "notes/api")
                    .unwrap()
                    .proxy_credential
                    .is_none()
            );
            assert!(matches!(
                select_runtime_proxy_policy(
                    "appliance-runtime",
                    Some(&basic_proxy_auth("notes/api", &app_credential)),
                    WslMode::Cooperative,
                    &all_runtime_policies(),
                ),
                ProxyPolicySelection::Unauthorized(_)
            ));
        });
    }

    #[test]
    fn credentialless_wsl_runtime_requests_are_unauthorized_in_every_mode() {
        for mode in [WslMode::Cooperative, WslMode::Strict] {
            assert!(matches!(
                select_runtime_proxy_policy("appliance-runtime", None, mode, &[]),
                ProxyPolicySelection::Unauthorized(None)
            ));
        }
    }

    #[test]
    fn pruning_a_vm_removes_all_of_its_runtime_principals_only() {
        with_runtime_test_root("delete-prune", |_root| {
            let mut journal = runtime_policy("journal", Ipv4Addr::new(192, 168, 127, 10), 443);
            let mut notes = runtime_policy("notes", Ipv4Addr::new(192, 168, 127, 11), 443);
            let mut other = runtime_policy("other", Ipv4Addr::new(192, 168, 127, 12), 443);
            journal.vm = "deleted-runtime".into();
            notes.vm = "deleted-runtime".into();
            other.vm = "surviving-runtime".into();
            save_runtime_policy(&journal).unwrap();
            save_runtime_policy(&notes).unwrap();
            save_runtime_policy(&other).unwrap();
            issue_runtime_proxy_credential("deleted-runtime", "journal").unwrap();
            issue_runtime_proxy_credential("deleted-runtime", "notes").unwrap();
            let survivor_credential =
                issue_runtime_proxy_credential("surviving-runtime", "other").unwrap();

            let removed = prune_runtime_policies_for_vm("deleted-runtime");
            assert_eq!(removed.len(), 2);
            assert!(removed.into_iter().all(|(_, result)| result.unwrap()));
            assert!(runtime_policy_for_principal("deleted-runtime", "journal").is_none());
            assert!(runtime_policy_for_principal("deleted-runtime", "notes").is_none());
            let surviving = runtime_policy_for_principal("surviving-runtime", "other").unwrap();
            assert_eq!(surviving.app, other.app);
            assert_eq!(
                surviving.proxy_credential.as_ref().map(|value| value.0.as_str()),
                Some(survivor_credential.as_str())
            );
        });
    }

    #[test]
    fn proxy_keeps_vz_on_persisted_policy_without_the_netstack_baked_allowlist() {
        let name = format!("egress-vz-proxy-selection-{}", std::process::id());
        let mut spec = crate::spec::VmSpec::defaults(&name);
        spec.runtime = true;
        spec.net_link = NetLink::Netstack;
        crate::store::save_spec(&spec).unwrap();
        let persisted = EgressPolicy {
            default: Action::Deny,
            allow: vec!["operator.example".into()],
            deny: vec![],
            mitm: false,
        };
        save_policy(&name, &persisted).unwrap();

        let selected = proxy_policy_for_backend(&name, "vz");
        assert_eq!(selected, persisted);
        assert!(!selected.allows("api.openai.com:443"));

        crate::store::delete_vm_dir(&name).unwrap();
    }

    #[test]
    fn runtime_policy_is_default_deny_and_hostname_only() {
        let runtime = parse_runtime_policy(&runtime_json(&["*.Example.COM."], true)).unwrap();
        assert_eq!(runtime.policy.default, Action::Deny);
        assert_eq!(runtime.policy.allow, vec!["example.com"]);
        assert!(runtime.policy.allows("api.example.com"));
        assert!(runtime.allows_host_port("api.example.com", 443));
        assert!(!runtime.allows_host_port("api.example.com", 8443));
        assert!(!runtime.policy.allows("not-example.test"));

        for invalid in [
            "1.2.3.4",
            "10.0.0.0/8",
            "https://example.com",
            "com",
            "user@example.com",
        ] {
            assert!(
                parse_runtime_policy(&runtime_json(&[invalid], true)).is_err(),
                "accepted {invalid}"
            );
        }
    }

    #[test]
    fn absent_runtime_principal_fails_closed_without_baked_allowlist() {
        let context = PolicyContext::Unknown {
            source: "192.168.127.99".parse().unwrap(),
        };
        let policy = context.policy();
        assert_eq!(policy.default, Action::Deny);
        assert!(!policy.allows("api.openai.com"));
        assert!(!policy.mitm);
    }

    #[test]
    fn runtime_policy_dispatch_round_trip_duplicates_and_port_gate() {
        with_runtime_test_root("dispatch", |_root| {
            let source = Ipv4Addr::new(192, 168, 127, 10);
            let runtime = runtime_policy("journal", source, 443);
            save_runtime_policy(&runtime).unwrap();

            let loaded = runtime_policy_for_principal("appliance-runtime", "journal").unwrap();
            assert_eq!(loaded, runtime, "saved policy must round-trip");
            assert!(matches!(
                policy_for("appliance-runtime", crate::netstack::GUEST_IP),
                PolicyContext::Legacy(policy) if policy.allows("api.openai.com")
            ));
            assert!(matches!(
                policy_for("appliance-runtime", source),
                PolicyContext::Runtime(found) if found == runtime
            ));
            assert!(matches!(
                policy_for("appliance-runtime", Ipv4Addr::new(192, 168, 127, 11)),
                PolicyContext::Unknown { .. }
            ));

            // The host is allowlisted but only for 443. The executor must
            // reject the port-80 flow before DNS/dial and attribute the log.
            let request = b"GET / HTTP/1.1\r\nHost: example.com\r\n\r\n";
            let (probe, ext) = crate::netstack::testkit::bridge(request, true);
            crate::netstack::guard::serve_outbound(
                "appliance-runtime",
                source,
                "93.184.216.34:80".parse().unwrap(),
                ext,
                &crate::netstack::guard::Resolved::new(),
            );
            assert!(!probe.aborted(), "plain HTTP denial returns a 403");
            assert!(probe.ext_finished());
            assert!(probe.ext_bytes().starts_with(b"HTTP/1.1 403 Forbidden"));
            let events = crate::traffic::tail_runtime("journal", 10);
            let denied = events.last().expect("runtime deny log");
            assert_eq!(denied.decision, "deny");
            assert_eq!(denied.principal.as_deref(), Some("journal"));
            assert_eq!(denied.host, "example.com");
            assert_eq!(denied.port, 80);
            assert_eq!(denied.reason.as_deref(), Some("policy"));

            // An external controller may atomically replace the effective
            // file. The mtime/inode cache must observe the new grant without
            // reparsing unchanged files on every flow.
            let mut replacement = runtime.clone();
            replacement.policy.mitm = false;
            let policy_path = runtime_policy_path("journal").unwrap();
            let replacement_path = policy_path.with_extension("replacement");
            std::fs::write(
                &replacement_path,
                serde_json::to_vec_pretty(&replacement).unwrap().as_slice(),
            )
            .unwrap();
            std::fs::rename(replacement_path, &policy_path).unwrap();
            assert!(matches!(
                policy_for("appliance-runtime", source),
                PolicyContext::Runtime(found) if !found.policy.mitm
            ));

            // A duplicate (vm, source) is ambiguous and therefore unknown.
            save_runtime_policy(&runtime_policy("journal-copy", source, 443)).unwrap();
            assert!(matches!(
                policy_for("appliance-runtime", source),
                PolicyContext::Unknown { .. }
            ));
        });
    }

    #[test]
    fn save_runtime_policy_refuses_corrupt_existing_file() {
        with_runtime_test_root("corrupt-save", |root| {
            let runtime = runtime_policy("journal", Ipv4Addr::new(192, 168, 127, 10), 443);
            let path = root.join("journal/effective.json");
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, b"{ stale and corrupt").unwrap();

            let error = save_runtime_policy(&runtime).unwrap_err();
            assert!(error.to_string().contains("refuse to replace invalid"));
            assert_eq!(std::fs::read(&path).unwrap(), b"{ stale and corrupt");
        });
    }

    #[test]
    fn runtime_inspection_decision_matrix_is_policy_and_allowed_only() {
        for (mitm, allowed, expected) in [
            (false, false, false),
            (false, true, false),
            (true, false, false),
            (true, true, true),
        ] {
            let policy = EgressPolicy {
                default: Action::Deny,
                allow: vec![],
                deny: vec![],
                mitm,
            };
            assert_eq!(should_inspect_runtime(&policy, allowed), expected);
        }
    }

    /// A web server on this computer that answers "reached" and passes on
    /// everything that each connection sent.
    fn web_server() -> (SocketAddr, std::sync::mpsc::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (requests, seen) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let mut request = read_head(&mut stream).unwrap_or_default();
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nreached");
                let _ = stream.shutdown(std::net::Shutdown::Write);
                let _ = stream.read_to_string(&mut request);
                let _ = requests.send(request);
            }
        });
        (addr, seen)
    }

    fn proxy(name: &str, policy: &EgressPolicy, network: Network) -> SocketAddr {
        save_policy(name, policy).unwrap();
        let (listener, mut ctx) = build(name, "127.0.0.1:0".parse().unwrap(), false).unwrap();
        Arc::get_mut(&mut ctx).unwrap().network = network;
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || accept_loop(listener, ctx));
        addr
    }

    fn ask(proxy: SocketAddr, request: &str) -> String {
        let mut stream = TcpStream::connect(proxy).unwrap();
        stream.set_read_timeout(Some(std::time::Duration::from_secs(20))).unwrap();
        stream.write_all(request.as_bytes()).unwrap();
        let mut answer = Vec::new();
        let mut chunk = [0u8; 1024];
        while let Ok(n @ 1..) = stream.read(&mut chunk) {
            answer.extend_from_slice(&chunk[..n]);
            // A tunnel is up: the test talks to the server through it.
            if answer == b"HTTP/1.1 200 Connection established\r\n\r\n" {
                stream.write_all(b"GET /tunnel HTTP/1.1\r\n\r\n").unwrap();
                stream.shutdown(std::net::Shutdown::Write).unwrap();
            }
        }
        String::from_utf8(answer).unwrap()
    }

    /// Both ways to ask for one destination.
    fn both(proxy: SocketAddr, authority: &str) -> [String; 2] {
        [
            ask(proxy, &format!("CONNECT {authority} HTTP/1.1\r\n\r\n")),
            ask(proxy, &format!("GET http://{authority}/secret?token=1 HTTP/1.1\r\nHost: {authority}\r\n\r\n")),
        ]
    }

    const REFUSED: &str = "because it is this computer, one of its VMs or a link-local address.\n";

    #[test]
    fn the_proxy_does_not_connect_to_this_computer_even_when_a_rule_allows_it() {
        let name = "egress-local-unused";
        let (server, seen) = web_server();
        let port = server.port();
        let allow = ["127.0.0.1", "localhost", "[::1]", "0.0.0.0"];
        let proxy = proxy(name, &policy(Action::Allow, &allow, &[]), Network::system());
        for host in ["127.0.0.1", "localhost", "0.0.0.0", "[::1]", "[::ffff:127.0.0.1]"] {
            for answer in both(proxy, &format!("{host}:{port}")) {
                assert!(answer.starts_with("HTTP/1.1 403 Forbidden\r\n"), "{host}: {answer}");
                assert!(answer.ends_with(&format!("The proxy does not connect to {host}, {REFUSED}")), "{answer}");
            }
        }
        // The log has the host, not the whole address.
        let log = std::fs::read_to_string(VmPaths::for_name(name).dir.join("egress-events.jsonl")).unwrap();
        assert!(log.contains("\"host\":\"127.0.0.1\"") && log.contains("\"decision\":\"deny\""), "{log}");
        assert!(!log.contains("secret") && !log.contains("\"decision\":\"allow\""), "{log}");
        // Other spellings. Where the system does not know one, the lookup
        // fails and the connection just ends.
        for host in ["localhost.", "127.1", "2130706433", "0x7f000001", "127.0.0.1."] {
            for answer in both(proxy, &format!("{host}:{port}")) {
                assert!(answer.is_empty() || answer.ends_with(REFUSED), "{host}: {answer}");
            }
        }
        assert!(seen.recv_timeout(std::time::Duration::from_millis(300)).is_err(), "nothing arrived");
        std::fs::remove_dir_all(VmPaths::for_name(name).dir).unwrap();
    }

    #[test]
    fn the_proxy_connects_only_to_the_addresses_it_has_checked() {
        let name = "egress-checked-unused";
        let paths = VmPaths::for_name(name);
        std::fs::create_dir_all(&paths.dir).unwrap();
        std::fs::write(paths.guest_ip(), "10.213.77.7\n").unwrap();
        // Two other VMs. The second one's records are damaged.
        let other = VmPaths::for_name("egress-checked-other-unused");
        std::fs::create_dir_all(&other.dir).unwrap();
        std::fs::write(other.spec(), "{ not json").unwrap();
        std::fs::write(other.guest_ip(), "10.213.78.7\n").unwrap();
        std::fs::write(other.gateway_ip(), "10.213.79.1\n").unwrap();
        let damaged = VmPaths::for_name("egress-checked-damaged-unused");
        std::fs::create_dir_all(damaged.guest_ip()).unwrap();
        std::fs::write(damaged.gateway_ip(), b"\xff\xfe").unwrap();
        let (server, _seen) = web_server();
        let log = Arc::new(Mutex::new((Vec::<String>::new(), Vec::<String>::new())));
        let (looked_up, dialed) = (log.clone(), log.clone());
        let network = Network {
            resolve: Box::new(move |target| {
                let mut log = looked_up.lock().unwrap();
                let again = log.0.iter().any(|seen| seen == target);
                log.0.push(target.to_string());
                let found: &[&str] = match target.rsplit_once(':').unwrap().0 {
                    "public.test" => &["198.51.100.7"],
                    "lan.test" => &["10.213.77.9"],
                    "mixed.test" => &["127.0.0.1", "198.51.100.66", "::1", "198.51.100.7"],
                    // Another address at the second lookup.
                    "changing.test" if !again => &["198.51.100.7"],
                    "changing.test" | "loopback.test" => &["127.0.0.1"],
                    "gateway.test" => &["10.213.77.1"],
                    "vm.test" => &["10.213.77.7"],
                    "other-vm.test" => &["10.213.78.7"],
                    "other-gateway.test" => &["10.213.79.1"],
                    "beside-other-vm.test" => &["10.213.78.8"],
                    "metadata.test" => &["169.254.169.254"],
                    "translated.test" => &["64:ff9b::7f00:1"],
                    "api.anthropic.com" => &["127.0.0.1"],
                    other => panic!("{other}"),
                };
                Ok(found.iter().map(|ip| SocketAddr::new(ip.parse().unwrap(), 80)).collect())
            }),
            connect: Box::new(move |addr| {
                dialed.lock().unwrap().1.push(addr.ip().to_string());
                match addr.ip().to_string().as_str() {
                    "198.51.100.66" => Err(std::io::ErrorKind::ConnectionRefused.into()),
                    _ => TcpStream::connect(server),
                }
            }),
        };
        let mut policy = policy(Action::Allow, &[], &[]);
        policy.mitm = true;
        let rule = serde_json::from_str(r#"{"host":"api.anthropic.com"}"#).unwrap();
        crate::creds::save_config(name, &crate::creds::CredentialConfig { rules: vec![rule] }).unwrap();
        let proxy = proxy(name, &policy, network);

        for (host, expected) in [
            ("public.test", &["198.51.100.7"][..]),
            ("lan.test", &["10.213.77.9"]),
            ("mixed.test", &["198.51.100.66", "198.51.100.7"]),
            ("changing.test", &["198.51.100.7"]),
            ("loopback.test", &[]),
            ("gateway.test", &[]),
            ("vm.test", &[]),
            ("other-vm.test", &[]),
            ("other-gateway.test", &[]),
            ("beside-other-vm.test", &["10.213.78.8"]),
            ("metadata.test", &[]),
            ("translated.test", &[]),
            // Its requests are decrypted, and refused just as clearly.
            ("api.anthropic.com", &[]),
        ] {
            for request in ["CONNECT {}:80 HTTP/1.1\r\n\r\n", "GET http://{}/ HTTP/1.1\r\nHost: {}\r\n\r\n"] {
                *log.lock().unwrap() = Default::default();
                let answer = ask(proxy, &request.replace("{}", host));
                let (lookups, dials) = std::mem::take(&mut *log.lock().unwrap());
                assert_eq!(lookups, [format!("{host}:80")], "one lookup");
                assert_eq!(dials, expected, "{host}");
                let end = if expected.is_empty() { REFUSED } else { "reached" };
                assert!(answer.ends_with(end), "{host}: {answer}");
            }
        }
        for vm in [paths, other, damaged] {
            std::fs::remove_dir_all(vm.dir).unwrap();
        }
    }

    #[test]
    fn each_plain_request_gets_its_own_decision() {
        let name = "egress-one-request-unused";
        let (server, seen) = web_server();
        let network = Network {
            resolve: Box::new(|_| Ok(vec!["198.51.100.7:80".parse().unwrap()])),
            connect: Box::new(move |_| TcpStream::connect(server)),
        };
        let proxy = proxy(name, &policy(Action::Allow, &[], &[]), network);
        let first = "POST http://one.test/ HTTP/1.1\r\nHost: one.test\r\nProxy-Connection: keep-alive\r\n\
                     Content-Length: 4\r\n\r\nbody";
        let answer = ask(proxy, &format!("{first}GET http://two.test/ HTTP/1.1\r\nHost: two.test\r\n\r\n"));
        assert_eq!(answer.matches("reached").count(), 1, "{answer}");
        // The server gets the whole first request, is told that no other
        // follows, and nothing of the second.
        let request = seen.recv().unwrap();
        assert!(request.ends_with("Connection: close\r\n\r\nbody"), "{request}");

        std::fs::remove_dir_all(VmPaths::for_name(name).dir).unwrap();
    }

    /// A proxy whose every host is `server`.
    fn proxy_to(name: &str, server: SocketAddr) -> SocketAddr {
        let network = Network {
            resolve: Box::new(|_| Ok(vec!["198.51.100.7:80".parse().unwrap()])),
            connect: Box::new(move |_| TcpStream::connect(server)),
        };
        proxy(name, &policy(Action::Allow, &[], &[]), network)
    }

    #[test]
    fn a_client_that_reuses_its_connection_gets_every_answer() {
        // The server keeps its side open, and does not say that it will not.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                std::thread::spawn(move || {
                    let _ = read_head(&mut stream);
                    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nfine\n");
                    std::thread::sleep(LONG);
                });
            }
        });
        let name = "egress-reuse-unused";
        let proxy = proxy_to(name, server);
        let mut curl = std::process::Command::new("curl");
        curl.args(["-sS", "--max-time", "15", "--noproxy", "", "-x", &format!("http://{proxy}")]);
        let out = curl.args(["http://a.test/1", "http://a.test/2"]).output().expect("curl");
        assert_eq!(String::from_utf8_lossy(&out.stdout), "fine\nfine\n", "{}", String::from_utf8_lossy(&out.stderr));
        std::fs::remove_dir_all(VmPaths::for_name(name).dir).unwrap();
    }

    #[test]
    fn a_request_is_passed_on_whole_or_refused() {
        let name = "egress-framing-unused";
        let (server, seen) = web_server();
        let proxy = proxy_to(name, server);
        let request = |method: &str, headers: &str, body: &str| {
            ask(proxy, &format!("{method} http://a.test/ HTTP/1.1\r\nHost: a.test\r\n{headers}\r\n{body}"))
        };
        let split = "Transfer-Encoding: gzip\r\nTransfer-Encoding: chunked\r\n";
        assert!(request("POST", split, "4\r\nbody\r\n0\r\n\r\n").ends_with("reached"));
        assert!(seen.recv().unwrap().ends_with("\r\n\r\n4\r\nbody\r\n0\r\n\r\n"));
        let answer = request("POST", "Transfer-Encoding: gzip\r\n", "body");
        assert!(answer.starts_with("HTTP/1.1 400 Bad Request\r\n") && answer.contains("Transfer-Encoding"), "{answer}");
        // Without the option in `Connection` it is not a request to upgrade.
        request("GET", "Upgrade: websocket\r\n", "");
        let passed = seen.recv().unwrap();
        assert!(!passed.contains("Upgrade") && passed.ends_with("Connection: close\r\n\r\n"), "{passed}");
        // Nor is one with a body.
        request("POST", "Upgrade: websocket\r\nConnection: Upgrade\r\nContent-Length: 4\r\n", "body");
        let passed = seen.recv().unwrap();
        assert!(!passed.contains("Upgrade") && passed.ends_with("Connection: close\r\n\r\nbody"), "{passed}");
        std::fs::remove_dir_all(VmPaths::for_name(name).dir).unwrap();
    }

    #[test]
    fn the_refusal_of_a_head_request_has_no_body() {
        let name = "egress-head-unused";
        let (server, _seen) = web_server();
        let proxy = proxy(name, &policy(Action::Allow, &[], &["denied.test"]), Network::system());
        for host in [format!("127.0.0.1:{}", server.port()), "denied.test".to_string()] {
            let answer = ask(proxy, &format!("HEAD http://{host}/ HTTP/1.1\r\nHost: {host}\r\n\r\n"));
            assert!(answer.starts_with("HTTP/1.1 403 Forbidden\r\n") && answer.ends_with("\r\n\r\n"), "{answer}");
        }
        let answer = ask(proxy, "HEAD http://a.test/ HTTP/1.1\r\nHost: a.test\r\nContent-Length: many\r\n\r\n");
        assert!(answer.starts_with("HTTP/1.1 400 Bad Request\r\n") && answer.ends_with("\r\n\r\n"), "{answer}");
        std::fs::remove_dir_all(VmPaths::for_name(name).dir).unwrap();
    }

    #[test]
    fn a_refusal_arrives_while_the_client_is_still_sending() {
        let name = "egress-refused-upload-unused";
        let network = Network {
            resolve: Box::new(|_| Ok(vec!["198.51.100.7:80".parse().unwrap()])),
            connect: Box::new(|_| panic!("refused before")),
        };
        let proxy = proxy(name, &policy(Action::Allow, &[], &["denied.test"]), network);
        for (host, framing, status) in [("a.test", "gzip", "400"), ("denied.test", "chunked", "403")] {
            let mut client = TcpStream::connect(proxy).unwrap();
            let head = format!("POST http://{host}/ HTTP/1.1\r\nHost: {host}\r\nTransfer-Encoding: {framing}\r\n\r\n");
            client.write_all(head.as_bytes()).unwrap();
            client.write_all(&[b'x'; 4096]).unwrap();
            std::thread::sleep(SHORT);
            let mut answer = String::new();
            client.read_to_string(&mut answer).expect("the whole answer, and no reset");
            assert!(answer.starts_with(&format!("HTTP/1.1 {status} ")), "{answer}");
        }
        std::fs::remove_dir_all(VmPaths::for_name(name).dir).unwrap();
    }

    #[test]
    fn an_ipv6_address_needs_no_port() {
        let of = |target: &str| http_destination("", target).unwrap();
        assert_eq!(of("http://[2001:db8::7]/a"), ("[2001:db8::7]".to_string(), 80));
        assert_eq!(of("http://[2001:db8::7]:8080/"), ("[2001:db8::7]".to_string(), 8080));
        assert_eq!(of("http://a.test:81/"), ("a.test".to_string(), 81));
    }

    /// Two connected sockets.
    fn pair() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let near = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        near.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
        (near, listener.accept().unwrap().0)
    }

    /// Start one exchange for a request with `body`, whose client and server
    /// the test plays. The receiver hears when the exchange has let go.
    fn exchanging(body: mitm::Body, upgrade: bool, patience: Patience) -> (TcpStream, TcpStream, mpsc::Receiver<()>) {
        let (client, from_client) = pair();
        let (server, to_server) = pair();
        let (done, ended) = mpsc::channel();
        std::thread::spawn(move || {
            exchange(from_client, to_server, body, upgrade, patience).unwrap();
            done.send(()).unwrap();
        });
        (client, server, ended)
    }

    const NOTHING: mitm::Body = mitm::Body::None;
    const SHORT: Duration = Duration::from_millis(200);
    const LONG: Duration = Duration::from_secs(60);
    const SOON: Duration = Duration::from_secs(15);

    #[test]
    fn a_request_ends_when_its_client_is_gone_and_the_server_stays_silent() {
        // The server hears of it at once...
        let (client, mut server, _ended) = exchanging(NOTHING, false, Patience { answer: LONG, rest: LONG });
        drop(client);
        assert_eq!(server.read(&mut [0; 1]).unwrap(), 0);
        // ...and is dropped when it goes on saying nothing.
        let (client, _server, ended) = exchanging(NOTHING, false, Patience { answer: SHORT, rest: LONG });
        drop(client);
        ended.recv_timeout(SOON).expect("the exchange ends");
    }

    #[test]
    fn a_request_ends_when_it_is_answered_before_its_body_is_complete() {
        let (mut client, mut server, ended) = exchanging(mitm::Body::Length(100), false, Patience { answer: LONG, rest: SHORT });
        client.write_all(b"part").unwrap();
        server.read_exact(&mut [0; 4]).unwrap();
        server.write_all(b"HTTP/1.1 413 Too Large\r\n\r\ntoo large").unwrap();
        drop(server);
        ended.recv_timeout(SOON).expect("the exchange ends");
        let mut answer = String::new();
        client.read_to_string(&mut answer).unwrap();
        assert_eq!(answer, "HTTP/1.1 413 Too Large\r\nConnection: close\r\n\r\ntoo large");
    }

    #[test]
    fn a_slow_answer_is_not_cut() {
        for half_closed in [false, true] {
            let (mut client, mut server, ended) = exchanging(NOTHING, false, Patience { answer: SHORT * 2, rest: SHORT });
            if half_closed {
                client.shutdown(std::net::Shutdown::Write).unwrap();
            } else {
                // As long as the client is there, silence is fine too.
                std::thread::sleep(SHORT * 6);
            }
            server.write_all(b"HTTP/1.1 200 OK\r\n\r\n").unwrap();
            // Together longer than any patience.
            for _ in 0..20 {
                server.write_all(b"x").unwrap();
                std::thread::sleep(SHORT / 2);
            }
            drop(server);
            let mut answer = String::new();
            client.read_to_string(&mut answer).unwrap();
            assert!(answer.ends_with(&format!("\r\n\r\n{}", "x".repeat(20))), "half closed: {half_closed}, {answer}");
            drop(client);
            ended.recv_timeout(SOON).expect("the exchange ends");
        }
    }

    /// What arrives at `stream` until it has all of `expected`.
    fn arrives(stream: &mut TcpStream, expected: &[u8]) {
        let mut got = vec![0; expected.len()];
        stream.read_exact(&mut got).unwrap();
        assert_eq!(String::from_utf8_lossy(&got), String::from_utf8_lossy(expected));
    }

    #[test]
    fn the_answer_says_that_the_connection_closes() {
        let (mut client, mut server, _ended) = exchanging(NOTHING, false, Patience { answer: LONG, rest: LONG });
        // Interim answers pass as they are, at once.
        for interim in ["HTTP/1.1 100 Continue\r\n\r\n", "HTTP/1.1 103 Early Hints\r\nConnection: x\r\n\r\n"] {
            server.write_all(interim.as_bytes()).unwrap();
            arrives(&mut client, interim.as_bytes());
        }
        server
            .write_all(b"HTTP/1.1 200 OK\r\nConnection: keep-alive,\r\n x\r\nX-Name: \xff\r\nkeep-alive: timeout=5\r\n\r\nHTTP/")
            .unwrap();
        arrives(&mut client, b"HTTP/1.1 200 OK\r\nX-Name: \xff\r\nConnection: close\r\n\r\nHTTP/");
    }

    #[test]
    fn an_answer_without_a_whole_head_of_http_is_not_passed_on() {
        let field = |length: usize| format!("X-Name: {}\r\n", "x".repeat(length));
        let long = |length: usize| format!("HTTP/1.1 200 OK\r\n{}Content-Length: 0\r\n\r\n", field(length));
        let many = format!("HTTP/1.1 200 OK\r\n{}", field(1000).repeat(300));
        for answer in [long(300_000), many, "Hello\n\nworld".into(), "HTTP/1.1 200 OK\r\nX-Na".into(), String::new()] {
            let (mut client, mut server, ended) = exchanging(NOTHING, false, Patience { answer: LONG, rest: SHORT });
            let start = answer.len().min(1);
            server.write_all(&answer.as_bytes()[..start]).unwrap();
            std::thread::sleep(SHORT);
            // The proxy may have given up on it before all is sent.
            let _ = server.write_all(&answer.as_bytes()[start..]);
            let _ = server.shutdown(std::net::Shutdown::Write);
            arrives(&mut client, b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            assert_eq!(client.read(&mut [0; 1]).unwrap(), 0);
            drop(client);
            ended.recv_timeout(SOON).expect("the exchange ends");
        }
        // Long, but within the limit.
        let (mut client, mut server, _ended) = exchanging(NOTHING, false, Patience { answer: LONG, rest: LONG });
        server.write_all(long(100_000).as_bytes()).unwrap();
        arrives(&mut client, long(100_000).replace("\r\n\r\n", "\r\nConnection: close\r\n\r\n").as_bytes());
    }

    #[test]
    fn an_abandoned_upgrade_ends_like_any_other_request() {
        for early in [5, 1 << 20] {
            let (mut client, mut server, ended) = exchanging(NOTHING, true, Patience { answer: SHORT, rest: SHORT });
            client.set_write_timeout(Some(SHORT * 3)).unwrap();
            let _ = client.write_all(&vec![b'x'; early]);
            drop(client);
            assert_eq!(server.read(&mut [0; 1]).unwrap(), 0);
            ended.recv_timeout(SOON).expect("the exchange ends");
        }
    }

    #[test]
    fn a_tunnel_opens_only_when_the_server_agrees() {
        let patience = Patience { answer: SHORT, rest: SHORT };
        let (mut client, mut server, ended) = exchanging(NOTHING, true, patience);
        client.write_all(b"early").unwrap();
        std::thread::sleep(SHORT);
        let agreed = b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n\r\nhello";
        server.write_all(agreed).unwrap();
        arrives(&mut client, agreed);
        arrives(&mut server, b"early");
        // No patience ends a tunnel.
        std::thread::sleep(SHORT * 6);
        client.write_all(b"up").unwrap();
        arrives(&mut server, b"up");
        server.write_all(b"down").unwrap();
        arrives(&mut client, b"down");
        drop((client, server));
        ended.recv_timeout(SOON).expect("the tunnel ends");

        // Declined, it is an ordinary answer, and nothing else is passed on.
        let (mut client, mut server, ended) = exchanging(NOTHING, true, patience);
        client.write_all(b"frames").unwrap();
        server.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nno").unwrap();
        arrives(&mut client, b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nno");
        drop(client);
        assert_eq!(server.read(&mut [0; 1]).unwrap(), 0);
        ended.recv_timeout(SOON).expect("the exchange ends");
    }

    #[test]
    fn a_complete_answer_of_a_server_that_stays_does_not_hold_the_exchange() {
        let (mut client, mut server, ended) = exchanging(NOTHING, false, Patience { answer: SHORT, rest: SHORT });
        server.write_all(b"HTTP/1.1 204 No Content\r\n\r\n").unwrap();
        arrives(&mut client, b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
        drop(client);
        ended.recv_timeout(SOON).expect("the exchange ends");
    }

    #[test]
    fn the_server_hears_at_once_that_a_body_is_damaged() {
        let (mut client, mut server, _ended) =
            exchanging(mitm::Body::Chunked, false, Patience { answer: LONG, rest: LONG });
        client.write_all(b"2\r\nok\r\nzz\r\n").unwrap();
        let mut got = String::new();
        server.read_to_string(&mut got).unwrap();
        assert_eq!(got, "2\r\nok\r\nzz\r\n");
    }

    #[test]
    fn an_upload_that_the_server_never_reads_ends_after_its_client_left() {
        let patience = Patience { answer: SHORT, rest: SHORT };
        let (mut client, _server, ended) = exchanging(mitm::Body::Length(1 << 26), false, patience);
        client.set_write_timeout(Some(SHORT * 3)).unwrap();
        let _ = client.write_all(&vec![b'x'; 1 << 25]);
        drop(client);
        ended.recv_timeout(SOON).expect("the exchange ends");
    }

    #[test]
    fn an_upload_that_the_server_stopped_reading_ends() {
        for server_ends in [true, false] {
            let patience = Patience { answer: if server_ends { LONG } else { SHORT }, rest: SHORT };
            let (mut client, mut server, ended) = exchanging(mitm::Body::Length(1 << 26), false, patience);
            let mut sending = client.try_clone().unwrap();
            let upload = std::thread::spawn(move || while sending.write_all(&[b'x'; 65536]).is_ok() {});
            server.write_all(b"HTTP/1.1 413 Too Large\r\nContent-Length: 0\r\n\r\n").unwrap();
            if server_ends {
                server.shutdown(std::net::Shutdown::Write).unwrap();
            }
            arrives(&mut client, b"HTTP/1.1 413 Too Large\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            if !server_ends {
                // The client has read it, and goes.
                client.shutdown(std::net::Shutdown::Both).unwrap();
            }
            ended.recv_timeout(SOON).expect("the exchange ends");
            drop(client);
            upload.join().unwrap();
        }
    }
}
