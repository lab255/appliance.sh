//! How the Windows backend hands a shell script to a WSL guest.
//!
//! `wsl.exe ... -- sh -c "<script>"` does not run the script as given: WSL
//! joins everything after `--` into one line for another shell in the guest,
//! which expands `$VAR` and `$(...)` first. `--exec` starts the program
//! directly, so the script arrives as written. Every script goes through here.

use std::process::Command;

/// Which `/bin/sh` runs the script.
#[derive(Clone, Copy)]
pub(crate) enum Shell {
    /// `-c`: the environment WSL provides.
    Plain,
    /// `-lc`: a login shell, with `/etc/profile` and the user's own.
    Login,
}

/// Finish a `wsl.exe` command line with `script` as one unchanged argument.
/// Options for WSL itself (`-d`, `-u`, `--cd`) must be on `cmd` already.
pub(crate) fn guest_script<'a>(cmd: &'a mut Command, shell: Shell, script: &str) -> &'a mut Command {
    let flag = match shell {
        Shell::Plain => "-c",
        Shell::Login => "-lc",
    };
    // An absolute path, because `--exec` does no lookup through a shell.
    cmd.args(["--exec", "/bin/sh", flag, script])
}

/// The command that saves its input as the script `path`, for root only from
/// the start: the start script has the bootstrap token in it.
pub(crate) fn save_script(path: &str) -> String {
    format!("mkdir -p \"$(dirname {path})\" && rm -f {path} && (umask 077; cat > {path}) && chmod 0700 {path}")
}

/// Saves the bootstrap token, for root only from the start. The start script
/// runs under `set -x`, which would write the token to the host's console.log.
pub(crate) const SAVE_BOOTSTRAP_TOKEN: &str = r#"{ set +x; } 2>/dev/null
rm -f /etc/appliance/bootstrap-token
(umask 077; printf '%s' '__APISERVER_TOKEN__' > /etc/appliance/bootstrap-token)
set -x
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn mode(path: &std::path::Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[cfg(unix)]
    #[test]
    fn the_bootstrap_token_is_saved_privately_and_not_logged() {
        use std::io::Read as _;

        let dir = std::env::temp_dir().join(format!("appliance-token-step-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("bootstrap-token");
        // A file of an older version that another user has open.
        std::fs::write(&file, "").unwrap();
        let mut watcher = std::fs::File::open(&file).unwrap();

        let step = SAVE_BOOTSTRAP_TOKEN
            .replace("/etc/appliance", dir.to_str().unwrap())
            .replace("__APISERVER_TOKEN__", "made-up-token");
        let script = format!("umask 022; set -x\necho before\n{step}echo after\n");
        let out = Command::new("/bin/sh").args(["-c", &script]).output().unwrap();
        let log = String::from_utf8_lossy(&[out.stdout, out.stderr].concat()).into_owned();

        assert!(!log.contains("made-up-token"), "{log}");
        assert!(!log.contains("set +x"), "{log}");
        assert!(log.contains("+ echo before") && log.contains("+ echo after"), "{log}");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "made-up-token");
        assert_eq!(mode(&file), 0o600);
        let mut seen = String::new();
        watcher.read_to_string(&mut seen).unwrap();
        assert_eq!(seen, "");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_script_is_only_for_root_before_it_is_written() {
        use std::io::Write as _;

        let dir = std::env::temp_dir().join(format!("appliance-save-script-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("start.sh");
        std::fs::write(&file, "old").unwrap();
        let mut child = Command::new("/bin/sh")
            .args(["-c", &format!("umask 022; {}", save_script(file.to_str().unwrap()))])
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        // The script is not sent yet: the empty new file is private already.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while std::fs::read(&file).map_or(true, |text| !text.is_empty()) {
            assert!(std::time::Instant::now() < deadline);
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert_eq!(mode(&file), 0o600);
        input.write_all(b"echo new").unwrap();
        drop(input);
        assert!(child.wait().unwrap().success());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "echo new");
        assert_eq!(mode(&file), 0o700);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_script_is_one_unchanged_argument_after_exec() {
        let script = "X=kept; printf '%s\\n' \"$X\" '$5' \"${X%/*}\" $(id -un)\nexit 7";
        for (shell, flag) in [(Shell::Plain, "-c"), (Shell::Login, "-lc")] {
            let mut cmd = Command::new("wsl.exe");
            cmd.args(["-d", "distro", "--cd", "~"]);
            guest_script(&mut cmd, shell, script);
            let args: Vec<_> = cmd.get_args().map(|arg| arg.to_str().unwrap()).collect();
            assert_eq!(args, ["-d", "distro", "--cd", "~", "--exec", "/bin/sh", flag, script]);
        }
    }

    /// The Windows files are not compiled elsewhere, so read them as text.
    #[test]
    fn no_script_goes_through_the_second_shell() {
        let mut files = vec![std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src")];
        let mut checked = 0;
        while let Some(path) = files.pop() {
            if path.is_dir() {
                files.extend(std::fs::read_dir(&path).unwrap().map(|entry| entry.unwrap().path()));
                continue;
            }
            if path.extension().is_none_or(|extension| extension != "rs") {
                continue;
            }
            checked += 1;
            let code: String = std::fs::read_to_string(&path)
                .unwrap()
                .chars()
                .filter(|character| !character.is_whitespace())
                .collect();
            for shell in ["sh", "/bin/sh"] {
                let old = format!("\"--\",\"{shell}\",\"-");
                assert!(!code.contains(&old), "{}: use guest_script", path.display());
            }
        }
        assert!(checked > 20, "only {checked} files found");
    }
}
