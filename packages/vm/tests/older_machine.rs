//! A VM with a cluster, as releases from before the key was kept with it left it.

use std::path::Path;
use std::process::{Command, Output};

const KEY: &str = "ed25519:sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_KEY: &str = "ed25519:sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

/// Removes what the test made, also when it fails.
struct Home(std::path::PathBuf);

impl Drop for Home {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn older_machine() -> Home {
    let home = Home(std::env::temp_dir().join(format!("appliance-vm-older-{}", std::process::id())));
    write(
        &home.0.join(".appliance/vm/older/vm.json"),
        r#"{"name":"older","cpus":2,"memoryMib":4096,"diskGib":20,"image":"alpine","cmdline":"console=hvc0",
            "mac":"0a:00:00:00:00:01","hostPort":18081,"apiPort":16443,"cluster":true}"#,
    );
    let assets = home.0.join(".appliance/vm/images/guest-assets");
    let (binary, console) = ("1".repeat(64), "2".repeat(64));
    write(&assets.join("appliance-api-server"), "the api-server of 1.64.3");
    write(
        &assets.join("appliance-api-server.sha256"),
        &format!("{binary}  appliance-api-server  24\n{console}  appliance-console.tar.gz  1\n"),
    );
    write(
        &assets.join("control-plane-release.properties"),
        &format!("keyId={KEY}\nversion=1.64.3\ngeneration=1\narch=arm64\n"),
    );
    write(
        &assets.join("control-plane-release.json"),
        &format!(
            r#"{{"kind":"control-plane-release","version":"1.64.3","generation":1,"artifacts":[
                {{"name":"appliance-api-server-linux-arm64","sha256":"{binary}","size":24}},
                {{"name":"appliance-console.tar.gz","sha256":"{console}","size":1}}]}}"#
        ),
    );
    write(
        &assets.join("control-plane-release.sig.json"),
        &format!(r#"{{"alg":"ed25519","role":"control-plane-release","keyId":"{KEY}","sig":"x"}}"#),
    );
    home
}

/// Its guest refuses the api-server, which took until the time for the start
/// was over. Now nothing is started, and it says what to do.
#[test]
fn up_refuses_at_once_what_the_guest_would_refuse() {
    let home = older_machine();
    let up = |more: &[&str]| -> Output {
        Command::new(env!("CARGO_BIN_EXE_appliance-vm"))
            .args(["up", "older", "--dev"])
            .args(more)
            .env("HOME", &home.0)
            .env("USERPROFILE", &home.0)
            .env_remove("APPLIANCE_PINNED_RELEASE_KEY_ID")
            .output()
            .unwrap()
    };
    let machine = home.0.join(".appliance/vm/older");
    let saved = std::fs::read_to_string(machine.join("vm.json")).unwrap();

    let none = up(&[]);
    let said = String::from_utf8_lossy(&none.stderr);
    assert!(!none.status.success());
    assert!(said.contains("has no pinned release key"), "{said}");
    assert!(said.contains("appliance vm up --name older --cluster"), "{said}");

    let other = up(&["--release-key-id", OTHER_KEY]);
    let said = String::from_utf8_lossy(&other.stderr);
    assert!(!other.status.success());
    assert!(said.contains(KEY) && said.contains(OTHER_KEY), "{said}");

    assert_eq!(std::fs::read_to_string(machine.join("vm.json")).unwrap(), saved);
    assert!(!machine.join("vm.pid").exists());
}
