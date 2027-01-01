mod alpine;
mod backend;
mod bringup;
mod capabilities;
mod console_follow;
mod control_plane;
mod creds;
mod doctor;
mod egress;
mod fs_acl;
#[cfg(target_os = "macos")]
mod gateway;
mod guest_exec;
// guest/images/net/netstack carry the vz/kvm boot-media and
// host-networking surfaces. They compile everywhere (their pure parts
// are unit-tested on every platform, and the WSL backend reuses several
// fragments), but only the macOS backend exercises all of them — so the
// dead-code lint is scoped off on Windows and stays live on macOS.
#[cfg_attr(windows, allow(dead_code))]
mod guest;
#[cfg_attr(windows, allow(dead_code))]
mod images;
mod kubeconfig;
#[cfg(any(windows, test))]
mod login_gate;
mod mint;
mod mitm;
mod network_lease;
#[cfg_attr(windows, allow(dead_code))]
mod net;
#[cfg_attr(windows, allow(dead_code))]
mod netstack;
mod ports;
mod profiles;
mod release_pin;
mod runtime_forward;
mod shell;
mod spec;
mod store;
mod traffic;
#[cfg_attr(not(windows), allow(dead_code))]
mod wsl_config;
#[cfg(any(windows, test))]
mod wsl_script;
#[cfg(any(windows, test))]
mod wsl_system;
#[cfg(any(windows, test))]
mod wsl_upgrade;

use anyhow::{bail, Context, Result};
use capabilities::{Capability, Platform, Support};
use clap::{Parser, Subcommand};
use spec::{runtime_mount_tag, NetLink, PublishedPort, RuntimeMount, VmPaths, VmSpec, VmStatus, WslMode};
use std::io::Read;
use std::net::SocketAddr;
use std::process::Command;

/// Appliance microVM manager. One executable, one backend per
/// platform (Virtualization.framework / KVM / WSL2), one guest
/// contract. See docs/microvm.md in the repo for the architecture.
#[derive(Parser)]
#[command(name = "appliance-vm", version, about)]
struct Cli {
    #[command(subcommand)]
    command: Cmd,
}

const DEFAULT_VM: &str = "appliance";
const DEFAULT_RUNTIME_VM: &str = "appliance-runtime";

#[derive(Subcommand)]
enum Cmd {
    /// Probe whether this machine can run microVMs. With --vm-checks,
    /// run runtime checks against a VM instead (clock skew, guest
    /// api-server reachability) and print a JSON findings report.
    Doctor {
        /// VM to run runtime checks against (JSON report on stdout).
        #[arg(long, value_name = "VM")]
        vm_checks: Option<String>,
        /// Print the named VM's guest api-server log tail, scrubbed of
        /// secret-shaped tokens — the support-bundle feed.
        #[arg(long, value_name = "VM", conflicts_with = "vm_checks")]
        apiserver_log: Option<String>,
        /// Byte budget for --apiserver-log.
        #[arg(long, default_value_t = 512 * 1024)]
        tail_bytes: usize,
        /// Emit JSON (the default for --vm-checks; opts the plain
        /// backend probe into a machine-readable verdict too).
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    /// Show what this engine can do on this system. Starts nothing and
    /// changes nothing. docs/capabilities.md says what each name means.
    Capabilities {
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    /// List all defined VMs with their ports and running state (JSON).
    List,
    /// Create (or update) a VM definition and its data disk.
    Create {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
        #[arg(long, help = "Virtual CPUs [default: 2]")]
        cpus: Option<usize>,
        #[arg(long, help = "Guest memory in MiB [default: 4096]")]
        memory: Option<u64>,
        #[arg(long, help = "Data disk size in GiB [default: 10]")]
        disk: Option<u64>,
        /// Provision this VM as a development environment (dev toolchain
        /// + persistent /persist/workspace you shell into).
        #[arg(long, default_value_t = false)]
        dev: bool,
        /// Share a host folder into the guest over VirtioFS, mounted at
        /// /persist/workspace (implies --dev).
        #[arg(long)]
        mount: Option<String>,
        /// Provision an in-guest Docker engine (dockerd) alongside k3s.
        #[arg(long, default_value_t = false)]
        docker: bool,
        /// Provision this VM as an agent-only sandbox (no k3s; gate on the
        /// agent runtime). Implies --dev.
        #[arg(long, default_value_t = false)]
        agent_only: bool,
        /// Create the fixed core-only pooled Appliance Runtime profile.
        #[arg(long, default_value_t = false, conflicts_with_all = ["dev", "mount", "docker"])]
        runtime: bool,
    },
    /// Start a VM in the background (creates it with defaults first if needed).
    Start {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
    },
    /// Start the VM and wait until its platform is actually ready:
    /// the core vsock shell by default, or the full lazy platform with
    /// --cluster.
    Up {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
        /// Seconds to wait for readiness before giving up. Readiness now
        /// covers the whole platform (not just the kubernetes endpoint),
        /// so the budget carries what used to be the CLI's serial waits.
        #[arg(long, default_value_t = 900)]
        timeout: u64,
        /// Virtual CPUs (persisted; defaults to the VM's current value,
        /// or 2 for a new VM). Takes effect on the next boot.
        #[arg(long)]
        cpus: Option<usize>,
        /// Guest memory in MiB (persisted; defaults to the VM's current
        /// value, or 4096 for a new VM). Takes effect on the next boot.
        #[arg(long)]
        memory: Option<u64>,
        /// Provision this VM as a development environment (persisted):
        /// installs a dev toolchain and a persistent /persist/workspace
        /// you shell into. Takes effect on the next boot; never silently
        /// turned back off.
        #[arg(long, default_value_t = false)]
        dev: bool,
        /// Share a host folder into the guest over VirtioFS, mounted at
        /// /persist/workspace ("edit on the host, run in the VM").
        /// Implies --dev. Persisted; applies on the next boot.
        #[arg(long)]
        mount: Option<String>,
        /// Stop sharing a previously-set host folder; the workspace
        /// reverts to the data disk on the next boot.
        #[arg(long, default_value_t = false)]
        no_mount: bool,
        /// Provision an in-guest Docker engine (dockerd) alongside k3s, so
        /// the VM can build and run containers / compose / devcontainers.
        /// Persisted; applies on the next boot; never silently turned off.
        #[arg(long, default_value_t = false)]
        docker: bool,
        /// Provision the lazy k3s/BuildKit/registry/api-server layer.
        /// Persisted one-way; promoting a running core VM performs a
        /// full stop/re-up so current boot media is rebuilt.
        #[arg(long, default_value_t = false, conflicts_with = "agent_only")]
        cluster: bool,
        /// Provision this VM as an agent-only sandbox: skip the k3s control
        /// plane entirely and gate readiness on the agent runtime (the
        /// vsock shell + Node) instead of kubeconfig. Implies --dev (the
        /// handoff waits on the dev toolchain's .dev-ready). Persisted;
        /// one-way, applies on the next boot; never silently turned off.
        #[arg(long, default_value_t = false)]
        agent_only: bool,
        /// Reconcile the fixed pooled Runtime profile: agent-only core
        /// readiness with no dev, Docker, or cluster layer.
        #[arg(long, default_value_t = false, conflicts_with_all = ["dev", "mount", "docker", "cluster"])]
        runtime: bool,
        /// Fail (exit non-zero) if the whole bring-up takes longer than
        /// this many seconds, even when it eventually succeeds. A
        /// regression tripwire for CI / perf work — readiness itself is
        /// unaffected.
        #[arg(long)]
        time_budget: Option<u64>,
        /// Release signing keyId pinned by the invoking CLI. Hidden because
        /// operators must not source this from release metadata themselves.
        #[arg(long, hide = true, default_value = "")]
        release_key_id: String,
    },
    /// Host a VM in the foreground until it stops. Used internally by
    /// `start`; handy directly when debugging a guest boot.
    Run {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
    },
    /// Gracefully stop a running VM.
    Stop {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
    },
    /// Report VM state as JSON.
    Status {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
    },
    /// Print per-phase timings from the last boot's bring-up history.
    Timings {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
    },
    /// Open an interactive shell in the guest over vsock (no SSH, no
    /// k3s) — or run a single command with `-- <cmd>`. Lands as the
    /// non-root `appliance` user; `--root` lands a root shell.
    Shell {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
        /// Land a root shell instead of dropping to the `appliance` user.
        #[arg(long, default_value_t = false)]
        root: bool,
        /// Attach to (or create) a reattachable named session `<id>`
        /// (tmux): it survives this client disconnecting and a desktop
        /// restart while the VM runs. Interactive only — ignored when a
        /// trailing command is given.
        #[arg(long, short = 's')]
        session: Option<String>,
        /// Print the command's output only once it has ended well, and give
        /// it up after this many seconds. For the CLI: an error says nothing
        /// of the output, which can have secrets in it.
        #[arg(long, hide = true, value_name = "SECONDS", requires_all = ["root", "command"], conflicts_with = "session")]
        within: Option<u64>,
        /// Command to run instead of an interactive shell.
        #[arg(trailing_var_arg = true)]
        command: Vec<String>,
    },
    /// List or kill reattachable shell sessions (tmux) inside the VM.
    Sessions {
        #[command(subcommand)]
        action: SessionsCmd,
    },
    /// Serve every VM's address on port 80 (`http://<vm>.appliance.localhost`).
    /// Running VMs start it by themselves.
    #[cfg(target_os = "macos")]
    #[command(hide = true)]
    Gateway,
    /// Show the dev servers mirrored to this computer's localhost (JSON),
    /// or turn mirroring on or off for a development VM.
    Ports {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
        /// Mirror this VM's dev-server ports to localhost. Persisted;
        /// takes effect right away on a running VM.
        #[arg(long, default_value_t = false, conflicts_with = "off")]
        on: bool,
        /// Stop mirroring.
        #[arg(long, default_value_t = false)]
        off: bool,
        /// The port to open at the VM's address without a port number,
        /// `http://<vm>.appliance.localhost`. Persisted.
        #[arg(long, value_name = "PORT")]
        web: Option<u16>,
    },
    /// Print the VM's console log (boot log, kernel messages).
    Console {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
        /// Follow the log as it grows.
        #[arg(long, short = 'f', default_value_t = false)]
        follow: bool,
    },
    /// Delete a VM definition, its disk, and logs.
    Delete {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
        /// Delete nothing. Print what goes with the VM besides the system that
        /// it uses, for the question before that, or nothing.
        #[arg(long, default_value_t = false)]
        what: bool,
        /// What `--what` printed when the person agreed. If it is something else
        /// by now, nothing is deleted.
        #[arg(long, conflicts_with = "what", allow_hyphen_values = true)]
        told: Option<String>,
    },
    /// Move a stopped VM on Windows to the current Alpine: a new system beside
    /// the one it has, with a copy of its data. The old one stays until it is
    /// deleted.
    Upgrade {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
        /// Go on without the question. It is not an agreement to do without a
        /// package: see --without.
        #[arg(long, default_value_t = false)]
        yes: bool,
        /// Go on without this package that was added to the VM. Once for each.
        #[arg(long, value_name = "PACKAGE", conflicts_with_all = ["back", "delete_old"])]
        without: Vec<String>,
        /// Use the system that the VM had before, with its data of then.
        #[arg(long, default_value_t = false, conflicts_with = "delete_old")]
        back: bool,
        /// Delete the system that the VM does not use.
        #[arg(long, default_value_t = false)]
        delete_old: bool,
    },
    /// Push the host's wall-clock time into a running guest, once. The
    /// resident clock-sync keeps drift down while the VM runs; this is
    /// the on-demand recovery when a client still sees clock-skew 401s
    /// (e.g. after host sleep/resume).
    SyncClock {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
    },
    /// Transfer an offline-verified release and wait for promote/rollback.
    #[command(hide = true)]
    ControlPlaneUpdate {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
        #[arg(long)]
        stage: std::path::PathBuf,
        #[arg(long)]
        binary_sha256: String,
        #[arg(long)]
        binary_size: u64,
        #[arg(long)]
        console_sha256: String,
        #[arg(long)]
        console_size: u64,
    },
    /// Probe MV1 launcher capability.
    #[command(hide = true)]
    ControlPlaneCapability {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
    },
    /// Control the VM's outbound traffic (egress proxy + policy).
    Egress {
        #[command(subcommand)]
        action: EgressCmd,
    },
    /// Load or inspect one app-scoped runtime policy context.
    RuntimePolicy {
        #[command(subcommand)]
        action: RuntimePolicyCmd,
    },
    /// Manage per-host credential capture/injection (apiKeyHelper).
    Creds {
        #[command(subcommand)]
        action: CredsCmd,
    },
    /// Host↔guest lifecycle RPC for pooled packaged applications.
    Runtime {
        #[command(subcommand)]
        action: RuntimeCmd,
    },
}

#[derive(Subcommand)]
enum RuntimeCmd {
    /// Reconcile a validated app's boot-time share and published ports.
    Prepare { name: String, plan: String },
    /// Start one app through the guest Runtime supervisor.
    Start { name: String, plan: String },
    Stop { name: String, app: String },
    /// Delete a stopped app's stored data.
    DeleteData { name: String, app: String },
    Status { name: String, app: String },
    Logs {
        name: String,
        app: String,
        #[arg(default_value_t = 0)]
        offset: u64,
        #[arg(long)]
        service: Option<String>,
    },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimePlan {
    app_id: String,
    version: String,
    principal_ip: String,
    uid: u32,
    share: RuntimePlanShare,
    #[serde(flatten)]
    workload: RuntimePlanWorkload,
    ports: Vec<RuntimePlanPort>,
    resources: RuntimePlanResources,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    mounts: Vec<RuntimeVolumeMount>,
}

/// Storage of the app's own that outlives its container. `name` is the
/// one the user approved: `data`, or `<service>.data` in a compound app.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeVolumeMount {
    name: String,
    guest: String,
    read_only: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", rename_all_fields = "camelCase")]
enum RuntimePlanWorkload {
    Container {
        image_path: String,
        env: std::collections::BTreeMap<String, String>,
    },
    Binary {
        target: RuntimeBinaryTarget,
    },
    Compound {
        services: Vec<RuntimeServicePlan>,
    },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeServicePlan {
    name: String,
    path: Vec<String>,
    isolation: String,
    depends_on: Vec<String>,
    required: bool,
    health: Option<RuntimeServiceHealth>,
    restart: RuntimeServiceRestart,
    ports: Vec<RuntimeServicePort>,
    resources: RuntimePlanResources,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    mounts: Vec<RuntimeVolumeMount>,
    #[serde(flatten)]
    workload: RuntimeServiceWorkload,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", rename_all_fields = "camelCase")]
enum RuntimeServiceWorkload {
    Container {
        image_path: String,
        env: std::collections::BTreeMap<String, String>,
    },
    Binary {
        target: RuntimeBinaryTarget,
    },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", rename_all_fields = "camelCase")]
enum RuntimeServiceHealth {
    Http {
        port: u16,
        path: String,
        interval_seconds: u16,
        timeout_seconds: u16,
        failure_threshold: u8,
    },
    Tcp {
        port: u16,
        interval_seconds: u16,
        timeout_seconds: u16,
        failure_threshold: u8,
    },
    Exec {
        command: Vec<String>,
        interval_seconds: u16,
        timeout_seconds: u16,
        failure_threshold: u8,
    },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeServiceRestart {
    policy: String,
    max_attempts: u16,
    backoff_seconds: u16,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeServicePort {
    name: String,
    guest: u16,
    protocol: String,
    primary: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeBinaryTarget {
    path: String,
    entrypoint: String,
    args: Vec<String>,
    env: std::collections::BTreeMap<String, String>,
    cwd: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimePlanShare {
    tag: String,
    host_path: String,
    read_only: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimePlanPort {
    name: String,
    host: u16,
    guest: u16,
    relay: u16,
    target: String,
    protocol: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimePlanResources {
    cpus: usize,
    memory_mib: u64,
    disk_gib: u64,
    pids: u32,
}

#[derive(Subcommand)]
enum RuntimePolicyCmd {
    /// Validate effective-policy JSON from stdin and atomically install it.
    Set { vm: String, principal: String },
    /// Print the installed effective policy for a principal.
    Get { vm: String, principal: String },
    /// Remove an app's installed policy and revoke its proxy credential.
    Remove { vm: String, principal: String },
}

#[derive(Subcommand)]
enum SessionsCmd {
    /// List the VM's reattachable shell sessions as JSON.
    List {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
        /// List root sessions (the separate root-owned tmux socket) instead
        /// of the default non-root `appliance` sessions. Root sessions are
        /// the ones created with `vm shell --root --session <id>`.
        #[arg(long, default_value_t = false)]
        root: bool,
    },
    /// Kill a reattachable shell session by id.
    Kill {
        /// Session id (as shown by `sessions list`).
        id: String,
        #[arg(long, default_value = DEFAULT_VM)]
        name: String,
        /// Kill a root session (the separate root-owned tmux socket) instead
        /// of a default non-root `appliance` session.
        #[arg(long, default_value_t = false)]
        root: bool,
    },
}

#[derive(Subcommand)]
enum CredsCmd {
    /// Print credential rules + stored secrets (masked) as JSON.
    List {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
    },
    /// Add or update a per-host credential rule.
    Add {
        /// Host suffix (e.g. api.openai.com).
        host: String,
        #[arg(long, default_value = DEFAULT_VM)]
        name: String,
        /// Capture the credential header off requests into the store.
        #[arg(long, default_value_t = false)]
        capture: bool,
        /// Inject the credential header onto outbound requests.
        #[arg(long, default_value_t = false)]
        inject: bool,
        /// Header to capture/inject (default: authorization).
        #[arg(long)]
        header: Option<String>,
        /// Command whose stdout is the credential to inject (apiKeyHelper).
        #[arg(long)]
        helper: Option<String>,
    },
    /// Remove a host's credential rule.
    Rm {
        host: String,
        #[arg(long, default_value = DEFAULT_VM)]
        name: String,
    },
    /// Manually store a secret for a host (e.g. paste an API key).
    Set {
        host: String,
        value: String,
        #[arg(long, default_value = DEFAULT_VM)]
        name: String,
        #[arg(long)]
        header: Option<String>,
    },
    /// Forget all stored secrets (rules are kept).
    Forget {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
    },
}

#[derive(Subcommand)]
enum EgressCmd {
    /// Run the egress proxy in the foreground until killed.
    Proxy {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
        /// Address to listen on (host:port).
        #[arg(long)]
        addr: Option<String>,
        /// Log every allow/deny decision to stderr.
        #[arg(long, default_value_t = false)]
        log: bool,
    },
    /// Print the VM's current egress policy as JSON. For a Netstack VM
    /// this is the EFFECTIVE policy enforced at the boundary (default-Deny
    /// plus the baked allowlist plus your rules), not the permissive
    /// persisted default. A NAT VM prints its persisted policy unchanged.
    Policy {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
    },
    /// Show the EFFECTIVE egress policy as a readable report —
    /// distinguishing the baked allowlist, your allow rules, and your
    /// deny rules. For a Netstack VM the default is Deny (host-enforced)
    /// even though the persisted file keeps the serde-default allow.
    List {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
    },
    /// Read or set the WSL Runtime egress posture (strict | cooperative).
    WslMode {
        mode: Option<String>,
        #[arg(long, default_value = DEFAULT_RUNTIME_VM)]
        name: String,
    },
    /// Show blocked egress attempts (host + count + last-seen) and the
    /// exact `egress allow` command to permit each — the blocked→allow
    /// loop that turns an opaque "it hung" into a one-line fix.
    Denied {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
        /// Most-recent traffic events to scan for denials.
        #[arg(long, default_value_t = 1000)]
        tail: usize,
    },
    /// Set the default action when no rule matches (allow | deny).
    Default {
        action: String,
        #[arg(long, default_value = DEFAULT_VM)]
        name: String,
    },
    /// Add an allow rule (host suffix, e.g. github.com).
    Allow {
        host: String,
        #[arg(long, default_value = DEFAULT_VM)]
        name: String,
    },
    /// Add a deny rule (host suffix). Deny wins over allow.
    Deny {
        host: String,
        #[arg(long, default_value = DEFAULT_VM)]
        name: String,
    },
    /// Remove a single operator allow/deny rule for an exact host — the
    /// per-rule counterpart of `reset` (which nukes every rule).
    /// Incremental: load → drop this exact host from both lists → save.
    Remove {
        host: String,
        #[arg(long, default_value = DEFAULT_VM)]
        name: String,
    },
    /// Clear all rules and reset to the permissive default.
    Reset {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
    },
    /// Print the path to the VM's egress CA cert (generating it on
    /// first use). Inject this into the guest trust store to let the
    /// proxy intercept TLS.
    Ca {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
    },
    /// Enable or disable TLS interception (MITM) on allowed HTTPS.
    Mitm {
        /// on | off
        state: String,
        #[arg(long, default_value = DEFAULT_VM)]
        name: String,
    },
    /// Print the proxy URL guest workloads should use (and the CA path
    /// when interception is on) — the values to inject as HTTPS_PROXY
    /// + trusted CA so the VM's egress flows through the proxy.
    Gateway {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
    },
    /// Publish the current policy into the cluster (the api-server
    /// reads it to inject proxy + CA into workloads). Runs
    /// automatically after policy changes and on `vm up`.
    Sync {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
    },
    /// Print recorded egress traffic (one JSON event per line / array)
    /// — the live feed the desktop traffic view consumes.
    Log {
        #[arg(default_value = DEFAULT_VM)]
        name: String,
        /// Maximum number of most-recent events to print.
        #[arg(long, default_value_t = 200)]
        tail: usize,
        /// Forget all recorded traffic instead of printing.
        #[arg(long, default_value_t = false)]
        clear: bool,
    },
}

fn main() {
    if let Err(err) = run() {
        eprintln!("error: {err:#}");
        std::process::exit(1);
    }
}

fn run_control_plane_update(
    name: &str,
    stage: &std::path::Path,
    binary_sha256: &str,
    binary_size: u64,
    console_sha256: &str,
    console_size: u64,
) -> Result<()> {
    if store::read_live_pid(name).is_none() {
        bail!("VM '{name}' is not running");
    }
    let files = [
        ("binary", stage.join("appliance-api-server"), binary_sha256.to_string(), binary_size),
        ("console", stage.join("appliance-console.tar.gz"), console_sha256.to_string(), console_size),
        ("checksums", stage.join("appliance-api-server.sha256"), String::new(), 0),
        ("properties", stage.join("control-plane-release.properties"), String::new(), 0),
        ("payload", stage.join("control-plane-release.json"), String::new(), 0),
        ("envelope", stage.join("control-plane-release.sig.json"), String::new(), 0),
    ];
    let files: Vec<(&str, std::path::PathBuf, String, u64)> = files
        .into_iter()
        .map(|(slot, path, sha, size)| {
            if sha.is_empty() {
                let (sha, size) = control_plane::artifact_identity(&path)?;
                Ok((slot, path, sha, size))
            } else {
                Ok((slot, path, sha, size))
            }
        })
        .collect::<Result<_>>()?;

    #[cfg(target_os = "macos")]
    {
        let socket = VmPaths::for_name(name).artifact_sock();
        for (slot, path, sha, size) in &files {
            control_plane::send_artifact(&socket, slot, path, sha, *size)?;
        }
    }
    #[cfg(windows)]
    backend::wsl::stream_control_plane_update(name, &files)?;
    #[cfg(not(any(target_os = "macos", windows)))]
    bail!("control-plane update transport is unsupported on this platform");

    let (code, output) = shell::run_captured(
        name,
        "/usr/local/bin/appliance-control-plane-update",
        true,
    )?;
    let outcome = output
        .lines()
        .find(|line| {
            line.starts_with("success ")
                || line.starts_with("rollback ")
                || line.starts_with("already at ")
        })
        .map(str::trim)
        .unwrap_or_else(|| output.trim());
    if code != 0 || !(outcome.starts_with("success ") || outcome.starts_with("already at ")) {
        bail!("guest control-plane update failed: {outcome}");
    }
    println!("{outcome}");
    Ok(())
}

/// What a command does to a VM's settings and files on this computer.
#[derive(Debug, PartialEq, Eq)]
enum Change<'a> {
    /// Nothing, or it only asks for something in a VM that runs.
    No,
    /// It writes some of this VM. While the VM is upgraded it refuses.
    Of(&'a str),
    /// It holds the VM itself, at the right moment.
    Own,
}

/// Every command is named here, so that a new one cannot be forgotten.
fn change(command: &Cmd) -> Change<'_> {
    match command {
        Cmd::Create { name, .. } | Cmd::Start { name } | Cmd::Up { name, .. } | Cmd::ControlPlaneUpdate { name, .. } => {
            Change::Of(name)
        }
        Cmd::Run { .. } | Cmd::Delete { .. } | Cmd::Upgrade { .. } => Change::Own,
        // To stop is right also while the upgrade tries its new system: that fails then.
        Cmd::Stop { .. } => Change::No,
        // These reach into the VM through `shell` or `system_of`, which refuse.
        Cmd::Shell { .. } | Cmd::SyncClock { .. } | Cmd::ControlPlaneCapability { .. } => Change::No,
        Cmd::Sessions { action: SessionsCmd::List { .. } | SessionsCmd::Kill { .. } } => Change::No,
        Cmd::Doctor { .. }
        | Cmd::Capabilities { .. }
        | Cmd::List
        | Cmd::Status { .. }
        | Cmd::Timings { .. }
        | Cmd::Console { .. } => Change::No,
        #[cfg(target_os = "macos")]
        Cmd::Gateway => Change::No,
        Cmd::Ports { name, on, off, web } if *on || *off || web.is_some() => Change::Of(name),
        Cmd::Ports { .. } => Change::No,
        Cmd::Egress { action } => match action {
            EgressCmd::WslMode { mode: Some(_), name }
            | EgressCmd::Default { name, .. }
            | EgressCmd::Allow { name, .. }
            | EgressCmd::Deny { name, .. }
            | EgressCmd::Remove { name, .. }
            | EgressCmd::Reset { name }
            | EgressCmd::Ca { name }
            | EgressCmd::Mitm { name, .. }
            | EgressCmd::Sync { name }
            | EgressCmd::Log { name, clear: true, .. } => Change::Of(name),
            // Until it is killed, so it looks only once. It writes a log.
            EgressCmd::Proxy { .. } => Change::Own,
            EgressCmd::Policy { .. }
            | EgressCmd::List { .. }
            | EgressCmd::WslMode { mode: None, .. }
            | EgressCmd::Denied { .. }
            | EgressCmd::Gateway { .. }
            | EgressCmd::Log { .. } => Change::No,
        },
        Cmd::RuntimePolicy { action } => match action {
            RuntimePolicyCmd::Set { vm, .. } | RuntimePolicyCmd::Remove { vm, .. } => Change::Of(vm),
            RuntimePolicyCmd::Get { .. } => Change::No,
        },
        Cmd::Creds { action } => match action {
            CredsCmd::Add { name, .. } | CredsCmd::Rm { name, .. } | CredsCmd::Set { name, .. } | CredsCmd::Forget { name } => {
                Change::Of(name)
            }
            CredsCmd::List { .. } => Change::No,
        },
        Cmd::Runtime { action } => match action {
            RuntimeCmd::Prepare { name, .. }
            | RuntimeCmd::Start { name, .. }
            | RuntimeCmd::Stop { name, .. }
            | RuntimeCmd::DeleteData { name, .. } => Change::Of(name),
            RuntimeCmd::Status { .. } | RuntimeCmd::Logs { .. } => Change::No,
        },
    }
}

fn run() -> Result<()> {
    execute(Cli::parse())
}

fn execute(cli: Cli) -> Result<()> {
    // Before anything is written, and until this command ends or lets it go.
    let held = match change(&cli.command) {
        Change::Of(name) => store::keep(name)?,
        Change::No | Change::Own => None,
    };
    let backend = backend::platform_backend();

    match cli.command {
        Cmd::Doctor { vm_checks, apiserver_log, tail_bytes, json } => {
            // Support-bundle feed: the scrubbed guest api-server log.
            if let Some(name) = apiserver_log {
                match doctor::apiserver_log_tail(&name, tail_bytes) {
                    Ok(text) => {
                        print!("{text}");
                        if !text.ends_with('\n') {
                            println!();
                        }
                        return Ok(());
                    }
                    Err(e) => bail!("apiserver log tail for '{name}': {e}"),
                }
            }
            // Runtime checks against one VM — always JSON (the CLI's
            // runtime doctor folds the findings in verbatim).
            if let Some(name) = vm_checks {
                let report = doctor::run_vm_checks(&name);
                println!("{}", serde_json::to_string_pretty(&report)?);
                return Ok(());
            }
            // Legacy backend probe, unchanged (plus an opt-in JSON form).
            match backend.availability() {
                Ok(()) => {
                    if json {
                        println!(
                            "{}",
                            serde_json::json!({ "ok": true, "backend": backend.name() })
                        );
                    } else {
                        println!("ok: backend '{}' is available", backend.name());
                    }
                }
                Err(err) => {
                    if json {
                        println!(
                            "{}",
                            serde_json::json!({ "ok": false, "backend": backend.name(), "error": format!("{err:#}") })
                        );
                    } else {
                        println!("unavailable: {err:#}");
                    }
                    std::process::exit(1);
                }
            }
            Ok(())
        }

        Cmd::Capabilities { json } => {
            let report = capabilities::report(Platform::HERE, backend.readiness());
            if json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else {
                print!("{report}");
            }
            Ok(())
        }

        Cmd::Create {
            name,
            cpus,
            memory,
            disk,
            dev,
            mount,
            docker,
            agent_only,
            runtime,
        } => {
            reject_unsupported_sizing(Platform::HERE, cpus, memory, disk)?;
            let cpus = cpus.unwrap_or(spec::DEFAULT_CPUS);
            let memory = memory.unwrap_or(spec::DEFAULT_MEMORY_MIB);
            let disk = disk.unwrap_or(spec::DEFAULT_DISK_GIB);
            // A shared host folder only makes sense in a dev environment,
            // so --mount implies --dev. Agent-only implies --dev too: its
            // readiness handoff waits on the dev toolchain's .dev-ready.
            let dev_mount = match mount.as_deref() {
                Some(path) => Some(resolve_mount(path)?),
                None => None,
            };
            let dev = if runtime { false } else { dev || dev_mount.is_some() || agent_only };
            // Allocate a non-colliding port block so this VM can run
            // alongside others (the default VM keeps the canonical
            // 8081/6443/5052/5053; an existing VM keeps its ports).
            let (host_port, api_port, registry_port, egress_port, buildkit_port) =
                VmSpec::allocate_ports(&name)?;
            let mut spec = if runtime {
                VmSpec::runtime_defaults(&name)
            } else {
                VmSpec::defaults(&name)
            };
            spec = VmSpec {
                cpus,
                memory_mib: memory,
                disk_gib: disk,
                host_port,
                api_port,
                registry_port,
                egress_port,
                buildkit_port,
                dev,
                dev_mount,
                docker,
                agent_only: agent_only || runtime,
                runtime,
                net_link: if runtime { NetLink::Netstack } else { spec.net_link },
                ..spec
            };
            store::save_spec(&spec)?;
            store::ensure_disk(&spec)?;
            store::ensure_control_plane_disk(&spec)?;
            prefetch_boot_artifacts(&spec)?;
            println!("{}", created(Platform::HERE, &spec));
            println!("  ingress :{host_port}  kubernetes :{api_port}  registry :{registry_port}  egress :{egress_port}  buildkit :{buildkit_port}");
            Ok(())
        }

        #[cfg(windows)]
        Cmd::Upgrade { name, yes, without, back, delete_old } => {
            use backend::wsl::upgrade::{run, Action};
            let action = match (back, delete_old) {
                (true, _) => Action::Back,
                (_, true) => Action::DeleteOld,
                _ => Action::Upgrade { without },
            };
            run(&name, action, yes)
        }
        #[cfg(not(windows))]
        Cmd::Upgrade { .. } => {
            println!("Nothing to do: on this computer a VM gets the current Alpine at each start.");
            Ok(())
        }

        Cmd::Start { name } => {
            backend.availability()?;
            #[cfg(windows)]
            backend::wsl::say_of_the_other(&name, &backend::wsl::system_of(&name)?);
            let live = store::read_live_pid(&name);
            if let (Some(pid), None) = (live, why_start_failed(bringup::read(&VmPaths::for_name(&name).dir))) {
                println!("VM '{name}' is already running (pid {pid})");
                return Ok(());
            }
            // Before the settings are read, which another start can change.
            let starting = store::starting(&name)?;
            let spec = ensure_spec(&name)?;
            prefetch_boot_artifacts(&spec)?;
            // The CLI may pass the pin in the environment (it wins and is
            // stored); otherwise reuse the one stored by the last `vm up`.
            let vm_dir = VmPaths::for_name(&name).dir;
            let supplied_key = guest::pinned_release_key_id_from_env()?;
            let release_key_id = release_pin::resolve(&vm_dir, &supplied_key)?;
            release_pin::check_start(
                &name,
                &release_key_id,
                release_pin::staged_release_key_id(&spec).as_deref(),
            )?;
            release_pin::keep(&vm_dir, &supplied_key)?;

            // Only now, as all that can be refused has been. Its disks are in use until then.
            stop_failed_start(&name)?;
            if let Some(pid) = store::read_live_pid(&name) {
                println!("VM '{name}' is already running (pid {pid})");
                return Ok(());
            }
            store::host(&name)?.forget_last_start()?;
            store::ensure_disk(&spec)?;
            store::ensure_control_plane_disk(&spec)?;
            // Re-exec ourselves detached to host the VM: the hypervisor
            // session lives inside a process, so something must stay
            // resident. Spawning the same binary keeps it to one
            // executable, and gives every backend identical daemon
            // semantics.
            let mut child = spawn_host_process(
                &name,
                bringup::DEFAULT_BUDGET_SECS,
                &release_key_id,
            )?;
            println!("starting VM '{name}' (host pid {})", child.id());
            store::hand_over(held, &name, &mut child);
            store::hand_over(Some(starting), &name, &mut child);
            println!("  Next: appliance vm status{}", doctor::name_flag(&name));
            Ok(())
        }

        Cmd::Up {
            name,
            timeout,
            cpus,
            memory,
            dev,
            mount,
            no_mount,
            docker,
            cluster,
            agent_only,
            runtime,
            time_budget,
            release_key_id,
        } => {
            guest::validate_pinned_release_key_id(&release_key_id)?;
            // Before any setting is read or written, as another start does both.
            let mut starting = Some(store::starting(&name)?);
            // A supplied pin replaces the stored one (key rotation); without
            // one, `up` boots with the stored pin like `start` does.
            let vm_dir = VmPaths::for_name(&name).dir;
            let supplied_key = release_key_id;
            let release_key_id = release_pin::resolve(&vm_dir, &supplied_key)?;
            // As `start` does, and before anything is written, stopped or waited for.
            let saved = store::load_spec(&name)?.unwrap_or_else(|| VmSpec::defaults(&name));
            // A VM that runs is past its guest's gate, unless this starts it again.
            let goes_on = store::read_live_pid(&name).is_some()
                && why_start_failed(bringup::read(&vm_dir)).is_none()
                && (saved.cluster || !cluster);
            let next = VmSpec {
                cluster: saved.cluster || cluster,
                agent_only: saved.agent_only || agent_only,
                ..saved
            };
            let checked = release_pin::check_start(
                &name,
                &release_key_id,
                release_pin::staged_release_key_id(&next).as_deref(),
            );
            match checked {
                Ok(()) => release_pin::keep(&vm_dir, &supplied_key)?,
                // Nor is a key kept that the next start would be refused with.
                Err(_) if goes_on => {}
                Err(refused) => return Err(refused),
            }
            let up_started = std::time::Instant::now();
            reject_unsupported_sizing(Platform::HERE, cpus, memory, None)?;
            backend.availability()?;
            #[cfg(windows)]
            backend::wsl::say_of_the_other(&name, &backend::wsl::system_of(&name)?);
            let mut spec = ensure_spec_for_up(&name, runtime)?;
            // Persist resource overrides into the spec *before* spawning
            // the host process — `run` reads sizing from disk, and a
            // persisted spec is what makes the new sizing survive a
            // restart. A running VM keeps its current sizing until the
            // next boot, so warn rather than silently mislead.
            let resized = spec.apply_resource_overrides(cpus, memory)?;
            // `--dev` is a one-way toggle: it promotes a VM to a dev
            // environment but its absence never demotes one, mirroring
            // the "None preserves" semantics of the resource overrides.
            let was_dev = spec.dev;
            if dev {
                spec.dev = true;
            }
            // `--docker` is a one-way toggle too: it provisions dockerd but
            // its absence never deprovisions, matching --dev's semantics.
            let was_docker = spec.docker;
            if docker {
                spec.docker = true;
            }
            // `--cluster` is a one-way promotion like `--docker`, but it
            // must take effect immediately through a full re-up: the
            // current CLI's staged api-server is part of boot media and
            // must never be injected into a running guest.
            let was_cluster = spec.cluster;
            if cluster {
                if spec.agent_only {
                    bail!("an agent-only VM cannot be promoted to --cluster");
                }
                spec.cluster = true;
            }
            // `--agent-only` is a one-way toggle as well, and it carries the
            // invariant `agent_only ⟹ dev`: the agent-handoff readiness gate
            // waits on the dev toolchain's .dev-ready, so force dev on too.
            let was_agent_only = spec.agent_only;
            if runtime {
                if spec.cluster || spec.dev || spec.docker || spec.dev_mount.is_some() {
                    bail!("the Runtime profile cannot reuse a dev, Docker, mounted-workspace, or cluster VM");
                }
                use_runtime_profile(&mut spec);
            } else if agent_only {
                spec.agent_only = true;
                spec.dev = true;
            }
            // Mount override: --no-mount stops sharing; --mount sets or
            // replaces the shared host folder (and implies a dev env).
            let mount_changed = if no_mount {
                spec.dev_mount.take().is_some()
            } else if let Some(path) = mount.as_deref() {
                let abs = resolve_mount(path)?;
                let changed = spec.dev_mount.as_deref() != Some(abs.as_str());
                spec.dev_mount = Some(abs);
                spec.dev = true;
                changed
            } else {
                false
            };
            let dev_enabled = spec.dev && !was_dev;
            let docker_enabled = spec.docker && !was_docker;
            let cluster_enabled = spec.cluster && !was_cluster;
            let agent_only_enabled = spec.agent_only && !was_agent_only;
            let runtime_enabled = runtime && spec.runtime;
            let changed = resized || dev_enabled || mount_changed || docker_enabled || cluster_enabled || agent_only_enabled || runtime_enabled;
            if changed {
                save_changed(&name, &spec, cluster_enabled, |pid| stop_and_wait(&name, pid))?;
            }
            // Only now, as all that can be refused has been: its shell may still work.
            stop_failed_start(&name)?;
            if changed && store::read_live_pid(&name).is_some() {
                if resized {
                    println!(
                        "note: VM '{name}' is already running — new sizing ({} cpus, {} MiB) applies on its next boot",
                        spec.cpus, spec.memory_mib
                    );
                }
                if dev_enabled {
                    println!(
                        "note: VM '{name}' is already running — dev provisioning applies on its next boot"
                    );
                }
                if docker_enabled {
                    println!(
                        "note: VM '{name}' is already running — docker provisioning applies on its next boot"
                    );
                }
                if agent_only_enabled {
                    println!(
                        "note: VM '{name}' is already running — agent-only mode applies on its next boot"
                    );
                }
                if mount_changed {
                    println!(
                        "note: VM '{name}' is already running — the shared folder applies on its next boot"
                    );
                }
            }
            let paths = VmPaths::for_name(&name);
            // The readiness marker `up` polls on is spec-keyed: an
            // agent-only VM has no k3s kubeconfig — it answers with the
            // agent-ready sentinel marker instead.
            let ready_marker = if spec.agent_only && spec.dev {
                paths.agent_ready()
            } else if spec.cluster {
                paths.kubeconfig()
            } else {
                paths.core_ready()
            };
            let already_running = store::read_live_pid(&name).is_some();
            let mut started = None;
            if !already_running {
                store::host(&name)?.forget_last_start()?;
                let mut child = spawn_host_process(&name, timeout, &release_key_id)?;
                println!("starting VM '{name}' (host pid {})", child.id());
                store::hand_over(held, &name, &mut child);
                store::wait_for_host(&name, &mut child)?;
                started = Some(child);
            } else {
                drop(held);
                starting = None;
            }

            // The resident host process publishes its bring-up phase as it
            // goes (boot media → booting → network → k3s → ingress → ready)
            // and writes kubeconfig.yaml as soon as the cluster answers —
            // deliberately BEFORE the last-mile registry/ingress waits, so a
            // last-mile failure still leaves kubectl usable for debugging.
            // Readiness is therefore the marker file AND the terminal Ready
            // phase (`up_bringup_ready`), with Failed checked FIRST each
            // poll: the marker alone no longer implies success.
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(timeout);
            println!("bringing up VM '{name}'…");
            // The spawned host process needs a beat to write its
            // pidfile — only treat "no live pid" as fatal after the
            // grace period, or `up` races its own child.
            let liveness_grace = std::time::Instant::now() + std::time::Duration::from_secs(10);
            let mut shown: Option<(bringup::Phase, Option<String>)> = None;
            loop {
                // From here on the others see that it runs.
                if starting.is_some() && store::read_live_pid(&name).is_some() {
                    starting = None;
                }
                let b = bringup::read(&paths.dir);
                if let Some(b) = &b {
                    // Reflect the current phase: a new stage OR a new detail
                    // (the Ingress sub-steps reuse one phase) starts a fresh
                    // line; staying put appends dots so progress is visible.
                    let key = (b.phase, b.detail.clone());
                    if shown.as_ref() != Some(&key) {
                        if shown.is_some() {
                            println!();
                        }
                        let detail = b
                            .detail
                            .as_deref()
                            .map(|d| format!(" ({d})"))
                            .unwrap_or_default();
                        print!("  {}{}", b.phase.label(), detail);
                        std::io::Write::flush(&mut std::io::stdout())?;
                        shown = Some(key);
                    }
                    // Failed BEFORE the readiness break: a failed last mile
                    // leaves kubeconfig.yaml on disk by design, so the error
                    // must win over any marker.
                    if b.phase == bringup::Phase::Failed {
                        println!();
                        bail!(
                            "VM '{name}' did not start: {}\n{}",
                            b.detail.as_deref().unwrap_or("it did not say why."),
                            after_failed_start(&name),
                        );
                    }
                }
                if up_bringup_ready(b.as_ref().map(|b| b.phase), ready_marker.exists()) {
                    break;
                }
                // It writes its pidfile only when it has all that a start needs.
                let on_its_way = started.as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(None)));
                if std::time::Instant::now() > liveness_grace && !on_its_way && store::read_live_pid(&name).is_none() {
                    println!();
                    bail!(
                        "VM '{name}' stopped while it was starting.\n{}\nDetails, the end of its log:\n{}",
                        after_failed_start(&name),
                        tail_of(&paths.host_log(), 8)
                    );
                }
                if std::time::Instant::now() >= deadline {
                    println!();
                    let stuck = shown
                        .as_ref()
                        .map(|(p, d)| match d {
                            Some(d) => format!("{} ({d})", p.label()),
                            None => p.label().to_string(),
                        })
                        .unwrap_or_else(|| "starting".to_string());
                    let flag = doctor::name_flag(&name);
                    bail!(
                        "VM '{name}' is not ready after {timeout}s. It is still starting, at this step: {stuck}.\n\
                         A first start downloads a lot, so a slow connection can be the reason.\n\
                         Next: appliance vm status{flag}, which says when it is ready. To see what it does: appliance vm console{flag} -f\n\
                         Details, the end of its log:\n{}",
                        tail_of(&paths.host_log(), 8)
                    );
                }
                print!(".");
                std::io::Write::flush(&mut std::io::stdout())?;
                std::thread::sleep(std::time::Duration::from_secs(2));
            }
            println!();
            #[cfg(windows)]
            login_gate::recheck(
                &name,
                already_running,
                deadline.saturating_duration_since(std::time::Instant::now()),
                |limit| shell::try_login(&name, &login_gate::probe(None), limit),
            )
            .map_err(anyhow::Error::msg)?;
            // Regression tripwire: readiness was reached, but did it fit
            // the budget? Checked on BOTH readiness shapes (k3s and
            // agent-only); failures already exit non-zero above.
            let check_time_budget = |budget: Option<u64>| -> Result<()> {
                let Some(budget) = budget else { return Ok(()) };
                let elapsed = up_started.elapsed().as_secs_f64();
                if elapsed > budget as f64 {
                    bail!(
                        "VM '{name}' is up, but bring-up took {elapsed:.1}s — over the --time-budget of {budget}s.\nSee `appliance-vm timings {name}` for the per-phase breakdown."
                    );
                }
                println!("  bring-up:    {elapsed:.1}s (within the {budget}s budget)");
                Ok(())
            };
            if spec.runtime {
                println!("VM '{name}' is up (pooled runtime core-ready)");
                println!("  runtime supervisor: containerd + vsock control ready");
                println!("  shell: appliance-vm shell {name} --root");
                check_time_budget(time_budget)?;
                return Ok(());
            }
            if spec.agent_only {
                // No k3s API to confirm — readiness is the agent runtime,
                // already proven by the agent-ready marker above. Reach the
                // guest over the k3s-independent vsock shell.
                println!("VM '{name}' is up (agent-only)");
                println!("  agent runtime: node + vsock shell ready");
                println!("  shell: appliance vm shell{}", doctor::name_flag(&name));
                check_time_budget(time_budget)?;
                return Ok(());
            }
            if !spec.cluster {
                println!("VM '{name}' is up (core sandbox ready)");
                println!("  shell: appliance vm shell{}", doctor::name_flag(&name));
                println!("  cluster: lazy (run again with --cluster, or deploy with the Appliance CLI)");
                check_time_budget(time_budget)?;
                return Ok(());
            }
            net::wait_tcp(
                std::net::SocketAddr::from(([127, 0, 0, 1], spec.api_port)),
                std::time::Duration::from_secs(60),
            )?;
            println!("VM '{name}' is up");
            println!("  kubeconfig:  {}", paths.kubeconfig().display());
            println!("  kubernetes:  https://127.0.0.1:{}", spec.api_port);
            println!("  ingress:     http://*.appliance.localhost:{}", spec.host_port);
            check_time_budget(time_budget)?;
            println!();
            println!("try: KUBECONFIG={} kubectl get nodes", paths.kubeconfig().display());
            Ok(())
        }

        Cmd::Runtime { action } => run_runtime_command(action, backend.name()),

        Cmd::ControlPlaneCapability { name } => {
            if store::read_live_pid(&name).is_none() {
                bail!("VM '{name}' is not running");
            }
            let (code, output) = shell::run_captured(
                &name,
                "cat /run/appliance/capabilities/control-plane-update-v1 2>/dev/null",
                true,
            )?;
            if code != 0 {
                bail!("VM '{name}' predates in-place control-plane update; run `appliance vm up --name {name}` to restage and reboot");
            }
            let capability = output
                .lines()
                .find(|line| line.contains("artifact-vsock=") || line.contains("transport=wsl"))
                .unwrap_or("control-plane-update-v1");
            println!("{}", capability.trim());
            Ok(())
        }

        Cmd::ControlPlaneUpdate {
            name,
            stage,
            binary_sha256,
            binary_size,
            console_sha256,
            console_size,
        } => run_control_plane_update(
            &name,
            &stage,
            &binary_sha256,
            binary_size,
            &console_sha256,
            console_size,
        ),

        Cmd::Timings { name } => {
            let paths = VmPaths::for_name(&name);
            let history = bringup::read_history(&paths.dir);
            if history.is_empty() {
                bail!(
                    "no bring-up history for VM '{name}' — it hasn't booted under this engine version yet (boot it with `appliance-vm up {name}`)"
                );
            }
            print!("{}", bringup::render_timings(&history));
            Ok(())
        }

        Cmd::Run { name } => run_host(&name, backend.as_ref(), prefetch_boot_artifacts),

        Cmd::Stop { name } => stop_host(&name, |pid| stop_and_wait(&name, pid)),

        Cmd::Status { name } => {
            let spec = store::load_spec(&name)?;
            let pid = store::read_live_pid(&name);
            let paths = VmPaths::for_name(&name);
            // Cluster readiness is gated on the host process being alive:
            // the marker file lingers on disk after a stop, so the file
            // alone would falsely report a stopped VM as "ready". The marker
            // is spec-keyed — an agent-only VM answers with agent-ready, not
            // kubeconfig.
            let ready_marker = match spec.as_ref() {
                Some(s) if s.agent_only && s.dev => paths.agent_ready(),
                Some(s) if s.cluster => paths.kubeconfig(),
                _ => paths.core_ready(),
            };
            let cluster_ready = pid.is_some() && ready_marker.exists();
            let core_ready = pid.is_some() && paths.core_ready().exists();
            let bringup = if pid.is_some() { bringup::read(&paths.dir) } else { None };
            #[cfg(windows)]
            let (systems, missing) = backend::wsl::systems(&name).map_or((None, None), |(all, missing)| (Some(all), missing));
            #[cfg(not(windows))]
            let (systems, missing) = (None, None);
            #[cfg(windows)]
            let also_deleted = backend::wsl::also_deleted(&name);
            #[cfg(not(windows))]
            let also_deleted = None;
            let status = VmStatus {
                name: name.clone(),
                exists: spec.is_some(),
                running: pid.is_some(),
                pid,
                backend: backend.name(),
                cluster_ready,
                core_ready,
                cluster: spec.as_ref().map(|s| s.cluster).unwrap_or(false),
                phase: bringup.as_ref().map(|b| b.phase),
                phase_detail: bringup.and_then(|b| b.detail),
                message: backend.availability().err().map(|e| format!("{e:#}")).or(missing),
                host_port: spec.as_ref().map(|s| s.host_port),
                api_port: spec.as_ref().map(|s| s.api_port),
                registry_port: spec.as_ref().map(|s| s.registry_port),
                egress_port: spec.as_ref().map(|s| s.egress_port),
                buildkit_port: spec.as_ref().map(|s| s.buildkit_port),
                dev: spec.as_ref().map(|s| s.dev).unwrap_or(false),
                systems,
                also_deleted,
            };
            println!("{}", serde_json::to_string_pretty(&status)?);
            Ok(())
        }

        Cmd::List => {
            #[derive(serde::Serialize)]
            #[serde(rename_all = "camelCase")]
            struct VmEntry {
                name: String,
                running: bool,
                /// Cluster answers (kubeconfig present) while running —
                /// lets the switcher show "starting" vs "ready" per VM.
                cluster_ready: bool,
                core_ready: bool,
                cluster: bool,
                #[serde(skip_serializing_if = "Option::is_none")]
                phase: Option<bringup::Phase>,
                #[serde(skip_serializing_if = "Option::is_none")]
                phase_detail: Option<String>,
                #[serde(skip_serializing_if = "Option::is_none")]
                pid: Option<i32>,
                host_port: u16,
                api_port: u16,
                registry_port: u16,
                egress_port: u16,
                dev: bool,
            }
            let entries: Vec<VmEntry> = store::list_specs()
                .into_iter()
                .map(|spec| {
                    let pid = store::read_live_pid(&spec.name);
                    let paths = VmPaths::for_name(&spec.name);
                    // Spec-keyed readiness marker: agent-only answers with
                    // agent-ready, k3s VMs with kubeconfig.
                    let ready_marker = if spec.agent_only && spec.dev {
                        paths.agent_ready()
                    } else if spec.cluster {
                        paths.kubeconfig()
                    } else {
                        paths.core_ready()
                    };
                    let cluster_ready = pid.is_some() && ready_marker.exists();
                    let core_ready = pid.is_some() && paths.core_ready().exists();
                    let bringup = if pid.is_some() { bringup::read(&paths.dir) } else { None };
                    VmEntry {
                        running: pid.is_some(),
                        cluster_ready,
                        core_ready,
                        cluster: spec.cluster,
                        phase: bringup.as_ref().map(|b| b.phase),
                        phase_detail: bringup.and_then(|b| b.detail),
                        pid,
                        host_port: spec.host_port,
                        api_port: spec.api_port,
                        registry_port: spec.registry_port,
                        egress_port: spec.egress_port,
                        dev: spec.dev,
                        name: spec.name,
                    }
                })
                .collect();
            println!("{}", serde_json::to_string_pretty(&entries)?);
            Ok(())
        }

        Cmd::Shell { name, command, within: Some(seconds), .. } => {
            let limit = std::time::Duration::from_secs(seconds);
            match guest_exec::run_wrapped_within(&name, &command.join(" "), limit) {
                Ok(output) => println!("{output}"),
                Err(_) => bail!("the command in the VM '{name}' failed or did not finish in time"),
            }
            Ok(())
        }

        Cmd::Shell { name, root, command, session, within: None } => {
            let cmd = (!command.is_empty()).then(|| command.join(" "));
            let code = shell::run_client(&name, cmd.as_deref(), root, session.as_deref())?;
            std::process::exit(code);
        }

        Cmd::Sessions { action } => run_sessions(action),
        #[cfg(target_os = "macos")]
        Cmd::Gateway => {
            ports::raise_file_limit();
            gateway::run()
        }

        Cmd::Ports { name, on, off, web } => run_ports(&name, on, off, web),

        Cmd::Console { name, follow } => {
            let paths = VmPaths::for_name(&name);
            let path = paths.console_log();
            if !path.exists() {
                bail!("no console log at {} — has the VM been started?", path.display());
            }
            console_follow::run(&path, follow)
        }

        Cmd::Delete { name, what, told } => {
            if what {
                #[cfg(windows)]
                if let Some(text) = backend::wsl::also_deleted(&name) {
                    println!("{text}");
                }
                return Ok(());
            }
            let _held = if cfg!(windows) { Some(store::hold(&name, store::Hold::Alone)?) } else { None };
            if let Some(pid) = store::read_live_pid(&name) {
                bail!("VM '{name}' is running (pid {pid}) — stop it first");
            }
            // Nor one that is still on its way, or whose number can't be read.
            let _host = store::host(&name)?;
            // It is held, so nobody else changes its systems from here on.
            #[cfg(windows)]
            if let Some(text) = wsl_system::not_told(&name, told.as_deref(), backend::wsl::also_deleted(&name))? {
                eprintln!("{text}");
            }
            // A VM has only one system here.
            #[cfg(not(windows))]
            let _ = told;
            // While this VM still has its port.
            let logins = profiles::vm_logins(&name);
            // Backend-owned state first (e.g. the WSL2 backend's registered
            // distro), then the on-disk VM dir.
            backend.destroy(&name)?;
            store::delete_vm_dir(&name)?;
            println!("deleted VM '{name}'");
            for (principal, result) in egress::prune_runtime_policies_for_vm(&name) {
                match result {
                    Ok(true) => println!("removed Runtime policy '{principal}'"),
                    Ok(false) => {}
                    Err(e) => eprintln!("warn: could not remove Runtime policy '{principal}': {e}"),
                }
            }
            // Prune the credential profiles this VM owned — previously
            // only the CLI's deleteVmAndProfile did this, so an
            // engine-side delete left orphan clusters behind in both
            // the CLI and the desktop (they read the same
            // ~/.appliance/profiles.json). Best-effort: a store hiccup
            // must not fail a delete that already happened.
            match logins.and_then(profiles::remove_vm_logins) {
                Ok(logins) => logins.iter().for_each(|login| println!("{login}")),
                Err(e) => eprintln!("warn: could not remove the credential profile: {e}"),
            }
            Ok(())
        }

        Cmd::SyncClock { name } => {
            fn host_epoch() -> Result<u64> {
                Ok(std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .context("host clock is before the Unix epoch")?
                    .as_secs())
            }
            // Root shell: setting the clock needs root, and the root path
            // works before the appliance user is provisioned — mirrors
            // the resident clock-sync thread (backend/vz/shell.rs).
            let (code, _out) = shell::run_captured(&name, &shell::clock_set_command(host_epoch()?), true)?;
            if code != 0 {
                bail!("clock-sync shell exited with code {code}");
            }
            // clock_set_command ends `|| true` (it is shared with the
            // resident sync loop, which must never die on a failed set),
            // so exit 0 proves nothing. This one-shot is the heal path —
            // callers clear the auth banner when it succeeds — so verify
            // by read-back: the guest clock must actually be within a few
            // seconds of the host now, or this run must fail loudly.
            let (code, out) = shell::run_captured(&name, "date -u +%s", true)?;
            if code != 0 {
                bail!("clock read-back shell exited with code {code}");
            }
            let guest = shell::parse_epoch_output(&out).ok_or_else(|| {
                anyhow::anyhow!("clock read-back returned no epoch (output: {})", out.trim())
            })?;
            let host_now = host_epoch()?;
            if guest.abs_diff(host_now) > 5 {
                bail!("clock sync did not take: guest reports {guest}, host is {host_now}");
            }
            println!("VM '{name}' clock set to host time");
            Ok(())
        }

        Cmd::Egress { action } => run_egress(action),

        Cmd::RuntimePolicy { action } => run_runtime_policy(action),

        Cmd::Creds { action } => run_creds(action),
    }
}

/// The part of the fixed Runtime profile that a VM saves for its boot.
fn use_runtime_profile(spec: &mut VmSpec) {
    spec.runtime = true;
    spec.agent_only = true;
    spec.net_link = NetLink::Netstack;
    // A VM of an older Appliance keeps the name that one knows, so that it can
    // still start the VM: `alpine::image` gives today's at each boot.
    if alpine::image(&spec.image) != images::RUNTIME_IMAGE {
        spec.image = images::RUNTIME_IMAGE.to_string();
    }
    spec.cmdline = guest::runtime_guest_cmdline();
}

fn run_runtime_command(action: RuntimeCmd, backend_name: &str) -> Result<()> {
    match action {
        RuntimeCmd::Prepare { name, plan } => {
            let plan: RuntimePlan = serde_json::from_str(&plan).context("parse runtime plan")?;
            validate_runtime_plan(&plan)?;
            if !plan.share.read_only {
                bail!("runtime payload shares must be read-only");
            }
            let host_path = std::fs::canonicalize(&plan.share.host_path)
                .with_context(|| format!("resolve runtime share {}", plan.share.host_path))?;
            if !host_path.is_dir() {
                bail!("runtime payload share '{}' is not a directory", host_path.display());
            }
            let state_root = crate::store::canonicalize_with_missing_tail(&crate::store::vm_root());
            backend::runtime_guest::validate_mount_excludes_state_dir(&host_path, &state_root)
                .context("validate runtime payload share")?;
            if backend_name == "wsl" {
                backend::runtime_guest::validate_wsl_runtime_host_path(&host_path.to_string_lossy())?;
            }

            let prior = store::load_spec(&name)?;
            let mut spec = match prior.clone() {
                Some(existing) => {
                    if !existing.runtime {
                        bail!("VM '{name}' already exists and is not an Appliance Runtime pool");
                    }
                    existing
                }
                None => {
                    let mut fresh = VmSpec::runtime_defaults(&name);
                    let ports = VmSpec::allocate_ports(&name)?;
                    fresh.host_port = ports.0;
                    fresh.api_port = ports.1;
                    fresh.registry_port = ports.2;
                    fresh.egress_port = ports.3;
                    fresh.buildkit_port = ports.4;
                    fresh
                }
            };
            // Reassert the fixed profile on every reconciliation.
            spec.cpus = spec::DEFAULT_CPUS;
            spec.memory_mib = spec::DEFAULT_MEMORY_MIB;
            spec.disk_gib = spec::DEFAULT_DISK_GIB;
            spec.dev = false;
            spec.dev_mount = None;
            spec.docker = false;
            spec.cluster = false;
            use_runtime_profile(&mut spec);

            let expected_tag = runtime_mount_tag(&plan.app_id, "payload")?;
            if plan.share.tag != expected_tag {
                bail!("runtime share tag does not match the principal/slot mount identity");
            }
            let guest_path = format!("/run/appliance/shares/{expected_tag}");
            spec.runtime_mounts.retain(|mount| mount.principal != plan.app_id && mount.is_present());
            spec.runtime_mounts.push(RuntimeMount::granted(
                &plan.app_id,
                "payload",
                &host_path.to_string_lossy(),
                &guest_path,
                false,
                false,
            )?);
            spec.runtime_mounts.sort_by(|a, b| a.principal.cmp(&b.principal));
            let planned_hosts = plan
                .ports
                .iter()
                .map(|port| port.host)
                .collect::<std::collections::HashSet<_>>();
            spec.published.retain(|published| {
                // Migrate the pre-RuntimeTarget relay record for this
                // allocation while preserving unrelated legacy forwards.
                if published.runtime_target.is_none() && planned_hosts.contains(&published.host) {
                    return false;
                }
                published
                    .runtime_target
                    .as_ref()
                    .map(|target| target.principal.as_str())
                    != Some(plan.app_id.as_str())
            });
            for port in plan.ports {
                if !(20000..=29999).contains(&port.host) {
                    bail!("runtime host port {} is outside 20000-29999", port.host);
                }
                let target: std::net::Ipv4Addr = port.target.parse().context("parse runtime principal target")?;
                let octets = target.octets();
                if octets[..3] != [192, 168, 127] || !(10..=239).contains(&octets[3]) {
                    bail!("runtime principal target must be an allocated 192.168.127.10-239 /32");
                }
                spec.published.push(PublishedPort::for_runtime(
                    port.host,
                    port.relay,
                    &plan.app_id,
                    target,
                )?);
            }
            spec.published.sort_by_key(|published| published.host);
            let restart_required = backend::runtime_guest::runtime_share_requires_restart(
                backend_name,
                store::read_live_pid(&name).is_some(),
                prior.as_ref().is_some_and(|old| old.runtime_mounts != spec.runtime_mounts),
            );
            store::save_spec(&spec)?;
            store::ensure_disk(&spec)?;
            println!(
                "{}",
                serde_json::json!({
                    "poolVm": name,
                    "restartRequired": restart_required,
                    "shareTransport": if backend_name == "wsl" { "drvfs" } else { "virtiofs" },
                    "profile": {
                        "agentOnly": true,
                        "dev": false,
                        "docker": false,
                        "cluster": false,
                        "cpus": spec.cpus,
                        "memoryMib": spec.memory_mib,
                        "netLink": if backend_name == "wsl" { "nat" } else { "netstack" }
                    }
                })
            );
            Ok(())
        }
        RuntimeCmd::Start { name, plan } => {
            let mut plan: RuntimePlan = serde_json::from_str(&plan).context("parse runtime start plan")?;
            validate_runtime_plan(&plan)?;
            normalize_runtime_service_order(&mut plan)?;
            validate_runtime_plan_against_spec(&name, &mut plan, backend_name)?;
            ensure_runtime_running(&name)?;
            let credential_issued = inject_authenticated_runtime_proxy_environment(
                &name,
                &mut plan,
                backend_name,
            )?;
            let mut bound = Vec::new();
            for port in &plan.ports {
                if let Err(error) = runtime_forward_request(
                    &name,
                    "bind",
                    port.host,
                    netstack::GUEST_IP,
                    port.relay,
                ) {
                    for (host, target, guest) in bound {
                        let _ = runtime_forward_request(&name, "unbind", host, target, guest);
                    }
                    if credential_issued {
                        let _ = egress::revoke_runtime_proxy_credential(&name, &plan.app_id);
                    }
                    return Err(error);
                }
                bound.push((port.host, netstack::GUEST_IP, port.relay));
            }
            let request = serde_json::json!({ "action": "start", "appId": plan.app_id, "plan": plan });
            let response = match guest_exec::runtime_request(&name, &request.to_string()) {
                Ok(response) => response,
                Err(error) => {
                    for port in &plan.ports {
                        let _ = runtime_forward_request(
                            &name,
                            "unbind",
                            port.host,
                            netstack::GUEST_IP,
                            port.relay,
                        );
                    }
                    if credential_issued {
                        let _ = egress::revoke_runtime_proxy_credential(&name, &plan.app_id);
                    }
                    return Err(anyhow::anyhow!("runtime start RPC: {error}"));
                }
            };
            let started = serde_json::from_str::<serde_json::Value>(&response)
                .ok()
                .and_then(|value| value.get("state").and_then(serde_json::Value::as_str).map(str::to_owned))
                .is_some_and(|state| matches!(state.as_str(), "running" | "degraded"));
            if !started {
                for port in &plan.ports {
                    let _ = runtime_forward_request(
                        &name,
                        "unbind",
                        port.host,
                        netstack::GUEST_IP,
                        port.relay,
                    );
                }
                if credential_issued {
                    let _ = egress::revoke_runtime_proxy_credential(&name, &plan.app_id);
                }
            }
            println!("{response}");
            Ok(())
        }
        RuntimeCmd::Stop { name, app } => runtime_stop_request(&name, &app),
        RuntimeCmd::DeleteData { name, app } => {
            let response = runtime_lifecycle_request(&name, &app, "delete-data")?;
            println!("{response}");
            Ok(())
        }
        RuntimeCmd::Status { name, app } => runtime_status_request(&name, &app),
        RuntimeCmd::Logs { name, app, offset, service } => runtime_logs_request(&name, &app, offset, service.as_deref()),
    }
}

fn validate_runtime_app_id(app: &str) -> Result<()> {
    if app.is_empty()
        || app.len() > 63
        || app.starts_with('-')
        || app.ends_with('-')
        || !app.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    {
        bail!("invalid runtime app id '{app}'");
    }
    Ok(())
}

fn validate_runtime_plan(plan: &RuntimePlan) -> Result<()> {
    use std::collections::HashSet;

    validate_runtime_app_id(&plan.app_id)?;
    if plan.version.is_empty() || plan.version.len() > 128 {
        bail!("invalid runtime app version");
    }
    let tag_hex = plan
        .share
        .tag
        .strip_prefix("ap-")
        .filter(|hex| !hex.is_empty() && hex.len() <= 32)
        .ok_or_else(|| anyhow::anyhow!("invalid runtime VirtioFS tag"))?;
    if !tag_hex.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) {
        bail!("invalid runtime VirtioFS tag");
    }
    match &plan.workload {
        RuntimePlanWorkload::Container { image_path, env } => {
            validate_runtime_payload_path(image_path, "image")?;
            validate_runtime_env(env, false)?;
        }
        RuntimePlanWorkload::Binary { target } => {
            validate_runtime_payload_path(&target.path, "binary target")?;
            validate_runtime_relative_path(&target.entrypoint, "binary entrypoint", false)?;
            validate_runtime_relative_path(&target.cwd, "binary working directory", true)?;
            validate_runtime_env(&target.env, false)?;
            if target.args.iter().any(|argument| argument.contains('\0')) {
                bail!("runtime binary arguments must not contain NUL bytes");
            }
        }
        RuntimePlanWorkload::Compound { services } => {
            if !plan.mounts.is_empty() {
                bail!("compound runtime plans declare storage on each service");
            }
            validate_runtime_services(services)?
        }
    }
    validate_runtime_mounts(&plan.mounts, &[])?;
    let ip: std::net::Ipv4Addr = plan.principal_ip.parse().context("parse runtime principal IP")?;
    let octets = ip.octets();
    if octets[..3] != [192, 168, 127] || !(10..=239).contains(&octets[3]) {
        bail!("runtime principal IP must be in 192.168.127.10-239");
    }
    let expected_uid = 20_000 + u32::from(octets[3] - 10);
    if plan.uid != expected_uid || !(20_000..=20_239).contains(&plan.uid) {
        bail!("runtime UID does not match its principal IP");
    }
    if plan.ports.len() > 16 {
        bail!("runtime apps may publish at most 16 ports");
    }
    let mut hosts = HashSet::new();
    let mut relays = HashSet::new();
    let relay_base = 22_000 + (plan.uid - 20_000) as u16 * 16;
    for (index, port) in plan.ports.iter().enumerate() {
        if port.protocol != "tcp"
            || port.target != plan.principal_ip
            || !(20_000..=29_999).contains(&port.host)
            || port.guest == 0
            || port.relay != relay_base + index as u16
            || !hosts.insert(port.host)
            || !relays.insert(port.relay)
        {
            bail!("invalid runtime published port '{}': mapping is inconsistent", port.name);
        }
    }
    if plan.resources.cpus == 0
        || plan.resources.memory_mib == 0
        || plan.resources.disk_gib == 0
        || plan.resources.pids == 0
    {
        bail!("runtime resource hints must be positive");
    }
    Ok(())
}

fn validate_runtime_services(services: &[RuntimeServicePlan]) -> Result<()> {
    use std::collections::HashSet;

    if services.is_empty() || services.len() > 16 {
        bail!("compound runtime plans require 1-16 runnable leaves");
    }
    let mut names = HashSet::new();
    for service in services {
        validate_runtime_app_id(&service.name)
            .with_context(|| format!("invalid compound service key '{}'", service.name))?;
        if !names.insert(service.name.as_str()) {
            bail!("duplicate compound service key '{}'", service.name);
        }
        if !(1..=2).contains(&service.path.len())
            || service.path.last() != Some(&service.name)
            || service.path.iter().any(|part| validate_runtime_app_id(part).is_err())
        {
            bail!("compound service '{}' exceeds depth two or has an invalid path", service.name);
        }
        if service.isolation != "shared" {
            bail!("service '{}' requests isolation: vm, which is not yet supported", service.name);
        }
        validate_runtime_service_workload(&service.workload, &service.name)?;
        validate_runtime_mounts(&service.mounts, &service.path)?;
        validate_runtime_resources(&service.resources)?;
        validate_runtime_service_ports(service)?;
        validate_runtime_health(service)?;
        if !matches!(service.restart.policy.as_str(), "never" | "on-failure" | "always")
            || service.restart.max_attempts > 100
            || !(1..=60).contains(&service.restart.backoff_seconds)
        {
            bail!("invalid restart policy for service '{}'", service.name);
        }
        let mut dependencies = HashSet::new();
        for dependency in &service.depends_on {
            if dependency == &service.name || !dependencies.insert(dependency.as_str()) {
                bail!("invalid dependency '{dependency}' for service '{}'", service.name);
            }
        }
    }
    for service in services {
        for dependency in &service.depends_on {
            if !names.contains(dependency.as_str()) {
                bail!("service '{}' depends on unknown leaf '{dependency}'", service.name);
            }
        }
    }
    runtime_topological_order(services)?;
    Ok(())
}

/// The guest turns each name into a directory and each path into a
/// comma-separated `ctr --mount` value, so both are checked here.
fn validate_runtime_mounts(mounts: &[RuntimeVolumeMount], service: &[String]) -> Result<()> {
    use std::collections::HashSet;

    if mounts.len() > 32 {
        bail!("runtime workloads may have at most 32 volumes");
    }
    let mut names = HashSet::new();
    let mut paths = HashSet::new();
    for mount in mounts {
        let parts: Vec<&str> = mount.name.split('.').collect();
        let (volume, owner) = parts.split_last().expect("split always yields one part");
        if validate_runtime_app_id(volume).is_err()
            || !owner.iter().eq(service.iter())
            || !names.insert(mount.name.as_str())
        {
            bail!("invalid or duplicate volume name '{}'", mount.name);
        }
        let inside = mount.guest.strip_prefix('/').unwrap_or_default();
        if inside.split('/').any(|part| part.is_empty() || part == "." || part == "..")
            || inside.contains([',', '"', '\\', '\''])
            || inside.chars().any(char::is_control)
            || !paths.insert(mount.guest.as_str())
        {
            bail!("invalid or duplicate path '{}' for volume '{}'", mount.guest, mount.name);
        }
    }
    Ok(())
}

fn validate_runtime_service_workload(workload: &RuntimeServiceWorkload, service: &str) -> Result<()> {
    match workload {
        RuntimeServiceWorkload::Container { image_path, env } => {
            validate_runtime_payload_path(image_path, &format!("service '{service}' image"))?;
            validate_runtime_env(env, true)?;
        }
        RuntimeServiceWorkload::Binary { target } => {
            validate_runtime_payload_path(&target.path, &format!("service '{service}' binary target"))?;
            validate_runtime_relative_path(&target.entrypoint, "binary entrypoint", false)?;
            validate_runtime_relative_path(&target.cwd, "binary working directory", true)?;
            validate_runtime_env(&target.env, true)?;
            if target.args.iter().any(|argument| argument.contains('\0')) {
                bail!("runtime binary arguments must not contain NUL bytes");
            }
        }
    }
    Ok(())
}

fn validate_runtime_resources(resources: &RuntimePlanResources) -> Result<()> {
    if resources.cpus == 0
        || resources.memory_mib == 0
        || resources.disk_gib == 0
        || resources.pids == 0
    {
        bail!("runtime resource hints must be positive");
    }
    Ok(())
}

fn validate_runtime_service_ports(service: &RuntimeServicePlan) -> Result<()> {
    use std::collections::HashSet;

    let mut names = HashSet::new();
    let mut sockets = HashSet::new();
    let mut primary = 0usize;
    for port in &service.ports {
        validate_runtime_app_id(&port.name).with_context(|| {
            format!("invalid port name '{}' on service '{}'", port.name, service.name)
        })?;
        if port.guest == 0
            || !matches!(port.protocol.as_str(), "tcp" | "udp")
            || !names.insert(port.name.as_str())
            || !sockets.insert((port.guest, port.protocol.as_str()))
        {
            bail!("invalid or duplicate port '{}' on service '{}'", port.name, service.name);
        }
        primary += usize::from(port.primary);
    }
    if !service.ports.is_empty() && primary != 1 {
        bail!("service '{}' must declare exactly one primary port", service.name);
    }
    Ok(())
}

fn validate_runtime_health(service: &RuntimeServicePlan) -> Result<()> {
    let Some(health) = &service.health else {
        return Ok(());
    };
    let (interval, timeout, threshold) = match health {
        RuntimeServiceHealth::Http {
            port,
            path,
            interval_seconds,
            timeout_seconds,
            failure_threshold,
        } => {
            if *port == 0
                || !service.ports.iter().any(|declared| declared.guest == *port && declared.protocol == "tcp")
                || !path.starts_with('/')
                || path.starts_with("//")
                || path.contains(['?', '#'])
            {
                bail!("invalid HTTP health probe for service '{}'", service.name);
            }
            (*interval_seconds, *timeout_seconds, *failure_threshold)
        }
        RuntimeServiceHealth::Tcp { port, interval_seconds, timeout_seconds, failure_threshold } => {
            if *port == 0
                || !service.ports.iter().any(|declared| declared.guest == *port && declared.protocol == "tcp")
            {
                bail!("invalid TCP health probe for service '{}'", service.name);
            }
            (*interval_seconds, *timeout_seconds, *failure_threshold)
        }
        RuntimeServiceHealth::Exec { command, interval_seconds, timeout_seconds, failure_threshold } => {
            if command.is_empty() || command.iter().any(|argument| argument.contains('\0')) {
                bail!("invalid exec health probe for service '{}'", service.name);
            }
            (*interval_seconds, *timeout_seconds, *failure_threshold)
        }
    };
    if !(1..=300).contains(&interval)
        || !(1..=60).contains(&timeout)
        || timeout > interval
        || !(1..=20).contains(&threshold)
    {
        bail!("invalid health timing for service '{}'", service.name);
    }
    Ok(())
}

fn runtime_topological_order(services: &[RuntimeServicePlan]) -> Result<Vec<String>> {
    use std::collections::{BTreeSet, HashMap};

    let mut indegree: HashMap<&str, usize> = services.iter().map(|service| (service.name.as_str(), 0)).collect();
    let mut dependents: HashMap<&str, Vec<&str>> = HashMap::new();
    for service in services {
        *indegree.entry(service.name.as_str()).or_default() += service.depends_on.len();
        for dependency in &service.depends_on {
            dependents.entry(dependency.as_str()).or_default().push(service.name.as_str());
        }
    }
    let mut ready: BTreeSet<&str> = indegree
        .iter()
        .filter_map(|(name, count)| (*count == 0).then_some(*name))
        .collect();
    let mut order = Vec::with_capacity(services.len());
    while let Some(name) = ready.pop_first() {
        order.push(name.to_string());
        for dependent in dependents.get(name).into_iter().flatten() {
            let count = indegree.get_mut(dependent).expect("validated dependency key");
            *count -= 1;
            if *count == 0 {
                ready.insert(dependent);
            }
        }
    }
    if order.len() != services.len() {
        let cycle = services
            .iter()
            .find(|service| !order.contains(&service.name))
            .map(|service| service.name.as_str())
            .unwrap_or("unknown");
        bail!("compound dependency graph contains a cycle involving '{cycle}'");
    }
    Ok(order)
}

fn normalize_runtime_service_order(plan: &mut RuntimePlan) -> Result<()> {
    let RuntimePlanWorkload::Compound { services } = &mut plan.workload else {
        return Ok(());
    };
    let order = runtime_topological_order(services)?;
    let positions: std::collections::HashMap<_, _> =
        order.iter().enumerate().map(|(index, name)| (name.as_str(), index)).collect();
    services.sort_by_key(|service| positions[service.name.as_str()]);
    Ok(())
}

#[cfg(test)]
fn runtime_backoff_seconds(base: u16, attempt: u16) -> u16 {
    let exponent = u32::from(attempt.saturating_sub(1)).min(15);
    base.saturating_mul(1u16 << exponent).min(30)
}

fn validate_runtime_payload_path(value: &str, label: &str) -> Result<()> {
    use std::path::Component;

    if value.contains('\\') || value.contains('\0') {
        bail!("runtime {label} path must use safe payload-relative components");
    }
    let components: Vec<_> = std::path::Path::new(value).components().collect();
    if components.first() != Some(&Component::Normal(std::ffi::OsStr::new("payload")))
        || components.len() < 2
        || components.iter().any(|component| !matches!(component, Component::Normal(_)))
    {
        bail!("runtime {label} path must use safe payload-relative components");
    }
    Ok(())
}

fn validate_runtime_relative_path(value: &str, label: &str, allow_dot: bool) -> Result<()> {
    use std::path::Component;

    if allow_dot && value == "." {
        return Ok(());
    }
    if value.is_empty() || value.contains('\\') || value.contains('\0') {
        bail!("runtime {label} must stay inside the binary payload");
    }
    let components: Vec<_> = std::path::Path::new(value).components().collect();
    if components.is_empty() || components.iter().any(|component| !matches!(component, Component::Normal(_))) {
        bail!("runtime {label} must stay inside the binary payload");
    }
    Ok(())
}

fn validate_runtime_env(env: &std::collections::BTreeMap<String, String>, compound_leaf: bool) -> Result<()> {
    for (name, value) in env {
        let mut bytes = name.bytes();
        let valid_first = bytes.next().is_some_and(|byte| byte.is_ascii_alphabetic() || byte == b'_');
        if !valid_first || !bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_') {
            bail!("invalid runtime environment name '{name}'");
        }
        if compound_leaf && name.starts_with("APPLIANCE_SVC_") {
            bail!("compound service environment name '{name}' uses reserved APPLIANCE_SVC_ prefix");
        }
        if value.contains('\0') {
            bail!("runtime environment value for '{name}' must not contain NUL bytes");
        }
    }
    Ok(())
}

fn inject_runtime_proxy_environment(plan: &mut RuntimePlan, proxy: &str) {
    let values = [
        ("HTTP_PROXY", proxy),
        ("HTTPS_PROXY", proxy),
        ("http_proxy", proxy),
        ("https_proxy", proxy),
        ("NO_PROXY", egress::runtime_no_proxy()),
        ("no_proxy", egress::runtime_no_proxy()),
        ("APPLIANCE_EGRESS_CA", "/appliance-egress-ca.pem"),
        ("NODE_EXTRA_CA_CERTS", "/appliance-egress-ca.pem"),
    ];
    let inject = |env: &mut std::collections::BTreeMap<String, String>| {
        for (name, value) in values {
            env.insert(name.to_string(), value.to_string());
        }
    };
    match &mut plan.workload {
        RuntimePlanWorkload::Container { env, .. } => inject(env),
        RuntimePlanWorkload::Binary { target } => inject(&mut target.env),
        RuntimePlanWorkload::Compound { services } => {
            for service in services {
                match &mut service.workload {
                    RuntimeServiceWorkload::Container { env, .. } => inject(env),
                    RuntimeServiceWorkload::Binary { target } => inject(&mut target.env),
                }
            }
        }
    }
}

fn validate_runtime_plan_against_spec(
    name: &str,
    plan: &mut RuntimePlan,
    backend_name: &str,
) -> Result<()> {
    let spec = store::load_spec(name)?.with_context(|| format!("runtime pool '{name}' does not exist"))?;
    if !spec.runtime {
        bail!("VM '{name}' is not an Appliance Runtime pool");
    }
    let share = spec
        .runtime_mounts
        .iter()
        .find(|share| share.principal == plan.app_id && share.slot == "payload")
        .with_context(|| format!("runtime share for '{}' is not persisted", plan.app_id))?;
    let host_path = std::fs::canonicalize(&plan.share.host_path)
        .with_context(|| format!("resolve runtime share {}", plan.share.host_path))?;
    if share.tag != plan.share.tag
        || share.host != host_path.to_string_lossy()
        || share.guest != format!("/run/appliance/shares/{}", plan.share.tag)
        || share.writable
        || !plan.share.read_only
    {
        bail!("runtime start share does not match the persisted pool spec");
    }
    plan.share.host_path = runtime_start_host_path(&share.host, backend_name)?;
    let published: Vec<_> = spec
        .published
        .iter()
        .filter(|published| {
            published.runtime_target.as_ref().map(|target| target.principal.as_str())
                == Some(plan.app_id.as_str())
        })
        .collect();
    if published.len() != plan.ports.len() {
        bail!("runtime start ports do not match the persisted pool spec");
    }
    for port in &plan.ports {
        let matches = published.iter().any(|persisted| {
            persisted.host == port.host
                && persisted.container == port.relay
                && persisted.runtime_target.as_ref().is_some_and(|target| {
                    target.principal == plan.app_id && target.address.to_string() == port.target
                })
        });
        if !matches {
            bail!("runtime start port '{}' does not match the persisted pool spec", port.name);
        }
    }
    Ok(())
}

fn inject_authenticated_runtime_proxy_environment(
    name: &str,
    plan: &mut RuntimePlan,
    backend_name: &str,
) -> Result<bool> {
    if backend_name != "wsl" {
        return Ok(false);
    }
    let spec = store::load_spec(name)?.with_context(|| format!("runtime pool '{name}' does not exist"))?;
    if spec.wsl_mode != WslMode::Cooperative {
        return Ok(false);
    }
    // Start plans are app-scoped even when they contain services. Effective
    // service policies use `app/service` principals, so they must not silently
    // diverge from the app-level `plan.app_id` credential selected here.
    let proxy = egress::authenticated_guest_proxy_url(name, &plan.app_id, spec.egress_port)?;
    inject_runtime_proxy_environment(plan, &proxy);
    Ok(true)
}

fn runtime_start_host_path(persisted: &str, backend_name: &str) -> Result<String> {
    let state_root = crate::store::canonicalize_with_missing_tail(&crate::store::vm_root());
    runtime_start_host_path_with_state_root(persisted, backend_name, &state_root)
}

fn runtime_start_host_path_with_state_root(
    persisted: &str,
    backend_name: &str,
    state_root: &std::path::Path,
) -> Result<String> {
    if backend_name == "wsl" {
        backend::runtime_guest::validate_wsl_runtime_host_path(persisted)?;
    }
    backend::runtime_guest::validate_mount_excludes_state_dir(
        std::path::Path::new(backend::runtime_guest::strip_verbatim(persisted)),
        state_root,
    )?;
    if backend_name == "wsl" {
        return Ok(backend::runtime_guest::strip_verbatim(persisted).to_string());
    }
    Ok(persisted.to_string())
}

fn ensure_runtime_running(name: &str) -> Result<()> {
    let spec = store::load_spec(name)?.with_context(|| format!("runtime pool '{name}' does not exist"))?;
    if !spec.runtime {
        bail!("VM '{name}' is not an Appliance Runtime pool");
    }
    if store::read_live_pid(name).is_none() {
        bail!("runtime pool '{name}' is not running");
    }
    Ok(())
}

#[cfg(unix)]
fn runtime_forward_request(
    name: &str,
    action: &str,
    host: u16,
    target: std::net::Ipv4Addr,
    guest: u16,
) -> Result<()> {
    use std::os::unix::net::UnixStream;

    let paths = VmPaths::for_name(name);
    let mut stream = UnixStream::connect(paths.runtime_forward_sock())
        .with_context(|| format!("connect Runtime forward control for '{name}'"))?;
    let request = runtime_forward::ForwardRequest::new(action, host, target, guest)?;
    runtime_forward::send_control_request(&mut stream, request)
}

#[cfg(windows)]
fn runtime_forward_request(
    name: &str,
    action: &str,
    host: u16,
    target: std::net::Ipv4Addr,
    guest: u16,
) -> Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::ERROR_PIPE_BUSY;
    use windows_sys::Win32::Storage::FileSystem::SECURITY_IDENTIFICATION;
    use windows_sys::Win32::System::Pipes::WaitNamedPipeW;

    let pipe_name = runtime_forward::windows_pipe_name(name);
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut options = std::fs::OpenOptions::new();
    options
        .read(true)
        .write(true)
        .security_qos_flags(SECURITY_IDENTIFICATION);
    let mut pipe = loop {
        match options.open(&pipe_name) {
            Ok(pipe) => break pipe,
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err(error)
                        .with_context(|| format!("connect Runtime forward control for '{name}'"));
                }
                let timeout_ms = remaining.as_millis().min(u128::from(u32::MAX)) as u32;
                let wide: Vec<u16> = pipe_name.encode_utf16().chain(std::iter::once(0)).collect();
                unsafe { WaitNamedPipeW(wide.as_ptr(), timeout_ms); }
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("connect Runtime forward control for '{name}'"));
            }
        }
    };
    let request = runtime_forward::ForwardRequest::new(action, host, target, guest)?;
    runtime_forward::send_control_request(&mut pipe, request)
}

fn runtime_lifecycle_request(name: &str, app: &str, action: &str) -> Result<String> {
    validate_runtime_app_id(app)?;
    ensure_runtime_running(name)?;
    let request = serde_json::json!({ "action": action, "appId": app });
    let response = guest_exec::runtime_request(name, &request.to_string())
        .map_err(|error| anyhow::anyhow!("runtime {action} RPC: {error}"))?;
    Ok(response)
}

fn runtime_app_forwards(name: &str, app: &str) -> Result<Vec<(u16, std::net::Ipv4Addr, u16)>> {
    let spec = store::load_spec(name)?.with_context(|| format!("runtime pool '{name}' does not exist"))?;
    Ok(spec
        .published
        .iter()
        .filter_map(|port| {
            port.runtime_target
                .as_ref()
                .filter(|target| target.principal == app)
                .map(|_| (port.host, netstack::GUEST_IP, port.container))
        })
        .collect())
}

fn runtime_unbind_app_forwards(name: &str, app: &str) -> Result<()> {
    for (host, target, guest) in runtime_app_forwards(name, app)? {
        runtime_forward_request(name, "unbind", host, target, guest)?;
    }
    Ok(())
}

fn runtime_stop_request(name: &str, app: &str) -> Result<()> {
    let response = runtime_lifecycle_request(name, app, "stop")?;
    runtime_unbind_app_forwards(name, app)?;
    let _ = egress::remove_runtime_policy(name, app)?;
    println!("{response}");
    Ok(())
}

fn runtime_status_request(name: &str, app: &str) -> Result<()> {
    let response = runtime_lifecycle_request(name, app, "status")?;
    let active = serde_json::from_str::<serde_json::Value>(&response)
        .ok()
        .and_then(|value| value.get("state").and_then(serde_json::Value::as_str).map(str::to_owned))
        .is_some_and(|state| matches!(state.as_str(), "starting" | "running" | "degraded"));
    if !active {
        runtime_unbind_app_forwards(name, app)?;
        let _ = egress::remove_runtime_policy(name, app)?;
    }
    println!("{response}");
    Ok(())
}

fn runtime_logs_request(name: &str, app: &str, offset: u64, service: Option<&str>) -> Result<()> {
    validate_runtime_app_id(app)?;
    if let Some(service) = service {
        validate_runtime_app_id(service).context("validate Runtime log service")?;
    }
    ensure_runtime_running(name)?;
    let request = serde_json::json!({ "action": "logs", "appId": app, "offset": offset, "service": service });
    let response = guest_exec::runtime_request(name, &request.to_string())
        .map_err(|error| anyhow::anyhow!("runtime logs RPC: {error}"))?;
    println!("{response}");
    Ok(())
}

fn run_runtime_policy(action: RuntimePolicyCmd) -> Result<()> {
    match action {
        RuntimePolicyCmd::Set { vm, principal } => {
            let mut raw = String::new();
            std::io::stdin().read_to_string(&mut raw)?;
            let mut runtime = egress::parse_runtime_policy(&raw)?;
            if runtime.vm != vm || runtime.principal != principal {
                bail!(
                    "stdin policy identity ({}/{}) does not match command ({vm}/{principal})",
                    runtime.vm,
                    runtime.principal
                );
            }
            // Credentials are minted only by the validated `runtime start`
            // path. Policy rewrites retain an existing live credential but
            // cannot inject or rotate one through stdin.
            runtime.proxy_credential = None;
            egress::save_runtime_policy(&runtime)?;
            println!("{}", serde_json::to_string_pretty(&runtime)?);
            Ok(())
        }
        RuntimePolicyCmd::Get { vm, principal } => {
            let mut runtime = egress::runtime_policy_for_principal(&vm, &principal)
                .ok_or_else(|| anyhow::anyhow!("no runtime policy for {vm}/{principal}"))?;
            runtime.proxy_credential = None;
            println!("{}", serde_json::to_string_pretty(&runtime)?);
            Ok(())
        }
        RuntimePolicyCmd::Remove { vm, principal } => {
            let removed = egress::remove_runtime_policy(&vm, &principal)?;
            println!("{}", serde_json::json!({ "removed": removed, "vm": vm, "principal": principal }));
            Ok(())
        }
    }
}

fn run_ports(name: &str, on: bool, off: bool, web: Option<u16>) -> Result<()> {
    if let Some(port) = web {
        ports::set_web_port(name, port)?;
    }
    if on || off {
        ports::set_enabled(name, on)?;
    }
    let Some(spec) = store::load_spec(name)? else {
        bail!("VM '{name}' does not exist");
    };
    let paths = VmPaths::for_name(name);
    let running = store::read_live_pid(name).is_some();
    let forwards = if running { ports::current(&paths.ports_status()) } else { Vec::new() };
    println!(
        "{}",
        serde_json::json!({
            "on": spec.forward_ports,
            // A VM booted by an older engine has no port agent until it restarts.
            "needsRestart": running && spec.dev && Platform::HERE.support(Capability::DevPorts) == Support::Available && !paths.ports_sock().exists(),
            // Where its `named` ports also answer, on their own numbers.
            "host": ports::hostname(name),
            // Where its web port answers with no number at all.
            "web": if running && spec.forward_ports { ports::web_address(&spec, &forwards) } else { None },
            "ports": forwards,
        })
    );
    Ok(())
}

fn run_sessions(action: SessionsCmd) -> Result<()> {
    match action {
        SessionsCmd::List { name, root } => {
            let sessions = shell::list_sessions(&name, root)?;
            println!("{}", serde_json::to_string_pretty(&sessions)?);
            Ok(())
        }
        SessionsCmd::Kill { id, name, root } => {
            // Report the real outcome: the agent echoes a marker keyed on
            // tmux's exit status, so killing a bogus id says so instead of
            // claiming a phantom success (mirrors `creds rm`'s no-op path).
            if shell::kill_session(&name, &id, root)? {
                println!("killed session '{id}' in VM '{name}'");
            } else {
                println!("no such session '{id}' in VM '{name}'");
            }
            Ok(())
        }
    }
}

fn run_creds(action: CredsCmd) -> Result<()> {
    use creds::CredentialRule;
    match action {
        CredsCmd::List { name } => {
            #[derive(serde::Serialize)]
            struct Listing {
                rules: Vec<CredentialRule>,
                secrets: Vec<creds::StoredSecret>,
            }
            let listing = Listing {
                rules: creds::load_config(&name).rules,
                secrets: creds::list_secrets(&name),
            };
            println!("{}", serde_json::to_string_pretty(&listing)?);
            Ok(())
        }
        CredsCmd::Add { host, name, capture, inject, header, helper } => {
            let rule = CredentialRule {
                host: host.clone(),
                capture,
                inject,
                header: header.unwrap_or_else(|| "authorization".to_string()).to_ascii_lowercase(),
                helper: helper.map(creds::CredentialHelper::from_cli_arg).transpose()?,
            };
            creds::upsert_rule(&name, rule)?;
            println!("credential rule for '{host}' saved (capture={capture}, inject={inject})");
            Ok(())
        }
        CredsCmd::Rm { host, name } => {
            let removed = creds::remove_rule(&name, &host)?;
            println!(
                "{}",
                if removed {
                    format!("removed credential rule for '{host}'")
                } else {
                    format!("no credential rule for '{host}'")
                }
            );
            Ok(())
        }
        CredsCmd::Set { host, value, name, header } => {
            let header = header.unwrap_or_else(|| "authorization".to_string()).to_ascii_lowercase();
            creds::store_secret(&name, &host, &header, &value)?;
            println!("stored secret for '{host}' ({header})");
            Ok(())
        }
        CredsCmd::Forget { name } => {
            creds::forget_secrets(&name);
            println!("forgot all stored secrets for '{name}'");
            Ok(())
        }
    }
}

fn run_egress(action: EgressCmd) -> Result<()> {
    match action {
        EgressCmd::Proxy { name, addr, log } => {
            let addr: SocketAddr = match addr {
                Some(a) => a.parse().with_context(|| format!("invalid --addr '{a}'"))?,
                None => SocketAddr::from(([127, 0, 0, 1], egress::vm_egress_port(&name))),
            };
            drop(store::keep(&name)?);
            egress::run_proxy(&name, addr, log)
        }
        EgressCmd::Policy { name } => {
            // The EFFECTIVE policy enforced at the boundary — for a
            // Netstack VM that's default-Deny + the baked allowlist (not
            // the persisted serde-default Allow), so the JSON the desktop
            // and CLI read matches what's actually enforced. NAT is
            // unchanged (its persisted, cooperative policy).
            let policy = egress::effective_policy_output(&name);
            println!("{}", serde_json::to_string_pretty(&policy)?);
            Ok(())
        }
        EgressCmd::List { name } => {
            // Human-readable effective view: distinguishes baked-allow vs
            // operator-allow vs operator-deny and reconciles the persisted
            // default with the netstack-enforced one.
            let backend = backend::platform_backend_name();
            let persisted = if backend == "wsl" {
                egress::effective_policy(&name)
            } else {
                egress::load_policy(&name)
            };
            let netstack = egress::is_netstack(&name);
            print!(
                "{}",
                egress::render_effective_policy_for_backend(
                    &name,
                    &persisted,
                    netstack,
                    backend,
                    egress::wsl_mode(&name),
                )
            );
            Ok(())
        }
        EgressCmd::WslMode { mode, name } => {
            let mut spec = match store::load_spec(&name)? {
                Some(spec) => spec,
                None if mode.is_none() => VmSpec::defaults(&name),
                None if name == DEFAULT_RUNTIME_VM => ensure_spec_for_up(&name, true)?,
                None => bail!("VM '{name}' does not exist; create it before setting wsl-mode"),
            };
            if let Some(mode) = mode {
                spec.wsl_mode = match mode.to_ascii_lowercase().as_str() {
                    "strict" => WslMode::Strict,
                    "cooperative" => WslMode::Cooperative,
                    other => bail!("wsl-mode must be 'strict' or 'cooperative', got '{other}'"),
                };
                store::save_spec(&spec)?;
            }
            println!(
                "wsl-mode for '{}': {}",
                name,
                match spec.wsl_mode {
                    WslMode::Strict => "strict",
                    WslMode::Cooperative => "cooperative",
                }
            );
            if spec.wsl_mode == WslMode::Cooperative {
                eprintln!(
                    "WARNING: WSL cooperative mode is bypassable: Runtime apps can ignore HTTP(S)_PROXY and use direct TCP, UDP (except DNS), or raw IP. DNS must go through the proxy (CONNECT by hostname); direct UDP 53 is dropped. Proxy-aware Runtime traffic is authenticated per app: each app gets only its granted hosts and TCP ports, and requests without a valid app credential are denied with 407."
                );
            }
            Ok(())
        }
        EgressCmd::Denied { name, tail } => {
            let denied = traffic::denied(&name, tail);
            let report = traffic::render_denied_report(
                &name,
                name == DEFAULT_VM,
                egress::is_netstack(&name),
                &denied,
                traffic::now_millis(),
            );
            print!("{report}");
            Ok(())
        }
        EgressCmd::Default { action, name } => {
            let parsed = match action.to_ascii_lowercase().as_str() {
                "allow" => egress::Action::Allow,
                "deny" => egress::Action::Deny,
                other => bail!("default action must be 'allow' or 'deny', got '{other}'"),
            };
            let mut policy = egress::load_policy(&name);
            policy.default = parsed;
            egress::save_policy(&name, &policy)?;
            let _ = egress::publish_configmap(&name);
            println!("egress default for '{name}' set to {:?}", parsed);
            if !egress::is_netstack(&name) {
                eprintln!(
                    "note: this VM's boundary is a cooperative proxy — software in the guest can bypass it"
                );
            }
            Ok(())
        }
        EgressCmd::Allow { host, name } => {
            let mut policy = egress::load_policy(&name);
            if !policy.allow.iter().any(|h| h == &host) {
                policy.allow.push(host.clone());
            }
            policy.deny.retain(|h| h != &host);
            egress::save_policy(&name, &policy)?;
            let _ = egress::publish_configmap(&name);
            println!("egress: allow {host}");
            Ok(())
        }
        EgressCmd::Deny { host, name } => {
            let mut policy = egress::load_policy(&name);
            if !policy.deny.iter().any(|h| h == &host) {
                policy.deny.push(host.clone());
            }
            policy.allow.retain(|h| h != &host);
            egress::save_policy(&name, &policy)?;
            let _ = egress::publish_configmap(&name);
            println!("egress: deny {host}");
            Ok(())
        }
        EgressCmd::Remove { host, name } => {
            // Per-rule remove: drop this exact host from both lists,
            // mirroring the load→edit→save contract of allow/deny so the
            // persisted file stays minimal (never write the effective
            // merged policy back).
            let mut policy = egress::load_policy(&name);
            policy.allow.retain(|h| h != &host);
            policy.deny.retain(|h| h != &host);
            egress::save_policy(&name, &policy)?;
            let _ = egress::publish_configmap(&name);
            println!("egress: remove {host}");
            Ok(())
        }
        EgressCmd::Reset { name } => {
            egress::save_policy(&name, &egress::EgressPolicy::default())?;
            let _ = egress::publish_configmap(&name);
            println!("egress policy for '{name}' reset (default allow, no rules)");
            Ok(())
        }
        EgressCmd::Ca { name } => {
            mitm::ensure_ca(&name)?;
            println!("{}", mitm::ca_cert_path(&name).display());
            Ok(())
        }
        EgressCmd::Mitm { state, name } => {
            let on = match state.to_ascii_lowercase().as_str() {
                "on" | "true" | "enable" | "enabled" => true,
                "off" | "false" | "disable" | "disabled" => false,
                other => bail!("mitm state must be 'on' or 'off', got '{other}'"),
            };
            if on {
                // Ensure the CA exists so the operator can fetch + trust
                // it before sending traffic through the interceptor.
                mitm::ensure_ca(&name)?;
            }
            let mut policy = egress::load_policy(&name);
            policy.mitm = on;
            egress::save_policy(&name, &policy)?;
            let _ = egress::publish_configmap(&name);
            println!("egress TLS interception for '{name}': {}", if on { "on" } else { "off" });
            if on {
                println!("CA: {}", mitm::ca_cert_path(&name).display());
            }
            Ok(())
        }
        EgressCmd::Gateway { name } => {
            let policy = egress::load_policy(&name);
            let port = egress::vm_egress_port(&name);
            let url = egress::guest_proxy_url(&name, port);
            println!("HTTPS_PROXY={url}");
            println!("HTTP_PROXY={url}");
            if policy.mitm {
                println!("CA={}", mitm::ca_cert_path(&name).display());
            } else {
                println!("# TLS interception is off — workloads need no CA (blind tunnel).");
            }
            println!(
                "# The egress proxy starts automatically with the VM. To run it standalone: appliance-vm egress proxy {name} --addr 0.0.0.0:{port}"
            );
            Ok(())
        }
        EgressCmd::Sync { name } => {
            egress::publish_configmap(&name)?;
            println!("egress policy published to the cluster for '{name}'");
            Ok(())
        }
        EgressCmd::Log { name, tail, clear } => {
            if clear {
                traffic::clear(&name);
                println!("egress traffic log cleared for '{name}'");
                return Ok(());
            }
            let events = traffic::tail(&name, tail);
            println!("{}", serde_json::to_string(&events)?);
            Ok(())
        }
    }
}

/// Canonicalize + validate a host path for `--mount`: it must exist and
/// be a directory. Returns the absolute path persisted into the spec —
/// the VirtioFS share needs a real, stable path, and resolving it
/// host-side fails fast with a clear message instead of a cryptic boot
/// error.
fn resolve_mount(path: &str) -> Result<String> {
    if backend::runtime_guest::is_wsl_drive_root(path) {
        bail!("--mount path must not be a drive root");
    }
    let abs = std::fs::canonicalize(path).with_context(|| format!("--mount path '{path}' not found"))?;
    if !abs.is_dir() {
        bail!("--mount path '{}' is not a directory", abs.display());
    }
    let root = crate::store::canonicalize_with_missing_tail(&crate::store::vm_root());
    backend::runtime_guest::validate_mount_excludes_state_dir(&abs, &root)
        .map_err(|_| {
            anyhow::anyhow!(
                "--mount path must not contain the appliance state dir ({})",
                root.display()
            )
        })?;
    Ok(abs.to_string_lossy().into_owned())
}

fn ensure_spec(name: &str) -> Result<VmSpec> {
    ensure_spec_for_up(name, false)
}

fn ensure_spec_for_up(name: &str, runtime: bool) -> Result<VmSpec> {
    if let Some(spec) = store::load_spec(name)? {
        return Ok(spec);
    }
    // A VM started without an explicit `create` still needs a
    // non-colliding port block so it can run beside existing VMs.
    let (host_port, api_port, registry_port, egress_port, buildkit_port) =
        VmSpec::allocate_ports(name)?;
    let defaults = if runtime {
        VmSpec::runtime_defaults(name)
    } else {
        VmSpec::defaults(name)
    };
    let spec = VmSpec {
        host_port,
        api_port,
        registry_port,
        egress_port,
        buildkit_port,
        ..defaults
    };
    store::save_spec(&spec)?;
    Ok(spec)
}

/// A VM gets the cluster when it starts, so one that runs is stopped. That comes
/// first: if it is refused, the next `up` must not wait for a cluster that never
/// comes.
fn save_changed(name: &str, spec: &VmSpec, cluster_enabled: bool, stop: impl FnOnce(i32) -> Result<()>) -> Result<()> {
    // A copied folder can have settings with the name of another VM.
    if cluster_enabled && process_of(name)?.is_some() {
        println!("promoting VM '{name}' to the lazy cluster layer — performing a full re-up");
        stop_host(name, stop)?;
    }
    store::save_spec(spec)
}

/// Hosts the VM in this process, from here to its end.
fn run_host(name: &str, backend: &dyn backend::VmBackend, prefetch: impl Fn(&VmSpec) -> Result<()>) -> Result<()> {
    #[cfg(target_os = "macos")]
    ports::raise_file_limit();
    // Pin the bring-up clock before anything slow so hostlog
    // prefixes measure from the very top of the host process.
    bringup::init_host_clock();
    // Until others can see that the VM runs.
    let held = store::keep(name)?;
    let host = store::host(name)?;
    backend.availability()?;
    #[cfg(windows)]
    if std::env::var_os(wsl_system::TRIED).is_some() {
        backend::wsl::stop_with_the_upgrade(name);
    }
    let spec = ensure_spec(name)?;
    store::ensure_disk(&spec)?;
    store::ensure_control_plane_disk(&spec)?;
    prefetch(&spec)?;
    host.show()?;
    drop(held);
    // Start the egress proxy alongside the VM so the desktop's
    // outbound-traffic policy takes effect without a separate
    // command. Bound where the guest can reach it (the peer
    // guard refuses anything off the VM subnet, so this is not
    // an open LAN proxy). Best-effort: a bind clash must not
    // stop the VM from booting.
    let egress_addr = SocketAddr::from(([0, 0, 0, 0], spec.egress_port));
    if let Err(e) = egress::spawn(name, egress_addr, false) {
        eprintln!("warn: egress proxy not started ({e:#}); `appliance vm egress proxy` still works");
    }
    // The engine owns the FIRST api key: mint one at bring-up
    // (over the vsock shell, before k3s is even up) whenever the
    // guest key store or the host profile is missing, so an
    // engine-only start never strands clients on a dead
    // credential. No-op when the api-server isn't staged.
    mint::spawn_bringup_mint(&spec);
    let result = backend.run_foreground(&spec);
    store::clear_pidfile(name);
    drop(host);
    result
}

/// Ends the process that hosts the VM, and no other one.
fn stop_host(name: &str, stop: impl FnOnce(i32) -> Result<()>) -> Result<()> {
    match process_of(name)? {
        None => println!("VM '{name}' is not running"),
        Some((pid, true)) => {
            println!("stopping VM '{name}' (pid {pid})");
            stop(pid)?;
        }
        Some((pid, false)) => {
            store::forget_pid(name, pid)?;
            println!("VM '{name}' is not running. Process {pid} is another program, so nothing was stopped.");
        }
    }
    Ok(())
}

/// The live process that the pidfile names, and whether it hosts the VM. For
/// whoever is about to stop it, so it is an error if that is not known.
fn process_of(name: &str) -> Result<Option<(i32, bool)>> {
    let Some(pid) = store::read_live_pid(name) else {
        if store::is_pidfile_damaged(name) {
            let pidfile = VmPaths::for_name(name).pidfile();
            bail!(
                "{0} does not say which process runs the VM '{name}', so nothing was stopped.\n\
                 Next: if the VM still runs, end its process. Then delete {0}, and run this command again.",
                pidfile.display()
            );
        }
        return Ok(None);
    };
    match other_than_this(pid, store::is_host(name, pid)) {
        Some(is_host) => Ok(Some((pid, is_host))),
        None => bail!("{}", store::not_known(name, pid, "nothing was stopped")),
    }
}

/// The process that stops a VM is never the one that hosts it.
fn other_than_this(pid: i32, is_host: Option<bool>) -> Option<bool> {
    if u32::try_from(pid) == Ok(std::process::id()) { Some(false) } else { is_host }
}

/// Wait for it too: a caller that goes straight on to `up` would otherwise be
/// told that the dying VM is ready.
fn stop_and_wait(name: &str, pid: i32) -> Result<()> {
    request_stop(name, pid)?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(45);
    while store::read_live_pid(name) == Some(pid) {
        if std::time::Instant::now() >= deadline {
            bail!("VM '{name}' is still shutting down after 45s (pid {pid})");
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    Ok(())
}

/// A VM that failed to start stays on, for a look inside, but never gets ready.
/// So starting it again begins with stopping it. Its disks are kept.
fn stop_failed_start(name: &str) -> Result<()> {
    let last = || bringup::read(&VmPaths::for_name(name).dir);
    end_failed_start(name, last, |pid| stop_and_wait(name, pid))
}

fn end_failed_start(
    name: &str,
    last: impl FnOnce() -> Option<bringup::Bringup>,
    stop: impl FnOnce(i32) -> Result<()>,
) -> Result<()> {
    // What failed is of this one. Another one can come from here on.
    let failed = store::read_live_pid(name);
    let Some(why) = why_start_failed(last()) else {
        return Ok(());
    };
    match process_of(name).map_err(|error| anyhow::anyhow!("The last start of VM '{name}' failed: {why}\n{error}"))? {
        None => Ok(()),
        Some((pid, _)) if Some(pid) != failed => Ok(()),
        Some((pid, true)) => {
            println!("The last start of VM '{name}' failed: {why}\nStopping it, to start it again. What it has saved is kept.");
            stop(pid)
        }
        // It crashed, and something else has its number by now.
        Some((pid, false)) => store::forget_pid(name, pid),
    }
}

/// The first line is what went wrong. What follows was the advice of that time.
fn why_start_failed(last: Option<bringup::Bringup>) -> Option<String> {
    let last = last.filter(|last| last.phase == bringup::Phase::Failed)?;
    let detail = last.detail.unwrap_or_default();
    Some(detail.lines().next().unwrap_or("it did not say why").to_string())
}

fn after_failed_start(name: &str) -> String {
    let flag = doctor::name_flag(name);
    format!(
        "Next: appliance vm up{flag}, which starts it again. If that fails too, its log can say more: appliance vm console{flag}"
    )
}

/// Ask a resident host process to stop its VM. Unix: SIGTERM — the
/// host's signal handler requests a guest stop and exits. Windows has
/// no SIGTERM, so drop the stop-request file the host's parking loop
/// polls (the WSL backend clears it on every boot).
#[cfg(unix)]
fn request_stop(_name: &str, pid: i32) -> Result<()> {
    let rc = unsafe { libc::kill(pid, libc::SIGTERM) };
    if rc != 0 {
        bail!("failed to signal pid {pid}");
    }
    Ok(())
}

#[cfg(windows)]
fn request_stop(name: &str, _pid: i32) -> Result<()> {
    let path = VmPaths::for_name(name).stop_request();
    // One that is there already does the same, and may be of an upgrade.
    match std::fs::File::create_new(&path) {
        Err(error) if error.kind() != std::io::ErrorKind::AlreadyExists => Err(error).with_context(|| format!("write {}", path.display())),
        _ => Ok(()),
    }
}

/// Pre-fetch the boot artifacts a backend needs before the VM can run.
/// The vz/kvm backends boot a pinned kernel + initramfs pair; the WSL2
/// backend imports a distro instead and fetches its own tarball inside
/// `run_foreground`, so on Windows there is nothing to prefetch here.
fn prefetch_boot_artifacts(spec: &VmSpec) -> Result<()> {
    #[cfg(not(windows))]
    images::ensure_image(&spec.image)?;
    #[cfg(windows)]
    let _ = spec;
    Ok(())
}

/// What `create` made, with its size only where that is what the VM gets.
fn created(platform: Platform, spec: &VmSpec) -> String {
    let mut facts = Vec::new();
    if platform.support(Capability::VmSize) == Support::Available {
        facts.push(format!("{} cpus, {} MiB, {} GiB disk", spec.cpus, spec.memory_mib, spec.disk_gib));
    }
    if spec.dev {
        facts.push("dev environment".to_string());
    }
    let facts = if facts.is_empty() { String::new() } else { format!(" ({})", facts.join(", ")) };
    format!("created VM '{}'{facts}", spec.name)
}

/// WSL exposes CPU, memory, and VHD sizing at the utility-VM/user level,
/// not per imported distro. Preserve defaults for compatibility, but never
/// claim an explicit per-VM override succeeded when Windows ignores it.
fn reject_unsupported_sizing(
    platform: Platform,
    cpus: Option<usize>,
    memory_mib: Option<u64>,
    disk_gib: Option<u64>,
) -> Result<()> {
    let (Platform::Wsl, Support::Unavailable(why)) = (platform, platform.support(Capability::VmSize)) else {
        return Ok(());
    };
    let mut flags = Vec::new();
    if cpus.is_some() {
        flags.push("--cpus");
    }
    if memory_mib.is_some() {
        flags.push("--memory");
    }
    if disk_gib.is_some() {
        flags.push("--disk");
    }
    if flags.is_empty() {
        return Ok(());
    }
    bail!("{} cannot be set per VM here. {why}", flags.join(", "))
}

/// Spawn the resident VM host process (this same binary, `run`),
/// detached, with its output captured in the per-VM host.log — a
/// silently discarded stderr turns every host-side failure (a proxy
/// port already taken, a lease that never appears) into an
/// undebuggable timeout.
fn spawn_host_process(
    name: &str,
    budget_secs: u64,
    pinned_release_key_id: &str,
) -> Result<std::process::Child> {
    let paths = VmPaths::for_name(name);
    std::fs::create_dir_all(&paths.dir)?;
    let log = std::fs::File::create(paths.host_log()).context("create host.log")?;
    let log_err = log.try_clone()?;
    let exe = std::env::current_exe().context("resolve current executable")?;
    let mut cmd = Command::new(exe);
    cmd.args(["run", name])
        // Thread the caller's bring-up budget (`up --timeout`; the
        // default for `start`) into the resident host process, so its
        // internal readiness waits size themselves off the SAME budget
        // the caller polls against instead of fixed worst-case sums.
        .env(bringup::BUDGET_ENV, budget_secs.to_string())
        .env(guest::PINNED_RELEASE_KEY_ID_ENV, pinned_release_key_id)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::from(log))
        .stderr(std::process::Stdio::from(log_err));
    configure_host_process_detachment(&mut cmd);
    cmd.spawn().context("spawn VM host process")
}

/// Keep terminal signals sent to the launching CLI away from the resident
/// hypervisor. Redirecting stdio is not sufficient on Unix: without a new
/// process group, Ctrl-C targets both `runtime run` and its pooled VM child.
fn configure_host_process_detachment(cmd: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // DETACHED_PROCESS: the host must outlive the launching terminal
        // (a console child dies with its console on Windows).
        // CREATE_NEW_PROCESS_GROUP: Ctrl-C in that terminal never
        // reaches it.
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
}

/// One `up` poll's readiness verdict, pure so the ordering contract is
/// unit-testable: the engine writes the marker file (kubeconfig.yaml /
/// agent-ready) BEFORE it finishes the last-mile waits, so the marker
/// alone means "k3s answered", not "platform ready". Readiness needs the
/// marker AND the engine's terminal `Ready` phase. `None` (no readable
/// bring-up state — e.g. a VM booted by an engine predating phase
/// reporting, still running across an engine upgrade) falls back to the
/// marker alone, exactly the old contract. Failed is handled by the loop
/// BEFORE this is consulted; it returns false here regardless.
fn up_bringup_ready(phase: Option<bringup::Phase>, marker_exists: bool) -> bool {
    marker_exists && matches!(phase, Some(bringup::Phase::Ready) | None)
}

/// Last `n` lines of a log file, or a placeholder when unreadable.
fn tail_of(path: &std::path::Path, n: usize) -> String {
    match std::fs::read_to_string(path) {
        Ok(raw) => {
            let lines: Vec<&str> = raw.lines().collect();
            let start = lines.len().saturating_sub(n);
            lines[start..].join("\n")
        }
        Err(_) => format!("(no host log at {})", path.display()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A command that writes takes the VM before its first write: during an
    /// upgrade it refuses, and no file of the VM is another one afterwards.
    #[test]
    fn no_command_changes_a_vm_while_it_is_upgraded() {
        fn files(dir: &std::path::Path) -> Vec<(std::path::PathBuf, Vec<u8>)> {
            let mut all: Vec<_> = std::fs::read_dir(dir)
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .map(|path| (path.clone(), std::fs::read(path).unwrap()))
                .collect();
            all.sort();
            all
        }
        let vm = "upgraded-meanwhile";
        store::save_spec(&VmSpec::defaults(vm)).unwrap();
        let dir = VmPaths::for_name(vm).dir;
        release_pin::store(&dir, &format!("ed25519:sha256:{}", "a".repeat(64))).unwrap();
        let before = files(&dir);
        let other_key = format!("--release-key-id=ed25519:sha256:{}", "b".repeat(64));
        let refused: &[&[&str]] = &[
            &["create", vm, "--dev"],
            &["start", vm],
            &["up", vm, "--docker"],
            &["up", vm, &other_key],
            &["run", vm],
            &["ports", vm, "--on"],
            &["ports", vm, "--web", "3000"],
            // An address of nobody: without the lock this fails, too, instead of running on.
            &["egress", "proxy", vm, "--addr", "192.0.2.1:9"],
            &["egress", "wsl-mode", "cooperative", "--name", vm],
            &["egress", "default", "deny", "--name", vm],
            &["egress", "allow", "a.example", "--name", vm],
            &["egress", "deny", "a.example", "--name", vm],
            &["egress", "remove", "a.example", "--name", vm],
            &["egress", "reset", vm],
            &["egress", "ca", vm],
            &["egress", "mitm", "on", "--name", vm],
            &["egress", "sync", vm],
            &["egress", "log", vm, "--clear"],
            &["runtime-policy", "set", vm, "app"],
            &["runtime-policy", "remove", vm, "app"],
            &["creds", "add", "a.example", "--name", vm, "--capture"],
            &["creds", "rm", "a.example", "--name", vm],
            &["creds", "set", "a.example", "value", "--name", vm],
            &["creds", "forget", vm],
            &["runtime", "prepare", vm, "{}"],
            &["runtime", "start", vm, "{}"],
            &["runtime", "stop", vm, "app"],
            &["runtime", "delete-data", vm, "app"],
            &[
                "control-plane-update", vm, "--stage", "x", "--binary-sha256", "x", "--binary-size", "1",
                "--console-sha256", "x", "--console-size", "1",
            ],
        ];
        let upgrade = store::hold(vm, store::Hold::Alone).unwrap();
        // All at once: each waits a moment before it refuses.
        std::thread::scope(|scope| {
            for args in refused {
                scope.spawn(move || {
                    let cli = Cli::try_parse_from([&["appliance-vm"], *args].concat()).unwrap_or_else(|e| panic!("{args:?}: {e}"));
                    // These two take the VM at the right moment by themselves.
                    if !["run", "proxy"].iter().any(|own| args[..2].contains(own)) {
                        assert_eq!(change(&cli.command), Change::Of(vm), "{args:?}");
                    }
                    if args[..2] == ["runtime-policy", "set"] {
                        return; // It would wait for its input if it did not refuse.
                    }
                    let error = execute(cli).expect_err(args[0]).to_string();
                    assert!(error.contains("is being upgraded or deleted, so nothing was done"), "{args:?}: {error}");
                });
            }
        });
        assert_eq!(files(&dir), before);
        drop(upgrade);
        store::delete_vm_dir(vm).unwrap();
    }

    #[test]
    fn create_says_only_a_size_the_vm_gets() {
        let mut spec = VmSpec { cpus: 4, memory_mib: 6144, disk_gib: 20, ..VmSpec::defaults("x") };
        assert_eq!(created(Platform::Vz, &spec), "created VM 'x' (4 cpus, 6144 MiB, 20 GiB disk)");
        assert_eq!(created(Platform::Wsl, &spec), "created VM 'x'");
        spec.dev = true;
        assert_eq!(created(Platform::Vz, &spec), "created VM 'x' (4 cpus, 6144 MiB, 20 GiB disk, dev environment)");
        assert_eq!(created(Platform::Wsl, &spec), "created VM 'x' (dev environment)");
    }

    #[test]
    fn windows_refuses_explicit_per_vm_sizing_flags() {
        assert!(reject_unsupported_sizing(Platform::Wsl, None, None, None).is_ok());
        for (flag, result) in [
            ("--cpus", reject_unsupported_sizing(Platform::Wsl, Some(4), None, None)),
            ("--memory", reject_unsupported_sizing(Platform::Wsl, None, Some(8192), None)),
            ("--disk", reject_unsupported_sizing(Platform::Wsl, None, None, Some(64))),
        ] {
            let message = result.unwrap_err().to_string();
            assert!(message.contains(&format!("{flag} cannot be set per VM here")));
            assert!(message.contains(r"%USERPROFILE%\.wslconfig"));
        }
        for other in [Platform::Vz, Platform::Kvm] {
            assert!(reject_unsupported_sizing(other, Some(4), Some(8192), Some(64)).is_ok());
        }
    }

    #[test]
    fn mount_of_home_is_rejected_when_it_contains_vm_root() {
        let home = store::test_home();
        std::fs::create_dir_all(&home).unwrap();
        let error = resolve_mount(&home.to_string_lossy()).unwrap_err();
        assert!(error.to_string().contains("--mount path must not contain the appliance state dir"));
    }

    #[test]
    fn bare_windows_drive_root_is_rejected_before_canonicalize() {
        let error = resolve_mount(r"D:\").unwrap_err();
        assert!(error.to_string().contains("must not be a drive root"));
    }

    #[cfg(unix)]
    #[test]
    fn detached_host_process_uses_its_own_process_group() {
        let mut command = Command::new("sh");
        command.args(["-c", "sleep 5"]);
        configure_host_process_detachment(&mut command);
        let mut child = command.spawn().expect("spawn detached test child");
        let child_pid = child.id() as i32;
        let child_group = unsafe { libc::getpgid(child_pid) };
        let caller_group = unsafe { libc::getpgrp() };

        let _ = child.kill();
        let _ = child.wait();

        assert_eq!(child_group, child_pid);
        assert_ne!(child_group, caller_group);
    }

    fn valid_runtime_plan() -> RuntimePlan {
        RuntimePlan {
            app_id: "journal".to_string(),
            version: "1.0.0".to_string(),
            principal_ip: "192.168.127.10".to_string(),
            uid: 20_000,
            share: RuntimePlanShare {
                tag: "ap-0123456789abcdef0123456789abcdef".to_string(),
                host_path: "/tmp/journal".to_string(),
                read_only: true,
            },
            workload: RuntimePlanWorkload::Container {
                image_path: "payload/images/journal.oci.tar".to_string(),
                env: std::collections::BTreeMap::new(),
            },
            ports: vec![RuntimePlanPort {
                name: "http".to_string(),
                host: 20_000,
                guest: 3_000,
                relay: 22_000,
                target: "192.168.127.10".to_string(),
                protocol: "tcp".to_string(),
            }],
            resources: RuntimePlanResources { cpus: 1, memory_mib: 512, disk_gib: 2, pids: 256 },
            mounts: Vec::new(),
        }
    }

    /// Both ways an app is opened save the VM's settings again.
    #[test]
    fn opening_an_app_leaves_the_saved_image_to_an_older_appliance() {
        const OLD: &str = "appliance-runtime-alpine-3.21.3";
        let payload = store::test_home().join("opened-app");
        std::fs::create_dir_all(&payload).unwrap();
        let mut plan = valid_runtime_plan();
        plan.share.host_path = payload.to_string_lossy().into_owned();
        plan.share.tag = runtime_mount_tag(&plan.app_id, "payload").unwrap();
        let plan = serde_json::to_string(&plan).unwrap();
        for (name, saved, expected) in [
            ("opened-old", Some(OLD), OLD),
            ("opened-current", Some(images::RUNTIME_IMAGE), images::RUNTIME_IMAGE),
            ("opened-new", None, images::RUNTIME_IMAGE),
        ] {
            if let Some(image) = saved {
                let mut spec = VmSpec::runtime_defaults(name);
                spec.image = image.to_string();
                store::save_spec(&spec).unwrap();
            }
            let prepare = RuntimeCmd::Prepare { name: name.to_string(), plan: plan.clone() };
            run_runtime_command(prepare, "vz").unwrap();
            let mut spec = store::load_spec(name).unwrap().unwrap();
            assert_eq!(spec.image, expected, "after prepare of {name}");
            // As `up --runtime` does.
            use_runtime_profile(&mut spec);
            assert_eq!(spec.image, expected, "after up of {name}");
        }
        let mut plain = VmSpec::defaults("plain");
        use_runtime_profile(&mut plain);
        assert_eq!(plain.image, images::RUNTIME_IMAGE);
    }

    #[test]
    fn cooperative_runtime_proxy_environment_overrides_every_transport_value() {
        let mut plan = valid_runtime_plan();
        let RuntimePlanWorkload::Container { env, .. } = &mut plan.workload else {
            unreachable!();
        };
        env.insert("HTTPS_PROXY".into(), "http://manifest.invalid:1".into());
        inject_runtime_proxy_environment(&mut plan, "http://172.25.64.1:5053");
        let RuntimePlanWorkload::Container { env, .. } = &plan.workload else {
            unreachable!();
        };
        assert_eq!(env["HTTP_PROXY"], "http://172.25.64.1:5053");
        assert_eq!(env["HTTPS_PROXY"], "http://172.25.64.1:5053");
        assert_eq!(env["NO_PROXY"], "localhost,127.0.0.1,::1");
        assert_eq!(env["APPLIANCE_EGRESS_CA"], "/appliance-egress-ca.pem");
        assert_eq!(env["NODE_EXTRA_CA_CERTS"], "/appliance-egress-ca.pem");
    }

    #[test]
    fn runtime_plan_validation_binds_uid_target_tag_and_relay_slice() {
        let plan = valid_runtime_plan();
        validate_runtime_plan(&plan).unwrap();

        let mut wrong_uid = plan.clone();
        wrong_uid.uid += 1;
        assert!(validate_runtime_plan(&wrong_uid).unwrap_err().to_string().contains("UID"));

        let mut traversal = plan.clone();
        traversal.workload = RuntimePlanWorkload::Container {
            image_path: "payload/../escape.tar".to_string(),
            env: std::collections::BTreeMap::new(),
        };
        assert!(validate_runtime_plan(&traversal).unwrap_err().to_string().contains("payload-relative"));

        let mut too_many = plan;
        too_many.ports = (0..17)
            .map(|index| RuntimePlanPort {
                name: format!("p{index}"),
                host: 20_000 + index,
                guest: 3_000 + index,
                relay: 22_000 + index,
                target: "192.168.127.10".to_string(),
                protocol: "tcp".to_string(),
            })
            .collect();
        assert!(validate_runtime_plan(&too_many).unwrap_err().to_string().contains("at most 16"));
    }

    #[test]
    fn runtime_start_forwards_only_valid_persisted_wsl_paths() {
        #[cfg(windows)]
        let state_root =
            std::path::Path::new(r"\\?\C:\Users\appliance-test\.appliance\vm");
        #[cfg(not(windows))]
        let state_root = std::path::Path::new("/test-home/.appliance/vm");
        assert_eq!(
            runtime_start_host_path_with_state_root(
                r"\\?\D:\runtime\payload",
                "wsl",
                state_root,
            )
            .unwrap(),
            r"D:\runtime\payload"
        );
        assert!(runtime_start_host_path_with_state_root(
            r"\\server\share\payload",
            "wsl",
            state_root,
        )
        .is_err());
        assert!(runtime_start_host_path_with_state_root(r"D:\", "wsl", state_root).is_err());
        assert_eq!(
            runtime_start_host_path_with_state_root("/persisted/vz/payload", "vz", state_root)
                .unwrap(),
            "/persisted/vz/payload"
        );
        #[cfg(windows)]
        let persisted_state_root = r"c:\USERS\APPLIANCE-TEST\.APPLIANCE\VM";
        #[cfg(not(windows))]
        let persisted_state_root = state_root.to_str().unwrap();
        assert!(
            runtime_start_host_path_with_state_root(persisted_state_root, "vz", state_root)
                .is_err()
        );
    }

    #[test]
    fn runtime_container_plan_round_trips_camelcase_image_path() {
        let workload: RuntimePlanWorkload = serde_json::from_str(
            r#"{"kind":"container","imagePath":"payload/images/linux-arm64.tar","env":{}}"#,
        )
        .unwrap();
        let RuntimePlanWorkload::Container { image_path, env } = workload else {
            panic!("expected container workload");
        };
        assert_eq!(image_path, "payload/images/linux-arm64.tar");
        assert!(env.is_empty());

        let json = serde_json::to_value(valid_runtime_plan()).unwrap();
        assert_eq!(json["kind"], "container");
        assert_eq!(json["imagePath"], "payload/images/journal.oci.tar");
        assert!(json.get("image_path").is_none());
    }

    #[test]
    fn runtime_binary_plan_validates_target_entrypoint_env_and_cwd() {
        let mut plan = valid_runtime_plan();
        plan.workload = RuntimePlanWorkload::Binary {
            target: RuntimeBinaryTarget {
                path: "payload/dashboard/linux-amd64".to_string(),
                entrypoint: "bin/dashboard".to_string(),
                args: vec!["--listen".to_string(), "0.0.0.0:8080".to_string()],
                env: std::collections::BTreeMap::from([("DASHBOARD_MODE".to_string(), "live".to_string())]),
                cwd: "var/www".to_string(),
            },
        };
        validate_runtime_plan(&plan).unwrap();

        for entrypoint in ["/bin/dashboard", "../dashboard", "bin/../dashboard", "bin\\dashboard"] {
            let mut invalid = plan.clone();
            let RuntimePlanWorkload::Binary { target } = &mut invalid.workload else {
                unreachable!();
            };
            target.entrypoint = entrypoint.to_string();
            assert!(validate_runtime_plan(&invalid).unwrap_err().to_string().contains("entrypoint"));
        }

        let mut invalid_env = plan.clone();
        let RuntimePlanWorkload::Binary { target } = &mut invalid_env.workload else {
            unreachable!();
        };
        target.env.insert("NOT-VALID".to_string(), "value".to_string());
        assert!(validate_runtime_plan(&invalid_env).unwrap_err().to_string().contains("environment name"));

        let mut invalid_cwd = plan;
        let RuntimePlanWorkload::Binary { target } = &mut invalid_cwd.workload else {
            unreachable!();
        };
        target.cwd = "../outside".to_string();
        assert!(validate_runtime_plan(&invalid_cwd).unwrap_err().to_string().contains("working directory"));
    }

    #[test]
    fn runtime_binary_plan_round_trips_the_tagged_wire_variant() {
        let mut plan = valid_runtime_plan();
        plan.workload = RuntimePlanWorkload::Binary {
            target: RuntimeBinaryTarget {
                path: "payload/dashboard/linux-arm64".to_string(),
                entrypoint: "bin/dashboard".to_string(),
                args: vec!["--exit-code".to_string(), "7".to_string()],
                env: std::collections::BTreeMap::new(),
                cwd: ".".to_string(),
            },
        };
        let json = serde_json::to_string(&plan).unwrap();
        assert!(json.contains("\"kind\":\"binary\""));
        assert!(json.contains("\"target\":{"));
        let decoded: RuntimePlan = serde_json::from_str(&json).unwrap();
        validate_runtime_plan(&decoded).unwrap();
    }

    fn runtime_service(name: &str, depends_on: &[&str]) -> RuntimeServicePlan {
        RuntimeServicePlan {
            name: name.to_string(),
            path: vec![name.to_string()],
            isolation: "shared".to_string(),
            depends_on: depends_on.iter().map(|dependency| (*dependency).to_string()).collect(),
            required: true,
            health: Some(RuntimeServiceHealth::Tcp {
                port: 9_000,
                interval_seconds: 5,
                timeout_seconds: 2,
                failure_threshold: 3,
            }),
            restart: RuntimeServiceRestart {
                policy: "on-failure".to_string(),
                max_attempts: 5,
                backoff_seconds: 2,
            },
            ports: vec![RuntimeServicePort {
                name: "http".to_string(),
                guest: 9_000,
                protocol: "tcp".to_string(),
                primary: true,
            }],
            resources: RuntimePlanResources { cpus: 1, memory_mib: 512, disk_gib: 2, pids: 256 },
            mounts: Vec::new(),
            workload: RuntimeServiceWorkload::Container {
                image_path: format!("payload/{name}/{name}.oci.tar"),
                env: std::collections::BTreeMap::new(),
            },
        }
    }

    #[test]
    fn compound_plan_orders_dependencies_lexically_and_rejects_cycles_and_vm_isolation() {
        let mut plan = valid_runtime_plan();
        plan.workload = RuntimePlanWorkload::Compound {
            services: vec![
                runtime_service("web", &["api", "cache"]),
                runtime_service("cache", &[]),
                runtime_service("api", &[]),
            ],
        };
        validate_runtime_plan(&plan).unwrap();
        normalize_runtime_service_order(&mut plan).unwrap();
        let wire = serde_json::to_string(&plan).unwrap();
        assert!(wire.contains("\"intervalSeconds\":5"));
        assert!(wire.contains("\"dependsOn\":["));
        assert!(wire.contains("\"imagePath\":"));
        let decoded: RuntimePlan = serde_json::from_str(&wire).unwrap();
        validate_runtime_plan(&decoded).unwrap();
        let RuntimePlanWorkload::Compound { services } = &plan.workload else {
            unreachable!();
        };
        assert_eq!(services.iter().map(|service| service.name.as_str()).collect::<Vec<_>>(), ["api", "cache", "web"]);

        let mut cycle = plan.clone();
        let RuntimePlanWorkload::Compound { services } = &mut cycle.workload else {
            unreachable!();
        };
        services[0].depends_on = vec!["web".to_string()];
        assert!(validate_runtime_plan(&cycle).unwrap_err().to_string().contains("cycle"));

        let mut isolated = plan;
        let RuntimePlanWorkload::Compound { services } = &mut isolated.workload else {
            unreachable!();
        };
        services[0].isolation = "vm".to_string();
        assert!(validate_runtime_plan(&isolated).unwrap_err().to_string().contains("not yet supported"));
    }

    #[test]
    fn compound_restart_backoff_is_deterministic_and_capped() {
        assert_eq!((1..=7).map(|attempt| runtime_backoff_seconds(2, attempt)).collect::<Vec<_>>(), [2, 4, 8, 16, 30, 30, 30]);
        assert_eq!(runtime_backoff_seconds(60, 1), 30);
    }

    #[test]
    fn runtime_volumes_are_named_for_their_service_and_mounted_at_plain_paths() {
        let volume = |name: &str, guest: &str| RuntimeVolumeMount {
            name: name.to_string(),
            guest: guest.to_string(),
            read_only: false,
        };
        let mut plan = valid_runtime_plan();
        plan.mounts = vec![volume("data", "/data/db"), volume("cache", "/var/cache")];
        validate_runtime_plan(&plan).expect("volumes on a single app");
        for bad in [
            volume("../data", "/data"),
            volume("web.data", "/data"),
            volume("", "/data"),
            volume("data", "data"),
            volume("data", "/"),
            volume("data", "/data/../etc"),
            volume("data", "/data,options=rw"),
        ] {
            plan.mounts = vec![bad.clone()];
            assert!(validate_runtime_plan(&plan).is_err(), "{bad:?}");
        }
        plan.mounts = vec![volume("data", "/a"), volume("data", "/b")];
        assert!(validate_runtime_plan(&plan).is_err());

        let mut service = runtime_service("db", &[]);
        service.mounts = vec![volume("db.data", "/data/db")];
        plan.mounts = Vec::new();
        plan.workload = RuntimePlanWorkload::Compound { services: vec![service.clone()] };
        validate_runtime_plan(&plan).expect("volumes on a service");
        service.mounts = vec![volume("web.data", "/data/db")];
        plan.workload = RuntimePlanWorkload::Compound { services: vec![service] };
        assert!(validate_runtime_plan(&plan).is_err());
    }

    #[test]
    fn compound_plan_reserves_service_discovery_environment_names() {
        let mut plan = valid_runtime_plan();
        let mut service = runtime_service("api", &[]);
        let RuntimeServiceWorkload::Container { env, .. } = &mut service.workload else {
            unreachable!();
        };
        env.insert("APPLIANCE_SVC_WEB_URL".to_string(), "http://attacker.invalid".to_string());
        plan.workload = RuntimePlanWorkload::Compound { services: vec![service] };
        assert!(validate_runtime_plan(&plan).unwrap_err().to_string().contains("reserved APPLIANCE_SVC_ prefix"));
    }

    #[test]
    fn compound_plan_rejects_depth_and_health_ranges_at_the_engine_boundary() {
        let mut plan = valid_runtime_plan();
        let mut service = runtime_service("api", &[]);
        service.path = vec!["too".to_string(), "deep".to_string(), "api".to_string()];
        plan.workload = RuntimePlanWorkload::Compound { services: vec![service] };
        assert!(validate_runtime_plan(&plan).unwrap_err().to_string().contains("depth two"));

        let RuntimePlanWorkload::Compound { services } = &mut plan.workload else {
            unreachable!();
        };
        services[0].path = vec!["api".to_string()];
        services[0].health = Some(RuntimeServiceHealth::Tcp {
            port: 9_000,
            interval_seconds: 1,
            timeout_seconds: 2,
            failure_threshold: 3,
        });
        assert!(validate_runtime_plan(&plan).unwrap_err().to_string().contains("health timing"));
    }

    #[test]
    fn only_a_start_that_failed_is_begun_again() {
        use bringup::{Bringup, Phase};
        let last = |phase, detail: &str| {
            Some(Bringup { phase, detail: Some(detail.to_string()), since: 0 })
        };
        assert_eq!(
            why_start_failed(last(Phase::Failed, "the port is taken\nNext: free it")).as_deref(),
            Some("the port is taken")
        );
        assert_eq!(why_start_failed(last(Phase::Failed, "")).as_deref(), Some("it did not say why"));
        for phase in [Phase::Booting, Phase::Ingress, Phase::Ready] {
            assert_eq!(why_start_failed(last(phase, "x")), None);
        }
        assert_eq!(why_start_failed(None), None);
    }

    #[test]
    fn only_the_host_of_a_failed_vm_is_stopped() {
        let name = "failed-start";
        let paths = VmPaths::for_name(name);
        let end = || {
            let stopped = std::cell::Cell::new(None);
            let result = end_failed_start(name, || bringup::read(&paths.dir), |pid| {
                stopped.set(Some(pid));
                Ok(())
            });
            (result.map_err(|error| error.to_string()), stopped.get())
        };
        let mut host = store::stand_in::host(name, "/opt/bin/appliance-vm");
        // One that did not fail goes on.
        bringup::set(&paths.dir, bringup::Phase::Booting, None);
        assert_eq!(end(), (Ok(()), None));
        bringup::set(&paths.dir, bringup::Phase::Failed, Some("why".into()));
        assert_eq!(end(), (Ok(()), Some(host.id() as i32)));
        host.kill().unwrap();
        host.wait().unwrap();
        assert_eq!(end(), (Ok(()), None));

        // The next one comes just after this was read, which is not of it.
        for is_first_there in [false, true] {
            let first = is_first_there.then(|| store::stand_in::host(name, "/opt/bin/appliance-vm"));
            let next = std::cell::RefCell::new(None);
            let last = || {
                let last = bringup::read(&paths.dir);
                if let Some(mut first) = first {
                    first.kill().unwrap();
                    first.wait().unwrap();
                }
                next.replace(Some(store::stand_in::host(name, "/opt/bin/appliance-vm")));
                last
            };
            end_failed_start(name, last, |_| bail!("it was stopped")).unwrap();
            let mut next = next.take().unwrap();
            assert_eq!(store::read_live_pid(name), Some(next.id() as i32));
            next.kill().unwrap();
            next.wait().unwrap();
        }

        // Another process has its number: it is left alone, and the VM does not run.
        store::stand_in::leave_pidfile(name, std::process::id());
        assert_eq!(end(), (Ok(()), None));
        assert_eq!(store::read_live_pid(name), None);

        for damaged in ["", "12x", "0"] {
            std::fs::write(paths.pidfile(), damaged).unwrap();
            let (result, stopped) = end();
            let error = result.unwrap_err();
            assert!(error.contains("failed: why") && error.contains("nothing was stopped"), "{error}");
            assert!(stopped.is_none() && paths.pidfile().exists());
        }
        #[cfg(unix)]
        {
            let mut unknown = store::stand_in::host(name, "/opt/bin/their-engine");
            let (result, stopped) = end();
            assert!(result.unwrap_err().contains("not known whether") && stopped.is_none());
            unknown.kill().unwrap();
            unknown.wait().unwrap();
        }
        std::fs::remove_dir_all(&paths.dir).unwrap();
    }

    #[test]
    fn a_vm_that_cannot_be_stopped_keeps_its_settings() {
        let name = "promoted";
        let pidfile = VmPaths::for_name(name).pidfile();
        let mut spec = ensure_spec(name).unwrap();
        spec.cluster = false;
        store::save_spec(&spec).unwrap();
        spec.cluster = true;
        let is_cluster = || store::load_spec(name).unwrap().unwrap().cluster;
        let save = |cluster_enabled| {
            let stopped = std::cell::Cell::new(None);
            let result = save_changed(name, &spec, cluster_enabled, |pid| {
                assert!(!is_cluster());
                stopped.set(Some(pid));
                Ok(())
            });
            (result.map_err(|error| error.to_string()), stopped.get())
        };
        let refused = |why: &str| {
            let (result, stopped) = save(true);
            let error = result.unwrap_err();
            assert!(error.contains(why) && stopped.is_none() && !is_cluster(), "{error}");
        };

        std::fs::write(&pidfile, "12x").unwrap();
        refused("nothing was stopped");
        #[cfg(unix)]
        {
            let mut unknown = store::stand_in::host(name, "/opt/bin/their-engine");
            refused("not known whether");
            unknown.kill().unwrap();
            unknown.wait().unwrap();
        }
        // Another program has the number, while a process is starting the VM.
        let starts = store::host(name).unwrap();
        store::stand_in::leave_pidfile(name, std::process::id());
        refused("just now");
        drop(starts);
        assert!(save_changed(name, &spec, true, |_| bail!("no")).is_ok() && is_cluster());

        let mut before = spec.clone();
        before.cluster = false;
        store::save_spec(&before).unwrap();
        let mut host = store::stand_in::host(name, "/opt/bin/appliance-vm");
        // Whatever else changes needs no stop.
        assert_eq!(save(false), (Ok(()), None));
        assert!(is_cluster());
        store::save_spec(&before).unwrap();
        assert_eq!(save(true), (Ok(()), Some(host.id() as i32)));
        assert!(is_cluster());
        // The settings of this one in the folder of another, which does not run.
        save_changed("promoted-copy", &spec, true, |_| bail!("another one was stopped")).unwrap();
        host.kill().unwrap();
        host.wait().unwrap();
        std::fs::remove_dir_all(VmPaths::for_name(name).dir).unwrap();
    }

    #[test]
    fn only_the_host_of_a_vm_is_stopped() {
        let name = "stopped";
        let paths = VmPaths::for_name(name);
        let stop = || {
            let stopped = std::cell::Cell::new(None);
            let result = stop_host(name, |pid| {
                stopped.set(Some(pid));
                Ok(())
            });
            (result.map_err(|error| error.to_string()), stopped.get())
        };
        // There is none.
        assert_eq!(stop(), (Ok(()), None));

        let mut host = store::stand_in::host(name, "/opt/bin/appliance-vm");
        let pid = Some(host.id() as i32);
        assert_eq!((stop(), store::read_live_pid(name)), ((Ok(()), pid), pid));
        host.kill().unwrap();
        host.wait().unwrap();
        assert_eq!(stop(), (Ok(()), None));

        // Its number is of another program by now.
        let mut other = store::stand_in::other();
        store::stand_in::leave_pidfile(name, other.id());
        assert_eq!(stop(), (Ok(()), None));
        assert!(!paths.pidfile().exists() && other.try_wait().unwrap().is_none());
        other.kill().unwrap();
        other.wait().unwrap();

        // One that may be it stays, and so does what tells of it.
        #[cfg(unix)]
        {
            let mut unknown = store::stand_in::host(name, "/opt/bin/their-engine");
            let (result, stopped) = stop();
            assert!(result.unwrap_err().contains("not known whether") && stopped.is_none());
            assert_eq!(store::read_live_pid(name), Some(unknown.id() as i32));
            unknown.kill().unwrap();
            unknown.wait().unwrap();
        }

        // Nothing tells which one it is.
        for damaged in ["", "12x", "1", "0", "-1", "-4321"] {
            std::fs::write(paths.pidfile(), damaged).unwrap();
            let (result, stopped) = stop();
            assert!(result.unwrap_err().contains("nothing was stopped") && stopped.is_none(), "{damaged:?}");
            assert!(paths.pidfile().exists());
        }

        // Never the one that asks, not even if it looks like the host.
        let own = std::process::id();
        std::fs::write(paths.pidfile(), own.to_string()).unwrap();
        assert_eq!(stop(), (Ok(()), None));
        assert_eq!(other_than_this(own as i32, Some(true)), Some(false));
        assert_eq!(other_than_this(own as i32 + 1, Some(true)), Some(true));
        std::fs::remove_dir_all(&paths.dir).unwrap();
    }

    /// Where the file system says that they are one.
    #[cfg(unix)]
    #[test]
    fn a_vm_is_stopped_under_each_way_to_write_its_name() {
        let (name, other) = ("one-shop", "One-Shop");
        let mut host = store::stand_in::host(name, "/opt/bin/appliance-vm");
        let pid = Some(host.id() as i32);
        if store::read_live_pid(other) == pid {
            let stopped = std::cell::Cell::new(None);
            stop_host(other, |pid| {
                stopped.set(Some(pid));
                Ok(())
            })
            .unwrap();
            assert_eq!(stopped.get(), pid);
        }
        host.kill().unwrap();
        host.wait().unwrap();
        std::fs::remove_dir_all(VmPaths::for_name(name).dir).unwrap();
    }

    /// Says that it can start VMs, and starts none.
    struct NoBackend;

    impl backend::VmBackend for NoBackend {
        fn name(&self) -> &'static str {
            "none"
        }
        fn readiness(&self) -> Result<Option<&'static str>> {
            Ok(None)
        }
        fn run_foreground(&self, _: &VmSpec) -> Result<()> {
            unreachable!("no test starts a VM")
        }
    }

    /// The files that tell of a VM's process, without its pidfile.
    fn told_by(paths: &VmPaths) -> Vec<std::path::PathBuf> {
        let bringup = paths.dir.join("bringup.json");
        vec![paths.stop_request(), paths.kubeconfig(), paths.agent_ready(), paths.core_ready(), paths.guest_ip(), bringup]
    }

    fn leave_all(paths: &VmPaths) {
        std::fs::create_dir_all(&paths.dir).unwrap();
        bringup::set(&paths.dir, bringup::Phase::Ready, None);
        let files = told_by(paths);
        files[..5].iter().for_each(|file| std::fs::write(file, "of this one").unwrap());
        assert!(files.iter().all(|file| file.exists()));
    }

    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Vm {
        Preparing,
        /// While the pidfile has the number of another program.
        PreparingReused,
        Ending,
        Running,
        /// By an engine that takes no lock.
        RunningOld,
        /// By a program that may be an engine.
        #[cfg(unix)]
        Unknown,
        Gone,
        /// Another program has the number of its process.
        Reused,
        /// The process that starts it has that number.
        ReusedHere,
    }

    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Does {
        /// `run`, as far as to its downloads.
        Prepare,
        /// `run`, when it has all that a start needs.
        Show,
        /// What `up` and `start` do before they start a `run`.
        Forget,
        Delete,
    }

    /// The rule at `store::Host`, for each that does something with each kind of VM.
    #[test]
    fn only_the_one_host_of_a_vm_touches_its_files() {
        let vms = [
            Vm::Preparing,
            Vm::PreparingReused,
            Vm::Ending,
            Vm::Running,
            Vm::RunningOld,
            #[cfg(unix)]
            Vm::Unknown,
            Vm::Gone,
            Vm::Reused,
            Vm::ReusedHere,
        ];
        std::thread::scope(|scope| {
            for vm in vms {
                for does in [Does::Prepare, Does::Show, Does::Forget, Does::Delete] {
                    scope.spawn(move || one_with_another(vm, does));
                }
            }
        });
    }

    fn one_with_another(vm: Vm, does: Does) {
        let what = format!("{vm:?}, {does:?}");
        let name = &format!("pair-{vm:?}-{does:?}").to_lowercase();
        let paths = VmPaths::for_name(name);
        let lock = matches!(vm, Vm::Preparing | Vm::PreparingReused | Vm::Ending | Vm::Running).then(|| store::host(name).unwrap());
        leave_all(&paths);
        let mut process = match vm {
            Vm::Running | Vm::RunningOld => Some(store::stand_in::host(name, "/opt/bin/appliance-vm")),
            #[cfg(unix)]
            Vm::Unknown => Some(store::stand_in::host(name, "/opt/bin/their-engine")),
            Vm::PreparingReused | Vm::Gone | Vm::Reused => Some(store::stand_in::other()),
            _ => None,
        };
        match vm {
            Vm::PreparingReused | Vm::Gone | Vm::Reused => store::stand_in::leave_pidfile(name, process.as_ref().unwrap().id()),
            Vm::ReusedHere => store::stand_in::leave_pidfile(name, std::process::id()),
            _ => {}
        }
        if vm == Vm::Gone {
            process.as_mut().unwrap().kill().unwrap();
            process.as_mut().unwrap().wait().unwrap();
        }
        // It ends while the other one waits.
        let lock = if vm == Vm::Ending {
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(300));
                drop(lock);
            });
            None
        } else {
            lock
        };

        let pidfile = || std::fs::read_to_string(paths.pidfile()).ok();
        let left = || told_by(&paths).iter().filter(|file| file.exists()).count();
        let before = pidfile();
        let result = match does {
            Does::Prepare => run_host(name, &NoBackend, |_| bail!("no connection")),
            Does::Show => store::host(name).and_then(|host| {
                host.show()?;
                // It is not another one itself.
                store::refuse_another_host(name)
            }),
            Does::Forget => store::host(name).and_then(|host| host.forget_last_start()),
            Does::Delete => store::host(name).map(drop),
        };
        let said = result.err().map(|error| error.to_string()).unwrap_or_default();
        let refused = match vm {
            Vm::Preparing => "another process is starting the VM",
            Vm::PreparingReused | Vm::Running | Vm::RunningOld => "is already running",
            #[cfg(unix)]
            Vm::Unknown => "It is not known whether",
            _ => "",
        };
        let expected = if refused.is_empty() && does == Does::Prepare { "no connection" } else { refused };
        assert!(said.contains(expected) && said.is_empty() == expected.is_empty(), "{what}: {said}");
        // Only who has become its host has changed anything.
        let after = match does {
            Does::Show if refused.is_empty() => (Some(std::process::id().to_string()), 5),
            Does::Forget if refused.is_empty() => (None, 1),
            _ => (before, 6),
        };
        assert_eq!((pidfile(), left()), after, "{what}");
        assert_eq!(paths.stop_request().exists(), does != Does::Show || !refused.is_empty(), "{what}");
        if let Some(mut process) = process {
            assert_eq!(process.try_wait().unwrap().is_none(), vm != Vm::Gone, "{what}");
            let _ = process.kill();
            process.wait().unwrap();
        }
        drop(lock);
        std::fs::remove_dir_all(&paths.dir).unwrap();
    }

    /// An engine that takes no lock can come at any time.
    #[test]
    fn an_older_engine_that_came_in_the_meantime_is_left_alone() {
        for shows in [true, false] {
            let name = &format!("old-host-later-{shows}");
            let paths = VmPaths::for_name(name);
            let old = std::cell::RefCell::new(None);
            let comes = || {
                old.replace(Some(store::stand_in::host(name, "/opt/bin/appliance-vm")));
                leave_all(&paths);
            };
            let result = if shows {
                run_host(name, &NoBackend, |_| {
                    comes();
                    Ok(())
                })
            } else {
                let host = store::host(name).unwrap();
                comes();
                host.forget_last_start()
            };
            assert!(result.unwrap_err().to_string().contains("already running"));
            let mut old = old.take().unwrap();
            assert_eq!(store::read_live_pid(name), Some(old.id() as i32));
            assert!(told_by(&paths).iter().all(|file| file.exists()));
            old.kill().unwrap();
            old.wait().unwrap();
            std::fs::remove_dir_all(&paths.dir).unwrap();
        }
    }

    /// Where the file system says that they are one.
    #[cfg(unix)]
    #[test]
    fn a_vm_runs_once_under_each_way_to_write_its_name() {
        let (name, other) = ("two-shop", "Two-Shop");
        let mut old = store::stand_in::host(name, "/opt/bin/appliance-vm");
        if store::read_live_pid(other) == Some(old.id() as i32) {
            assert!(store::host(other).unwrap_err().to_string().contains("already running"));
        }
        old.kill().unwrap();
        old.wait().unwrap();
        std::fs::remove_dir_all(VmPaths::for_name(name).dir).unwrap();
    }

    #[test]
    fn up_readiness_needs_marker_and_terminal_ready_phase() {
        use bringup::Phase;
        // The happy exit: Ready phase + marker on disk.
        assert!(up_bringup_ready(Some(Phase::Ready), true));
        // F1 contract: kubeconfig.yaml now lands at ClusterApi, BEFORE the
        // last-mile waits — the marker alone (mid-Ingress, or after a
        // last-mile failure) must NOT read as ready.
        assert!(!up_bringup_ready(Some(Phase::ClusterApi), true));
        assert!(!up_bringup_ready(Some(Phase::Ingress), true));
        assert!(!up_bringup_ready(Some(Phase::Failed), true));
        // Ready phase without the marker isn't ready either (the marker is
        // the file the rest of the CLI consumes).
        assert!(!up_bringup_ready(Some(Phase::Ready), false));
        // No readable bring-up state (pre-phase-reporting engine still
        // hosting the VM): the marker alone decides, the old contract.
        assert!(up_bringup_ready(None, true));
        assert!(!up_bringup_ready(None, false));
    }
}
