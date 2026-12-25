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

#[cfg(test)]
mod tests {
    use super::*;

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
