//! `appliance-vm stop` as people run it.

use std::process::{Child, Command, Stdio};

/// Ends and removes what the test made, also when it fails.
struct Made {
    home: std::path::PathBuf,
    other: Child,
}

impl Drop for Made {
    fn drop(&mut self) {
        let _ = self.other.kill();
        let _ = self.other.wait();
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

/// A computer that crashed gives the number of the VM's process to any other.
#[test]
fn stop_leaves_another_program_alone_that_has_the_number() {
    let began = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let home = std::env::temp_dir().join(format!("appliance-vm-stop-{}-{began}", std::process::id()));
    std::fs::create_dir(&home).unwrap();
    let mut other = if cfg!(windows) { Command::new("ping") } else { Command::new("sleep") };
    other.args(if cfg!(windows) { &["-n", "60", "127.0.0.1"][..] } else { &["60"] });
    let mut made = Made { home, other: other.stdout(Stdio::null()).spawn().unwrap() };
    let folder = made.home.join(".appliance/vm/crashed");
    std::fs::create_dir_all(&folder).unwrap();
    let pidfile = folder.join("vm.pid");
    std::fs::write(&pidfile, made.other.id().to_string()).unwrap();
    let yesterday = std::time::SystemTime::now() - std::time::Duration::from_secs(86_400);
    std::fs::File::options().write(true).open(&pidfile).unwrap().set_modified(yesterday).unwrap();

    let out = Command::new(env!("CARGO_BIN_EXE_appliance-vm"))
        .args(["stop", "crashed"])
        .env("HOME", &made.home)
        .env("USERPROFILE", &made.home)
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&out.stdout);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(said.contains("nothing was stopped"), "{said}");
    assert!(made.other.try_wait().unwrap().is_none());
    assert!(!pidfile.exists());
}
