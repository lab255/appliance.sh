//! `appliance-vm capabilities` as other programs run it.

use std::process::Command;

#[test]
fn capabilities_need_no_vm_and_leave_nothing_behind() {
    let home = std::env::temp_dir().join(format!("appliance-vm-capabilities-{}", std::process::id()));
    std::fs::create_dir(&home).unwrap();
    let run = |args: &[&str]| {
        let out = Command::new(env!("CARGO_BIN_EXE_appliance-vm"))
            .args(args)
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap()
    };
    let report: serde_json::Value = serde_json::from_str(&run(&["capabilities", "--json"])).unwrap();
    let text = run(&["capabilities"]);
    let left_behind = std::fs::read_dir(&home).unwrap().count();
    std::fs::remove_dir_all(&home).unwrap();

    assert_eq!(left_behind, 0);
    assert_eq!(report["formatVersion"], 1);
    let entries = report["capabilities"].as_array().unwrap();
    // Programs look these up: a changed name needs a new format version.
    let names: Vec<_> = entries.iter().map(|entry| entry["name"].as_str().unwrap()).collect();
    assert_eq!(
        names,
        [
            "start", "stop", "run-command", "terminal", "sessions", "shared-folders", "vm-size", "copy-files",
            "dev-ports", "short-addresses", "agent-sign-in", "memory-return",
        ]
    );
    for entry in entries {
        let status = entry["status"].as_str().unwrap();
        assert!(["available", "unavailable", "unknown"].contains(&status), "{entry}");
        assert_eq!(entry["reason"].is_string(), status != "available", "{entry}");
    }
    assert_eq!(text.lines().count(), names.len());
}

/// Virtualization.framework asks for the entitlement, not for who signed.
#[cfg(target_os = "macos")]
#[test]
fn any_signature_with_the_entitlement_will_do() {
    let dir = std::env::temp_dir().join(format!("appliance-vm-signed-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let engine = dir.join("appliance-vm");
    std::fs::copy(env!("CARGO_BIN_EXE_appliance-vm"), &engine).unwrap();
    let reasons_when_signed = |options: &[&str]| {
        let signed = Command::new("/usr/bin/codesign")
            .args(["--force", "--sign", "-"])
            .args(options)
            .arg(&engine)
            .output()
            .unwrap();
        assert!(signed.status.success(), "{}", String::from_utf8_lossy(&signed.stderr));
        let out = Command::new(&engine).arg("capabilities").env("HOME", &dir).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap()
    };
    let without = reasons_when_signed(&[]);
    let with = reasons_when_signed(&["--entitlements", concat!(env!("CARGO_MANIFEST_DIR"), "/vz.entitlements")]);
    std::fs::remove_dir_all(&dir).unwrap();

    assert!(without.contains("com.apple.security.virtualization"), "{without}");
    assert!(!with.contains("com.apple.security.virtualization"), "{with}");
}
