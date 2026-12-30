fn main() {
    // tauri.conf.json lists apiserver-bin/ as a bundle resource, but
    // the dir is gitignored and only populated by the pnpm pipeline
    // (scripts/stage-apiserver.mjs) — raw `tauri build`/`tauri dev`/IDE
    // cargo builds would fail on the missing path. An empty dir is
    // fine, so make sure it exists on every build path. cwd is the
    // crate root (CARGO_MANIFEST_DIR) for build scripts. Errors are
    // ignored: if creation fails, tauri-build reports the real problem.
    let _ = std::fs::create_dir_all("apiserver-bin");
    // A permission needs its plugin, so without the updater its file is left out.
    let mut attributes = tauri_build::Attributes::new();
    if std::env::var_os("CARGO_FEATURE_UPDATER").is_none() {
        println!("cargo:rerun-if-changed=capabilities");
        attributes = attributes.capabilities_path_pattern("./capabilities/default.json");
    }
    tauri_build::try_build(attributes).expect("tauri-build");
}
