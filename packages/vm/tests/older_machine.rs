//! A VM with a cluster, as releases from before the key was kept with it left it.

use std::path::Path;
use std::process::{Child, Command, Output, Stdio};

const KEY: &str = "ed25519:sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_KEY: &str = "ed25519:sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

/// Removes what the test made, also when it fails.
struct Home(std::path::PathBuf, Option<Child>);

impl Drop for Home {
    fn drop(&mut self) {
        if let Some(running) = &mut self.1 {
            let _ = running.kill();
            let _ = running.wait();
        }
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// As the engine writes its files. It refuses a `vm.json` when that or its
/// folder is of another owner, and on Windows all that an administrator makes
/// plainly belongs to the whole group.
fn write(path: &Path, text: &str) {
    let folder = path.parent().unwrap();
    std::fs::create_dir_all(folder).unwrap();
    appliance_credential_store::restrict_to_current_user(folder).unwrap();
    appliance_credential_store::write_secret_file(path, text.as_bytes()).unwrap();
}

fn older_machine(tag: &str) -> Home {
    let home = Home(std::env::temp_dir().join(format!("appliance-vm-older-{tag}-{}", std::process::id())), None);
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

fn up(home: &Home, more: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_appliance-vm"))
        .args(["up", "older", "--timeout", "1"])
        .args(more)
        .env("HOME", &home.0)
        .env("USERPROFILE", &home.0)
        .env_remove("APPLIANCE_PINNED_RELEASE_KEY_ID")
        .output()
        .unwrap()
}

/// Its guest refuses the api-server, which took until the time for the start
/// was over. Now nothing is started or changed, and it says what to do.
#[test]
fn up_refuses_at_once_what_the_guest_would_refuse() {
    let home = older_machine("refused");
    let machine = home.0.join(".appliance/vm/older");
    let pin = machine.join("release-key-id");
    let saved = std::fs::read_to_string(machine.join("vm.json")).unwrap();

    let none = up(&home, &["--dev"]);
    let said = String::from_utf8_lossy(&none.stderr);
    assert!(!none.status.success());
    assert!(said.contains("has no pinned release key"), "{said}");
    assert!(said.contains("appliance vm up --name older --cluster"), "{said}");

    // A key that does not fit is not kept, whether there was one or not.
    for before in [None, Some(format!("{KEY}\n"))] {
        if let Some(key) = &before {
            write(&pin, key);
        }
        let other = up(&home, &["--dev", "--release-key-id", OTHER_KEY]);
        let said = String::from_utf8_lossy(&other.stderr);
        assert!(!other.status.success());
        assert!(said.contains(KEY) && said.contains(OTHER_KEY), "{said}");
        assert_eq!(std::fs::read_to_string(&pin).ok(), before);
    }

    assert_eq!(std::fs::read_to_string(machine.join("vm.json")).unwrap(), saved);
    assert!(!machine.join("vm.pid").exists());
}

/// A running VM is stopped to get its cluster, so that is refused before. One
/// that has its cluster goes on, and no key is kept that its next start would
/// be refused with.
#[test]
fn up_checks_a_running_vm_only_if_it_starts_it_again() {
    let mut home = older_machine("running");
    let machine = home.0.join(".appliance/vm/older");
    let with_cluster = std::fs::read_to_string(machine.join("vm.json")).unwrap();
    let without = with_cluster.replace(r#""cluster":true"#, r#""cluster":false"#);
    let mut program = if cfg!(windows) { Command::new("ping") } else { Command::new("sleep") };
    program.args(if cfg!(windows) { &["-n", "60", "127.0.0.1"][..] } else { &["60"] });
    let running = home.1.insert(program.stdout(Stdio::null()).spawn().unwrap());
    write(&machine.join("vm.pid"), &running.id().to_string());

    write(&machine.join("vm.json"), &without);
    let promoted = up(&home, &["--cluster"]);
    let said = String::from_utf8_lossy(&promoted.stderr);
    assert!(!promoted.status.success());
    assert!(said.contains("has no pinned release key"), "{said}");
    assert_eq!(std::fs::read_to_string(machine.join("vm.json")).unwrap(), without);
    assert!(home.1.as_mut().unwrap().try_wait().unwrap().is_none());

    write(&machine.join("vm.json"), &with_cluster);
    let goes_on = up(&home, &["--release-key-id", OTHER_KEY]);
    let said = String::from_utf8_lossy(&goes_on.stderr);
    assert!(!said.contains("release key"), "{said}");
    assert!(!machine.join("release-key-id").exists());
    assert!(home.1.as_mut().unwrap().try_wait().unwrap().is_none());
}
