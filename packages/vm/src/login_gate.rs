//! When a Windows VM is really usable: this boot has set itself up, and the
//! normal user can log in and write to its home. Nothing here depends on
//! Windows, so the rules are tested on every system.

use std::io::Read;
use std::process::{Command, ExitStatus, Output, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

use crate::shell::MAX_ANSWER;

/// Where the bootstrap says which boot it has finished setting up. A distro
/// keeps its user and files, so without this a restart looks ready too early:
/// before the shared folder is mounted over the home, for example.
const BOOT_FILE: &str = "/run/appliance-boot";

/// Printed only after the write. A profile that ends the login early also ends
/// it with success, so the exit code alone proves nothing.
const WRITTEN: &str = "appliance-login-written";

const ATTEMPT_LIMIT: Duration = Duration::from_secs(20);
const PAUSE: Duration = Duration::from_millis(250);

/// Why one attempt did not count.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Miss {
    Said(String),
    NoAnswer,
}

/// A name for this boot. The host passes it to the bootstrap, which passes it
/// back through `BOOT_FILE`.
pub(crate) fn new_boot() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |time| time.as_nanos());
    format!("{}-{now}", std::process::id())
}

/// The check, run as the normal user in a login shell. Without a `boot` (a VM
/// that an older engine started has none) it covers only the login.
pub(crate) fn probe(boot: Option<&str>) -> String {
    probe_with(BOOT_FILE, boot)
}

fn probe_with(boot_file: &str, boot: Option<&str>) -> String {
    let set_up = boot.map_or(String::new(), |boot| {
        format!(
            "[ \"$(cat {boot_file} 2>/dev/null)\" = '{boot}' ] || {{ echo 'the VM is still being set up' >&2; exit 1; }}; "
        )
    });
    // Really writes: permission bits say nothing about a read-only folder.
    format!("{set_up}T=$(mktemp \"$HOME/.appliance-login.XXXXXX\") && rm -f \"$T\" && printf '\\n%s\\n' {WRITTEN}")
}

/// Judge a finished attempt.
pub(crate) fn judge(success: bool, stdout: &str, stderr: &str) -> Result<(), Miss> {
    if success && stdout.lines().any(|line| line.trim() == WRITTEN) {
        return Ok(());
    }
    let said = [stderr.trim(), stdout.trim()]
        .into_iter()
        .find(|text| !text.is_empty());
    Err(Miss::Said(match (said, success) {
        (Some(said), false) => said.to_string(),
        (None, false) => "the login failed without a message".to_string(),
        (said, true) => format!(
            "the login ended before the check ran; look at the user's shell profile{}",
            said.map(|said| format!(" ({said})")).unwrap_or_default()
        ),
    }))
}

/// Try until `attempt` succeeds, for at most `timeout`. Each attempt is told
/// how long it may take. The error is for the person waiting.
pub(crate) fn wait<F>(timeout: Duration, mut attempt: F) -> Result<(), String>
where
    F: FnMut(Duration) -> Result<(), Miss>,
{
    let deadline = Instant::now() + timeout;
    let mut said = None;
    let mut silent = false;
    loop {
        let limit = deadline
            .saturating_duration_since(Instant::now())
            .min(ATTEMPT_LIMIT);
        match attempt(limit) {
            Ok(()) => return Ok(()),
            Err(Miss::Said(reason)) => {
                said = Some(reason);
                silent = false;
            }
            // Silence means something only if the attempt had its full time.
            Err(Miss::NoAnswer) => silent |= limit == ATTEMPT_LIMIT,
        }
        if deadline.saturating_duration_since(Instant::now()) > PAUSE {
            std::thread::sleep(PAUSE);
            if Instant::now() < deadline {
                continue;
            }
        }
        let reason = match (said, silent) {
            (Some(said), false) => format!("Last error: {said}"),
            (Some(said), true) => format!("It stopped answering. Before that: {said}"),
            (None, _) => "The login did not answer".to_string(),
        };
        return Err(format!(
            "the VM is running, but its normal user could not log in and write to its home within {}s. {reason}",
            timeout.as_secs()
        ));
    }
}

/// `up` found the VM running, perhaps started by an engine that said ready
/// without looking at the login. Look now, and leave the VM alone either way.
pub(crate) fn recheck<F>(
    name: &str,
    already_running: bool,
    left: Duration,
    attempt: F,
) -> Result<(), String>
where
    F: FnMut(Duration) -> Result<(), Miss>,
{
    if !already_running {
        return Ok(());
    }
    // Even with no time left, one attempt needs a moment to mean anything.
    wait(left.max(Duration::from_secs(2)), attempt).map_err(|error| {
        format!(
            "{error}\nVM '{name}' was already running and was left as it is. If this stays, save your work and restart it: `appliance vm stop`, then `appliance vm up`."
        )
    })
}

/// For ending a program, and for reading the rest of what it said.
const GRACE: Duration = Duration::from_secs(1);

/// `Command::output`, but a program still running after `limit` is ended.
pub(crate) fn output_within(cmd: &mut Command, limit: Duration) -> Result<Output, Miss> {
    let failed = |error: std::io::Error| Miss::Said(error.to_string());
    let deadline = Instant::now() + limit;
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(failed)?;
    // Read while it runs: a full pipe would stop it from ever ending.
    let stdout = read_all(child.stdout.take().expect("piped"));
    let stderr = read_all(child.stderr.take().expect("piped"));
    let status = ended_by(deadline, || child.try_wait()).inspect_err(|_| {
        let _ = child.kill();
        // Not for ever: ending it may have failed.
        let _ = ended_by(Instant::now() + GRACE, || child.try_wait());
    })?;
    // Something it started may still hold the pipes.
    let deadline = Instant::now() + GRACE;
    let rest = |pipe: Receiver<Vec<u8>>| {
        let left = deadline.saturating_duration_since(Instant::now());
        let all = pipe.recv_timeout(left).map_err(|_| Miss::NoAnswer)?;
        if all.len() >= MAX_ANSWER {
            return Err(Miss::Said("the answer is too long".to_string()));
        }
        Ok(all)
    };
    Ok(Output { status, stdout: rest(stdout)?, stderr: rest(stderr)? })
}

/// Ask `poll` until the program has ended, or the deadline is there.
fn ended_by(
    deadline: Instant,
    mut poll: impl FnMut() -> std::io::Result<Option<ExitStatus>>,
) -> Result<ExitStatus, Miss> {
    loop {
        if let Some(status) = poll().map_err(|error| Miss::Said(error.to_string()))? {
            return Ok(status);
        }
        if Instant::now() >= deadline {
            return Err(Miss::NoAnswer);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn read_all(pipe: impl Read + Send + 'static) -> Receiver<Vec<u8>> {
    let (send, receive) = channel();
    std::thread::spawn(move || {
        let mut all = Vec::new();
        let _ = pipe.take(MAX_ANSWER as u64).read_to_end(&mut all);
        let _ = send.send(all);
    });
    receive
}

#[cfg(test)]
mod tests {
    use super::*;

    fn said(text: &str) -> Result<(), Miss> {
        Err(Miss::Said(text.to_string()))
    }

    /// `sh`, also on Windows, where Git brings one.
    fn sh(script: &str, home: &std::path::Path) -> Output {
        let shell = if cfg!(windows) {
            std::path::PathBuf::from(std::env::var_os("ProgramFiles").unwrap())
                .join("Git/bin/sh.exe")
        } else {
            "/bin/sh".into()
        };
        let mut cmd = Command::new(shell);
        // Relative paths mean the same to both systems.
        cmd.args(["-c", script]).current_dir(home).env("HOME", ".");
        output_within(&mut cmd, Duration::from_secs(60)).unwrap()
    }

    fn judged(output: &Output) -> Result<(), Miss> {
        judge(
            output.status.success(),
            &String::from_utf8_lossy(&output.stdout),
            &String::from_utf8_lossy(&output.stderr),
        )
    }

    #[test]
    fn ready_only_once_this_boot_is_set_up_and_the_home_was_written() {
        let home = std::env::temp_dir().join(format!("appliance-login-{}", new_boot()));
        std::fs::create_dir(&home).unwrap();
        assert!(probe(Some("boot-2")).contains(&format!("cat {BOOT_FILE} ")));
        let probe = probe_with("boot", Some("boot-2"));
        let still = said("the VM is still being set up");

        assert_eq!(judged(&sh(&probe, &home)), still, "no boot has finished");
        std::fs::write(home.join("boot"), "boot-1\n").unwrap();
        assert_eq!(
            judged(&sh(&probe, &home)),
            still,
            "only the boot before this one has"
        );
        std::fs::write(home.join("boot"), "boot-2\n").unwrap();
        assert_eq!(judged(&sh(&probe, &home)), Ok(()));
        let left: Vec<_> = std::fs::read_dir(&home)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(left, ["boot"], "the check cleans up");

        // An older engine's VM never says which boot it finished.
        std::fs::remove_file(home.join("boot")).unwrap();
        assert_eq!(judged(&sh(&probe_with("boot", None), &home)), Ok(()));

        let no_home = format!("HOME=./missing; {}", probe_with("boot", None));
        assert!(matches!(judged(&sh(&no_home, &home)), Err(Miss::Said(_))));
        // What `exit` in the user's profile does.
        let ended = format!("echo welcome; exit 0; {probe}");
        let Err(Miss::Said(reason)) = judged(&sh(&ended, &home)) else {
            panic!("counted as a login")
        };
        assert!(
            reason.contains("before the check ran") && reason.contains("welcome"),
            "{reason}"
        );
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn a_login_counts_only_with_its_confirmation() {
        assert_eq!(
            judge(true, &format!("welcome\r\n{WRITTEN}\r\n"), "a warning"),
            Ok(())
        );
        assert!(judge(false, WRITTEN, "").is_err());
        assert!(judge(true, "", "").is_err());
        assert!(judge(true, &format!("echo {WRITTEN}"), "").is_err());
        assert_eq!(
            judge(false, "User not found.\n", ""),
            said("User not found.")
        );
        assert_eq!(
            judge(false, "noise", "mktemp: Read-only file system\n"),
            said("mktemp: Read-only file system")
        );
    }

    /// The bootstrap is Windows code, so read it as text elsewhere.
    #[test]
    fn the_bootstrap_reports_its_boot_after_everything_else() {
        let source = include_str!("backend/wsl.rs").replace('\r', "");
        let script = source
            .split_once("const WSL_BOOTSTRAP: &str = r#\"")
            .unwrap()
            .1;
        let script = script.split_once("\"#;").unwrap().0;
        assert!(script.contains("\nBOOT=$1\n"));
        let (before, after) = script.split_once("printf '%s\\n' \"$BOOT\"").unwrap();
        for block in [
            "__APP_USER_PROVISION__",
            "__DEV_PROVISION__",
            "__RUNTIME_PROVISION__",
            "__DOCKER_PROVISION__",
            "__K3S_PROVISION__",
            "__APISERVER_PROVISION__",
        ] {
            assert!(
                before.contains(&format!("\n{block}\n")),
                "{block} runs after the report"
            );
        }
        let lines: Vec<_> = after
            .lines()
            .filter(|line| !line.starts_with('#'))
            .collect();
        assert_eq!(
            lines,
            [
                format!(" > {BOOT_FILE}").as_str(),
                &format!("chmod 0644 {BOOT_FILE}"),
                "while :; do sleep 3600; done"
            ]
        );
    }

    #[test]
    fn the_wait_retries_until_the_login_works() {
        let mut attempts = 0;
        wait(Duration::from_secs(60), |limit| {
            assert_eq!(limit, ATTEMPT_LIMIT);
            attempts += 1;
            if attempts < 3 {
                said("no such user")
            } else {
                Ok(())
            }
        })
        .unwrap();
        assert_eq!(attempts, 3);
    }

    #[test]
    fn the_wait_keeps_the_useful_error_and_its_time_limit() {
        // Like a real login: too slow for the time that is left at the end.
        let timeout = Duration::from_millis(900);
        let started = Instant::now();
        let mut limits = Vec::new();
        let error = wait(timeout, |limit| {
            limits.push(limit);
            if limit < Duration::from_millis(500) {
                std::thread::sleep(limit);
                return Err(Miss::NoAnswer);
            }
            said("no such user")
        })
        .unwrap_err();
        assert!(
            limits.len() > 1 && limits.iter().all(|limit| !limit.is_zero()),
            "{limits:?}"
        );
        assert!(error.ends_with("Last error: no such user"), "{error}");
        assert!(started.elapsed() < timeout + Duration::from_secs(1));

        let error = wait(Duration::from_millis(1), |_| Err(Miss::NoAnswer)).unwrap_err();
        assert!(error.ends_with("The login did not answer"), "{error}");
    }

    #[test]
    fn a_vm_that_was_already_running_is_checked_and_left_alone() {
        recheck("mine", false, Duration::ZERO, |_| {
            panic!("this `up` started it")
        })
        .unwrap();

        let mut attempts = 0;
        recheck("mine", true, Duration::ZERO, |limit| {
            attempts += 1;
            assert!(
                limit > Duration::from_secs(1),
                "too short to mean anything: {limit:?}"
            );
            Ok(())
        })
        .unwrap();
        assert_eq!(attempts, 1);

        let error = recheck("mine", true, Duration::ZERO, |_| said("no such user")).unwrap_err();
        assert!(
            error.contains("no such user")
                && error.contains("'mine' was already running and was left as it is"),
            "{error}"
        );
    }

    #[test]
    fn more_output_than_a_pipe_holds_does_not_stop_the_program() {
        let home = std::env::temp_dir().join(format!("appliance-output-{}", new_boot()));
        std::fs::create_dir(&home).unwrap();
        let output = sh("i=0; while [ $i -lt 4000 ]; do echo 0123456789012345678901234567890123456789; i=$((i+1)); done; echo end >&2", &home);
        assert!(output.status.success());
        assert_eq!((output.stdout.len(), output.stderr.as_slice()), (4000 * 41, b"end\n".as_slice()));
        std::fs::remove_dir(home).unwrap();
    }

    #[test]
    fn a_hanging_program_is_ended() {
        let mut cmd = if cfg!(windows) {
            Command::new("ping")
        } else {
            Command::new("sleep")
        };
        cmd.args(if cfg!(windows) {
            ["-n", "30", "127.0.0.1"].as_slice()
        } else {
            ["30"].as_slice()
        });
        let started = Instant::now();
        assert_eq!(
            output_within(&mut cmd, Duration::from_millis(50)).unwrap_err(),
            Miss::NoAnswer
        );
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn waiting_ends_at_the_deadline_or_with_an_error() {
        let started = Instant::now();
        assert_eq!(ended_by(started + Duration::from_millis(50), || Ok(None)).unwrap_err(), Miss::NoAnswer);
        assert!(started.elapsed() < Duration::from_secs(5));
        let error = ended_by(started + Duration::from_secs(60), || Err(std::io::ErrorKind::PermissionDenied.into()));
        assert!(matches!(error, Err(Miss::Said(_))));
    }

    #[cfg(unix)]
    #[test]
    fn an_answer_that_is_too_long_is_refused() {
        for stream in ["", " >&2"] {
            let mut cmd = Command::new("/bin/sh");
            cmd.args(["-c", &format!("tr '\\0' x < /dev/zero | head -c {}{stream}", MAX_ANSWER * 2)]);
            let error = output_within(&mut cmd, Duration::from_secs(60)).unwrap_err();
            assert_eq!(error, Miss::Said("the answer is too long".to_string()));
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_pipe_held_by_another_program_is_not_waited_for() {
        let started = Instant::now();
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", "sleep 8 & echo done"]);
        assert_eq!(output_within(&mut cmd, Duration::from_secs(60)).unwrap_err(), Miss::NoAnswer);
        assert!(started.elapsed() < Duration::from_secs(6));
    }

    #[cfg(unix)]
    #[test]
    fn nothing_is_left_of_an_ended_program() {
        let id = std::env::temp_dir().join(format!("appliance-ended-{}", new_boot()));
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", "echo $$ > \"$ID\"; exec sleep 30"]).env("ID", &id);
        assert_eq!(output_within(&mut cmd, Duration::from_secs(2)).unwrap_err(), Miss::NoAnswer);
        // A process that was ended but not waited for would still be listed.
        let pid = std::fs::read_to_string(&id).unwrap();
        let listed = Command::new("/bin/ps").args(["-o", "pid=", "-p", pid.trim()]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&listed.stdout).trim(), "");
        std::fs::remove_file(id).unwrap();
    }
}
