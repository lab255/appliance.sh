use crate::spec::VmSpec;
use anyhow::Result;
#[cfg(any(windows, test))]
use std::process::{Command, Output, Stdio};

pub mod runtime_guest;
#[cfg(any(windows, test))]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(any(windows, test))]
use std::time::{Duration, Instant};

#[cfg(target_os = "linux")]
pub mod kvm;
#[cfg(target_os = "macos")]
pub mod vz;
#[cfg(target_os = "windows")]
pub mod wsl;
#[cfg(target_os = "windows")]
pub(crate) use wsl::WSL_CONF;

/// Platform-neutral gate for the WSL clock-sync worker, kept here so the
/// no-revival invariant is tested on every host.
#[cfg(any(windows, test))]
pub(super) fn clock_sync_should_tick(stop: &AtomicBool) -> bool {
    !stop.load(Ordering::Acquire)
}

/// Wait until the foreground owner exits, bounded by the caller's deadline.
/// The injected seams keep the WSL destroy ordering testable on every host.
#[cfg(any(windows, test))]
pub(super) fn wait_for_foreground_exit<D, P>(mut deadline_reached: D, mut foreground_live: P)
where
    D: FnMut() -> bool,
    P: FnMut() -> bool,
{
    while foreground_live() {
        if deadline_reached() {
            break;
        }
    }
}

/// Wait until `attempt` succeeds, for at most `timeout`. Each attempt is told
/// how long it may take, so one that hangs can be given up and tried again.
#[cfg(any(windows, test))]
pub(super) fn wait_for_login<F>(timeout: Duration, mut attempt: F) -> Result<()>
where
    F: FnMut(Duration) -> Result<(), String>,
{
    const ATTEMPT_LIMIT: Duration = Duration::from_secs(20);
    const PAUSE: Duration = Duration::from_millis(250);
    let deadline = Instant::now() + timeout;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let Err(reason) = attempt(left.min(ATTEMPT_LIMIT)) else {
            return Ok(());
        };
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            anyhow::bail!(
                "the VM is running, but its normal user could not log in with a writable home within {}s. Last try: {reason}",
                timeout.as_secs()
            );
        }
        std::thread::sleep(PAUSE.min(left));
    }
}

/// `Command::output`, but a program still running after `limit` is ended.
#[cfg(any(windows, test))]
pub(super) fn output_within(cmd: &mut Command, limit: Duration) -> Result<Output, String> {
    let deadline = Instant::now() + limit;
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| error.to_string())?;
    while child.try_wait().map_err(|error| error.to_string())?.is_none() {
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("no answer within {}s", limit.as_secs()));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    child.wait_with_output().map_err(|error| error.to_string())
}

/// The seam between everything platform-neutral (CLI, state store,
/// image cache, guest provisioning) and the hypervisor underneath.
/// One implementation per platform:
///
///   macOS   → Virtualization.framework, in-process (vz)
///   Linux   → KVM (kvm — scaffold, reports unavailable)
///   Windows → WSL2-managed distro (wsl — scaffold, reports unavailable)
///
/// A backend's whole job is "boot this kernel with these devices and
/// keep it running until asked to stop". `run_foreground` hosts the VM
/// in the *current* process and blocks until shutdown; the detached
/// `start` flow (spawn self with `run`) lives above the trait so every
/// backend gets identical daemon semantics for free.
pub trait VmBackend {
    fn name(&self) -> &'static str;

    /// Err with an actionable message when the backend can't work on
    /// this machine (missing hypervisor, no entitlement, no /dev/kvm).
    fn availability(&self) -> Result<()>;

    /// Host the VM in this process; return once the guest has stopped.
    /// Implementations install their own SIGTERM handling so `stop`
    /// (signal to the pidfile's process) triggers a graceful shutdown —
    /// on Windows (no SIGTERM) the stop channel is the per-VM
    /// `stop.request` file the parking loop polls.
    fn run_foreground(&self, spec: &VmSpec) -> Result<()>;

    /// Tear down backend-owned state when a VM is deleted, beyond the
    /// VM dir the store removes. Default: nothing (vz/kvm keep all
    /// their state in the VM dir). The WSL2 backend unregisters the
    /// imported distro, which deletes its VHDX.
    fn destroy(&self, _name: &str) -> Result<()> {
        Ok(())
    }
}

/// Stable backend name for platform-neutral policy resolution.
pub const fn platform_backend_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "vz"
    } else if cfg!(target_os = "windows") {
        "wsl"
    } else {
        "kvm"
    }
}

/// The platform's backend.
pub fn platform_backend() -> Box<dyn VmBackend> {
    #[cfg(target_os = "macos")]
    {
        Box::new(vz::VzBackend)
    }
    #[cfg(target_os = "linux")]
    {
        Box::new(kvm::KvmBackend)
    }
    #[cfg(target_os = "windows")]
    {
        Box::new(wsl::WslBackend)
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clock_sync_never_invokes_after_stop_is_set() {
        let stop = AtomicBool::new(false);
        let mut invocations = 0;
        if clock_sync_should_tick(&stop) {
            invocations += 1;
        }
        stop.store(true, Ordering::Release);
        if clock_sync_should_tick(&stop) {
            invocations += 1;
        }
        assert_eq!(invocations, 1);
    }

    #[test]
    fn login_wait_retries_until_the_user_can_log_in() {
        let mut attempts = 0;
        wait_for_login(Duration::from_secs(60), |limit| {
            assert!(limit <= Duration::from_secs(20));
            attempts += 1;
            if attempts < 3 { Err("no such user".to_string()) } else { Ok(()) }
        })
        .unwrap();
        assert_eq!(attempts, 3);
    }

    #[test]
    fn login_wait_ends_and_says_why() {
        let error = wait_for_login(Duration::from_millis(1), |_| Err("no such user".to_string()))
            .unwrap_err()
            .to_string();
        assert!(error.contains("could not log in with a writable home"), "{error}");
        assert!(error.ends_with("Last try: no such user"), "{error}");
    }

    #[cfg(unix)]
    #[test]
    fn a_hanging_program_is_ended_and_a_finished_one_keeps_its_output() {
        let started = Instant::now();
        let error = output_within(Command::new("sleep").arg("30"), Duration::from_millis(50)).unwrap_err();
        assert!(error.contains("no answer"), "{error}");
        assert!(started.elapsed() < Duration::from_secs(10));

        let mut cmd = Command::new("sh");
        let out = output_within(cmd.args(["-c", "echo said; exit 3"]), Duration::from_secs(20)).unwrap();
        assert_eq!((out.status.code(), out.stdout.as_slice()), (Some(3), b"said\n".as_slice()));
    }

    #[test]
    fn foreground_exit_wait_is_bounded_by_deadline() {
        let mut deadline_probes = 0;
        let mut live_probes = 0;
        wait_for_foreground_exit(
            || {
                deadline_probes += 1;
                deadline_probes == 2
            },
            || {
                live_probes += 1;
                true
            },
        );
        assert_eq!(deadline_probes, 2);
        assert_eq!(live_probes, 2);
    }

    #[test]
    fn foreground_exit_wait_stops_when_pidfile_clears_early() {
        let mut deadline_probes = 0;
        let mut live_probes = 0;
        wait_for_foreground_exit(
            || {
                deadline_probes += 1;
                false
            },
            || {
                live_probes += 1;
                live_probes < 2
            },
        );
        assert_eq!(deadline_probes, 1);
        assert_eq!(live_probes, 2);
    }
}
