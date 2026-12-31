// ---- Workbench Package (W2): explicit human action ----
mod workbench_package;

// ---- Workbench bindings (W1); sibling Inspection and Package blocks follow ----
mod workbench;

// Capture and workspace I/O run off the event loop. Baseline status is read by
// inspection refresh, not unused enrichment on every workspace listing.
#[tauri::command]
async fn workbench_list(
    app: tauri::AppHandle,
) -> Result<Vec<serde_json::Value>, workbench::WorkbenchError> {
    tauri::async_runtime::spawn_blocking(move || workbench::list(&app))
        .await
        .map_err(|error| error.to_string())?
}
#[tauri::command]
async fn workbench_open(
    app: tauri::AppHandle,
    directory: String,
) -> Result<serde_json::Value, workbench::WorkbenchError> {
    tauri::async_runtime::spawn_blocking(move || workbench::open(&app, &directory))
        .await
        .map_err(|error| error.to_string())?
}
#[tauri::command]
async fn workbench_read(directory: String) -> Result<serde_json::Value, workbench::WorkbenchError> {
    tauri::async_runtime::spawn_blocking(move || workbench::read(&directory))
        .await
        .map_err(|error| error.to_string())?
}
#[tauri::command]
async fn workbench_create(
    app: tauri::AppHandle,
    parent: String,
    name: String,
) -> Result<serde_json::Value, workbench::WorkbenchError> {
    tauri::async_runtime::spawn_blocking(move || workbench::create(&app, &parent, &name))
        .await
        .map_err(|error| error.to_string())?
}
#[tauri::command]
async fn workbench_update(
    directory: String,
    binding: workbench::Binding,
) -> Result<serde_json::Value, workbench::WorkbenchError> {
    tauri::async_runtime::spawn_blocking(move || workbench::update(&directory, binding))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
fn workbench_forget(
    app: tauri::AppHandle,
    directory: String,
) -> Result<(), workbench::WorkbenchError> {
    workbench::forget(&app, &directory)
}

mod cluster_gc;
// ---- Inspection (W3): host-only baseline and read-only snapshot API ----
mod inspection;
mod local_names;
mod new_key;
#[cfg(all(target_os = "macos", any(feature = "inside", test)))]
#[cfg_attr(not(feature = "inside"), allow(dead_code))]
mod newer;
#[cfg(target_os = "macos")]
mod start;
#[cfg(all(feature = "inside", feature = "updater"))]
compile_error!("The app inside a package has no updater: build with --no-default-features.");
#[cfg_attr(not(feature = "inside"), allow(dead_code))]
mod switch;
mod terminal;

#[cfg(not(any(windows, target_os = "macos")))]
use appliance_credential_store::AclFileStore;
#[cfg(any(windows, target_os = "macos"))]
use appliance_credential_store::KeyringStore;
use appliance_credential_store::{
    encode_identifier, write_secret_file, CredentialStore, ProfilesLock, StoreError, StoreKey,
};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{BufRead as _, Write as _};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_shell::process::CommandEvent;
use tauri_plugin_shell::ShellExt;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

// Keychain service is shared across all Appliance Desktop installs on
// the machine. Desktop-managed keys use `cluster:<uuid>`; adopted CLI keys use
// `cluster:<profile-name>`. Free-form identifiers are encoded by the neutral
// store boundary. The legacy single-cluster account (`api-key`) is migrated to
// the typed layout on first launch and then removed.
const KEYCHAIN_SERVICE: &str = "sh.appliance.desktop";
const LEGACY_KEYCHAIN_ACCOUNT: &str = "api-key";
#[cfg(windows)]
const CREDENTIAL_STORE_SCHEMA: &str = "appliance.credential-store/v1";
const CONFIG_FILE: &str = "config.json";

#[tauri::command]
fn host_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

fn cluster_keychain_account(cluster_id: &str) -> String {
    format!("cluster:{cluster_id}")
}

#[derive(Debug, thiserror::Error)]
enum HostError {
    #[error("config I/O: {0}")]
    Io(#[from] std::io::Error),
    #[error("config serialize: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("credential store: {0}")]
    CredentialStore(#[from] StoreError),
    #[error("tauri: {0}")]
    Tauri(#[from] tauri::Error),
    #[error("cluster not found: {0}")]
    ClusterNotFound(String),
    #[error("the profile '{0}' is a login to another server, and it is kept")]
    OtherLogin(String),
    #[error("the VMs '{names}' have the same port {port}, so it is not known which one answers there. Nothing was sent or changed. Stop them, and give one of them another `hostPort` in its vm.json")]
    SharedPort { names: String, port: u16 },
    #[error("the credential store already has a key '{0}' that is of no login here, so it was not replaced. If you do not need that key, remove it from the credential store (service '{service}')", service = KEYCHAIN_SERVICE)]
    KeyOfNoLogin(String),
    #[error("the stored key '{0}' is damaged, so it was not changed")]
    DamagedKey(String),
    #[error("the file '{0}' can't be read: {1}")]
    UnreadableFile(String, std::io::Error),
    #[error("the file '{0}' is damaged, so it was not changed")]
    DamagedFile(String),
    #[error("the login of '{0}' was changed meanwhile, so it was not replaced")]
    ChangedLogin(String),
    #[error("the login of '{0}' does not have the new key after it was saved")]
    NotSaved(String),
    #[error("{0}. {1}")]
    WithNotice(Box<HostError>, String),
}

impl serde::Serialize for HostError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
struct ApiKey {
    id: String,
    secret: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Cluster {
    id: String,
    name: String,
    api_server_url: String,
    created_at: String,
    // Pulumi state backend URL (e.g. `s3://us-east-1-state-...`)
    // for clusters bootstrapped from this device. Persisted so the
    // Settings page can run state promotion (phase 3) on demand.
    // Absent on clusters added via the Connect page (manual entry)
    // or migrated from the legacy single-cluster shape.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    state_backend_url: Option<String>,
    // Original BootstrapInput the wizard collected, stored as an
    // opaque JSON value (the schema lives in @appliance.sh/bootstrap;
    // the Rust side just round-trips it). Reused by the Settings
    // page's "Update baseline" action so phase 1 re-runs with the
    // same dns.createZone / vpc / region choices and doesn't flip
    // declarative state on the operator. Absent for clusters added
    // before this field landed, and for clusters added via Connect.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_bootstrap_input: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    install_generation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cloud_formation_stack_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    aws_account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    aws_region: Option<String>,
    // Key id last copied into the keychain from the shared profile.
    // Only set on CLI-managed adoptions (the microVM cluster): it
    // lets the recurring sync detect a CLI re-key by comparing files,
    // without a keychain read — which macOS gates behind an access
    // prompt when the binary's signing identity changed (every dev
    // rebuild).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    synced_key_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HostConfig {
    clusters: Vec<Cluster>,
    selected_cluster_id: Option<String>,
    api_key: Option<ApiKey>,
    /// Which damaged settings file was set aside, and where it is now.
    #[serde(skip_serializing_if = "Option::is_none")]
    notice: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum AppMode {
    User,
    Developer,
}

// Persisted config supports both the new multi-cluster shape and the
// legacy `apiServerUrl`-only shape. Legacy reads are migrated on first
// `get_config` call (see `migrate_legacy`).
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedConfig {
    #[serde(default)]
    clusters: Vec<Cluster>,
    #[serde(default)]
    selected_cluster_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    app_mode: Option<AppMode>,
    // Legacy single-cluster field. Kept (skipped when serialising
    // the new shape) only as a migration source.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    api_server_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddClusterInput {
    name: String,
    api_server_url: String,
    api_key: ApiKey,
    #[serde(default)]
    state_backend_url: Option<String>,
    #[serde(default)]
    last_bootstrap_input: Option<serde_json::Value>,
    #[serde(default)]
    install_generation: Option<String>,
    #[serde(default)]
    cloud_formation_stack_name: Option<String>,
    #[serde(default)]
    aws_account_id: Option<String>,
    #[serde(default)]
    aws_region: Option<String>,
    /// The server gave this key out once, and nobody else has it.
    #[serde(default)]
    is_only_copy: bool,
}

fn config_path(app: &AppHandle) -> Result<PathBuf, HostError> {
    let dir = app.path().app_config_dir()?;
    fs::create_dir_all(&dir)?;
    Ok(dir.join(CONFIG_FILE))
}

// ============================================================
// Shared profile store: ~/.appliance/profiles.json
//
// CREDENTIAL MODEL (see docs/rfc/windows-credential-posture.md):
//   * macOS: the OS Keychain (account `cluster:<id>`) is the CANONICAL
//     store for each desktop-managed cluster's secret. profiles.json
//     carries only metadata (apiUrl, keyId, name, …) with an EMPTY
//     secret, and the CLI reads the secret back from the Keychain. The
//     secret is therefore never duplicated to cleartext on disk.
//   * Windows: Credential Manager is canonical for every profile; file
//     entries retain metadata and an empty secret after verified migration.
//   * Linux/cloud/CI: profiles.json (mode 0600) remains canonical.
//
// The desktop runs in DUAL-MODE persistence:
//   1. The OS credential store holds each desktop cluster's API key secret
//      (account `cluster:<id>`). It is canonical on macOS and Windows.
//   2. The legacy <app-config>/config.json holds cluster metadata
//      (name, URL, createdAt, etc.) — kept as a mirror so a downgrade
//      to the previous desktop binary remains non-destructive.
//   3. ~/.appliance/profiles.json mirrors metadata (and the secret only where
//      the file remains canonical) in a format the CLI reads directly.
//
// Reads prefer the legacy file when it has clusters; otherwise the
// shared file is ingested into the legacy stores so the rest of the
// code path is unchanged.
// ============================================================

const SHARED_PROFILES_DIR: &str = ".appliance";
/// The same as LOCK_TIMEOUT_MS in the CLI's profiles-lock.ts.
const PROFILES_LOCK_TIMEOUT: Duration = Duration::from_secs(20);
const SHARED_PROFILES_FILE: &str = "profiles.json";
const CATALOGUE_DIR: &str = "catalogue";
const CATALOGUE_CACHE_FILE: &str = "verified-pair.json";

#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct SharedProfileEntry {
    api_url: String,
    key_id: String,
    secret: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    state_backend_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_bootstrap_input: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    install_generation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cloud_formation_stack_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    aws_account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    aws_region: Option<String>,
    /// Which surface created the profile ("desktop" | "cli"). Used by
    /// the desktop's mirror step to only rewrite its own entries and
    /// leave CLI-managed profiles alone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    managed: Option<String>,
    /// Human label for the profile; the map key is the slug/id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct CredentialStoreHint {
    schema: String,
    #[serde(default)]
    profiles: BTreeMap<String, String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SharedProfilesFile {
    #[serde(default = "shared_profiles_version")]
    version: u32,
    #[serde(default)]
    active_profile: Option<String>,
    #[serde(default)]
    profiles: BTreeMap<String, SharedProfileEntry>,
    /// Non-secret migration hint. Reconciliation never trusts this marker.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    credential_store: Option<CredentialStoreHint>,
}

fn shared_profiles_version() -> u32 {
    1
}

impl Default for SharedProfilesFile {
    fn default() -> Self {
        Self {
            version: 1,
            active_profile: None,
            profiles: BTreeMap::new(),
            credential_store: None,
        }
    }
}

fn home_dir_from_env(
    home: Option<std::ffi::OsString>,
    user_profile: Option<std::ffi::OsString>,
) -> Option<PathBuf> {
    // Deliberately prefer HOME, even on Windows. Git Bash launches set it and
    // the CLI's VM egress code uses the same order; changing only Desktop would
    // split shared state across two ~/.appliance directories.
    home.or(user_profile).map(PathBuf::from)
}

fn home_dir() -> Option<PathBuf> {
    home_dir_from_env(std::env::var_os("HOME"), std::env::var_os("USERPROFILE"))
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct CatalogueCache {
    index_json: String,
    signature_json: String,
    fetched_at: String,
    highest_generation: u64,
    max_seen_wall_clock: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetCatalogueCacheInput {
    index_json: String,
    signature_json: String,
    fetched_at: String,
    generation: u64,
    verified_at: String,
}

fn catalogue_cache_path() -> Result<PathBuf, HostError> {
    home_dir()
        .map(|home| {
            home.join(SHARED_PROFILES_DIR)
                .join(CATALOGUE_DIR)
                .join(CATALOGUE_CACHE_FILE)
        })
        .ok_or_else(|| std::io::Error::other("cannot resolve the home directory").into())
}

fn catalogue_cache_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn read_catalogue_cache(path: &std::path::Path) -> Result<Option<CatalogueCache>, HostError> {
    if !path.exists() {
        return Ok(None);
    }
    Ok(Some(serde_json::from_slice(&fs::read(path)?)?))
}

fn write_catalogue_cache(path: &std::path::Path, cache: &CatalogueCache) -> Result<(), HostError> {
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("catalogue cache path has no parent"))?;
    fs::create_dir_all(parent)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700))?;
    }

    write_secret_file(path, &serde_json::to_vec(cache)?)?;
    Ok(())
}

fn next_catalogue_cache(
    current: Option<&CatalogueCache>,
    input: SetCatalogueCacheInput,
) -> Result<CatalogueCache, HostError> {
    let current_generation = current.map_or(0, |cache| cache.highest_generation);
    if input.generation < current_generation {
        return Err(std::io::Error::other(format!(
            "catalogue generation {} is below persisted floor {}",
            input.generation, current_generation
        ))
        .into());
    }
    let max_seen_wall_clock = match current {
        Some(cache)
            if chrono::DateTime::parse_from_rfc3339(&cache.max_seen_wall_clock).map_err(
                |error| std::io::Error::new(std::io::ErrorKind::InvalidData, error.to_string()),
            )? > chrono::DateTime::parse_from_rfc3339(&input.verified_at).map_err(
                |error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error.to_string()),
            )? =>
        {
            cache.max_seen_wall_clock.clone()
        }
        _ => input.verified_at,
    };
    Ok(CatalogueCache {
        index_json: input.index_json,
        signature_json: input.signature_json,
        fetched_at: input.fetched_at,
        highest_generation: current_generation.max(input.generation),
        max_seen_wall_clock,
    })
}

#[tauri::command]
fn get_catalogue_cache() -> Result<Option<CatalogueCache>, HostError> {
    let _guard = catalogue_cache_lock();
    read_catalogue_cache(&catalogue_cache_path()?)
}

#[tauri::command]
fn set_catalogue_cache(input: SetCatalogueCacheInput) -> Result<(), HostError> {
    let _guard = catalogue_cache_lock();
    let path = catalogue_cache_path()?;
    let current = read_catalogue_cache(&path)?;
    let next = next_catalogue_cache(current.as_ref(), input)?;
    write_catalogue_cache(&path, &next)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeInstallBundleInput {
    source: String,
    target: String,
    #[serde(default)]
    accept_unknown_publisher: bool,
    expect_replaced: Option<String>,
    expect_digest: Option<String>,
    grant_ids: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeUninstallBundleInput {
    app: String,
    target: String,
    #[serde(default)]
    keep_data: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeRunInstalledInput {
    app: String,
    target: String,
    /// To the question of an earlier try.
    #[serde(default)]
    answer: Option<RuntimeOpenAnswer>,
}

/// What a question about an unknown publisher is about. The CLI takes an answer
/// only with these fields, in this order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeOpenSubject {
    target: String,
    app_id: String,
    name: String,
    version: String,
    digest: String,
    publisher: String,
    publisher_key_id: Option<String>,
    signature: String,
    running: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct RuntimeOpenAnswer {
    subject: RuntimeOpenSubject,
    /// For 30 days, or for this one time.
    remember: bool,
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
struct RuntimeOpenQuestion {
    question: String,
    subject: RuntimeOpenSubject,
    shown: serde_json::Value,
}

/// The arguments, and what the CLI reads from its standard input.
fn runtime_open_command(
    input: &RuntimeRunInstalledInput,
) -> Result<(Vec<String>, Option<String>), String> {
    let mut args: Vec<String> = vec![
        "runtime".into(),
        "open".into(),
        input.app.clone(),
        "--target".into(),
        input.target.clone(),
        "--print".into(),
        "--json-question".into(),
    ];
    let answer = input
        .answer
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|error| error.to_string())?;
    if answer.is_some() {
        args.push("--answer-stdin".into());
    }
    Ok((args, answer))
}

/// Where the page of the app is, or the question to answer first. A question is
/// all there is on standard output. What an error says is none, as it can quote
/// any name.
fn runtime_open_outcome(app: &str, ended: &CliOutput) -> Result<serde_json::Value, String> {
    if ended.exit_code != Some(0) {
        return match serde_json::from_str::<RuntimeOpenQuestion>(&ended.stdout) {
            Ok(asked) if asked.question == "unknown-publisher" => Ok(serde_json::json!({
                "question": { "subject": asked.subject, "shown": asked.shown },
            })),
            _ => Err(ended.failure()),
        };
    }
    let url = ended.stdout.trim_end().lines().last().unwrap_or_default();
    let is_local = url.parse::<tauri::Url>().is_ok_and(|url| {
        url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.port().is_some()
    });
    if !is_local {
        return Err("appliance CLI did not say where the app is".to_string());
    }
    Ok(serde_json::json!({ "appId": app, "urls": [url] }))
}

struct CliOutput {
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
}

impl CliOutput {
    fn failure(&self) -> String {
        match self.stderr.trim() {
            "" => format!(
                "appliance CLI exited with code {}",
                self.exit_code.unwrap_or(-1)
            ),
            detail => detail.to_string(),
        }
    }
}

async fn run_appliance_capture(app: &AppHandle, args: &[String]) -> Result<String, String> {
    let ended = run_appliance(app, args, None).await?;
    if ended.exit_code != Some(0) {
        let detail = ended.failure();
        eprintln!("warn: appliance {:?} failed: {}", args, detail);
        return Err(detail);
    }
    Ok(ended.stdout)
}

/// `input`: what it reads from its standard input, which ends after that.
async fn run_appliance(
    app: &AppHandle,
    args: &[String],
    input: Option<String>,
) -> Result<CliOutput, String> {
    let sidecar = app
        .shell()
        .sidecar("appliance")
        .map_err(|error| format!("Bundled appliance CLI is unavailable: {error}"))?
        .args(args);
    let (mut receiver, child) = sidecar
        .spawn()
        .map_err(|error| format!("failed to spawn appliance CLI: {error}"))?;
    let mut child = Some(child);
    if let Some(input) = input {
        // If it does not read all of it, it says why when it ends.
        let _ = child.take().map(|mut child| child.write(input.as_bytes()));
    }
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_code = None;
    while let Some(event) = receiver.recv().await {
        match event {
            CommandEvent::Stdout(bytes) => stdout.extend(bytes),
            CommandEvent::Stderr(bytes) => stderr.extend(bytes),
            CommandEvent::Error(message) => return Err(message),
            CommandEvent::Terminated(payload) => exit_code = payload.code,
            _ => {}
        }
    }
    Ok(CliOutput {
        exit_code,
        stdout: String::from_utf8_lossy(&stdout).to_string(),
        stderr: String::from_utf8_lossy(&stderr).to_string(),
    })
}

async fn run_appliance_json(app: &AppHandle, args: &[String]) -> Result<serde_json::Value, String> {
    let stdout = run_appliance_capture(app, args).await?;
    stdout
        .lines()
        .rev()
        .find_map(|line| serde_json::from_str::<serde_json::Value>(line.trim()).ok())
        .ok_or_else(|| "appliance CLI returned no JSON result".to_string())
}

#[tauri::command]
async fn runtime_installed_list(
    app: AppHandle,
    target: String,
) -> Result<serde_json::Value, String> {
    if target.trim().is_empty() {
        return Err("a workspace target is required".to_string());
    }
    let installed = run_appliance_json(
        &app,
        &[
            "runtime".into(),
            "list".into(),
            "--target".into(),
            target.clone(),
            "--json".into(),
        ],
    )
    .await?;
    let entitlements = run_appliance_json(
        &app,
        &[
            "runtime".into(),
            "entitlements".into(),
            "list".into(),
            "--json".into(),
        ],
    )
    .await
    .unwrap_or_else(|_| serde_json::Value::Array(Vec::new()));
    let grants = entitlements.as_array().cloned().unwrap_or_default();
    let views = installed
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|row| {
            let installed_app = row.get("app")?.clone();
            let app_id = installed_app.get("appId")?.as_str()?;
            let descriptor = row
                .get("descriptor")
                .cloned()
                .and_then(|value| serde_json::from_value::<RuntimeAppWindowDescriptor>(value).ok());
            let state = descriptor
                .as_ref()
                .map(|value| value.state.as_str())
                .unwrap_or("stopped");
            let exit_code = descriptor.as_ref().and_then(|value| value.exit_code);
            let urls = descriptor
                .as_ref()
                .and_then(|value| value.url.as_ref())
                .into_iter()
                .cloned()
                .collect::<Vec<_>>();
            let ui = descriptor
                .as_ref()
                .map(|value| serde_json::to_value(&value.ui).unwrap_or_default())
                .unwrap_or_else(|| serde_json::json!({ "type": "none" }));
            let entitlement = grants
                .iter()
                .find(|grant| grant.get("appId").and_then(|value| value.as_str()) == Some(app_id))
                .map(|grant| {
                    serde_json::json!({
                        "license": grant.get("license"),
                        "grantedAt": grant.get("grantedAt"),
                    })
                });
            Some(serde_json::json!({
                "app": installed_app,
                "state": state,
                "exitCode": exit_code,
                "urls": urls,
                "entitlement": entitlement,
                "ui": ui
            }))
        })
        .collect::<Vec<_>>();
    Ok(serde_json::Value::Array(views))
}

#[tauri::command]
async fn runtime_install_bundle(
    app: AppHandle,
    input: RuntimeInstallBundleInput,
) -> Result<serde_json::Value, String> {
    let _work = switch::Work::Install.begin();
    if input.source.trim().is_empty() || input.target.trim().is_empty() {
        return Err("a bundle source and workspace target are required".to_string());
    }
    let mut args = vec![
        "runtime".into(),
        "install".into(),
        input.source,
        "--target".into(),
        input.target,
        "--json".into(),
    ];
    if input.accept_unknown_publisher {
        args.push("--accept-unknown-publisher".into());
        if let Some(expected) = input.expect_replaced {
            args.push("--expect-replaced".into());
            args.push(expected);
        }
    }
    if let Some(expected) = input.expect_digest {
        args.push("--expect-digest".into());
        args.push(expected);
    }
    args.push("--desktop".into());
    if let Some(grant_ids) = input.grant_ids {
        args.push("--grant-selection".into());
        for grant_id in grant_ids {
            args.push("--grant-id".into());
            args.push(grant_id);
        }
    }
    run_appliance_json(&app, &args).await
}

#[tauri::command]
async fn runtime_entitlements_list(app: AppHandle) -> Result<serde_json::Value, String> {
    run_appliance_json(
        &app,
        &[
            "runtime".into(),
            "entitlements".into(),
            "list".into(),
            "--json".into(),
        ],
    )
    .await
}

#[tauri::command]
async fn runtime_entitlements_suggestions(
    app: AppHandle,
    days: u32,
) -> Result<serde_json::Value, String> {
    if days == 0 {
        return Err("entitlement suggestion days must be at least 1".to_string());
    }
    run_appliance_json(
        &app,
        &[
            "runtime".into(),
            "entitlements".into(),
            "--suggest-revoke".into(),
            "--days".into(),
            days.to_string(),
            "--json".into(),
        ],
    )
    .await
}

#[tauri::command]
async fn runtime_entitlements_revoke(
    app: AppHandle,
    app_id: String,
    grant_id: String,
) -> Result<(), String> {
    if app_id.trim().is_empty() || grant_id.trim().is_empty() {
        return Err("an app id and grant id are required".to_string());
    }
    run_appliance_capture(
        &app,
        &[
            "runtime".into(),
            "entitlements".into(),
            "revoke".into(),
            app_id,
            grant_id,
            "--yes".into(),
        ],
    )
    .await
    .map(|_| ())
}

#[tauri::command]
async fn runtime_uninstall_bundle(
    app: AppHandle,
    input: RuntimeUninstallBundleInput,
) -> Result<(), String> {
    let _work = switch::Work::AppChange.begin();
    let mut args = vec![
        "runtime".into(),
        "uninstall".into(),
        input.app,
        "--target".into(),
        input.target,
    ];
    if input.keep_data {
        args.push("--keep-data".into());
    }
    run_appliance_capture(&app, &args).await.map(|_| ())
}

#[tauri::command]
async fn runtime_run_installed(
    app: AppHandle,
    input: RuntimeRunInstalledInput,
) -> Result<serde_json::Value, String> {
    let _work = switch::Work::AppStart.begin();
    // The CLI checks an app that runs already like any other. Nothing here may
    // decide that it can be shown without that.
    let (args, answer) = runtime_open_command(&input)?;
    let ended = run_appliance(&app, &args, answer).await?;
    runtime_open_outcome(&input.app, &ended).inspect_err(|detail| {
        eprintln!("warn: appliance {args:?} failed: {detail}");
    })
}

#[tauri::command]
async fn runtime_stop_installed(handle: AppHandle, app: String) -> Result<(), String> {
    let _work = switch::Work::AppChange.begin();
    run_appliance_capture(&handle, &["runtime".into(), "stop".into(), app])
        .await
        .map(|_| ())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeAppWindowUi {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    port: Option<String>,
    #[serde(default)]
    path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeAppWindowDescriptor {
    app_id: String,
    target: String,
    name: String,
    version: String,
    license: String,
    ui: RuntimeAppWindowUi,
    state: String,
    #[serde(default)]
    exit_code: Option<i64>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    host_port: Option<u16>,
    egress_host_count: usize,
    #[serde(default)]
    open_metric: Option<RuntimeAppOpenMetricContext>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeAppOpenMetricContext {
    kind: String,
    started_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeAppMetric {
    name: String,
    app_id: String,
    duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeAppWindowSize {
    width: u32,
    height: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopIpcRequest {
    token: String,
    action: String,
    descriptor: RuntimeAppWindowDescriptor,
}

fn runtime_app_window_label(app_id: &str) -> Result<String, String> {
    let trimmed = app_id.trim();
    let safe = trimmed
        .to_ascii_lowercase()
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || character == '-' {
                character
            } else {
                '-'
            }
        })
        .collect::<String>();
    if safe.is_empty() {
        return Err("an app id is required".to_string());
    }
    let hash = trimmed
        .as_bytes()
        .iter()
        .fold(0x811c9dc5_u32, |hash, byte| {
            (hash ^ u32::from(*byte)).wrapping_mul(0x01000193)
        });
    Ok(format!("app-{safe}-{hash:08x}"))
}

/// The name that people see. Inside a package there is another desktop app beside this one.
const SHOWN_NAME: &str = if cfg!(feature = "inside") {
    "Appliance Classic"
} else {
    "Appliance"
};

fn runtime_app_window_title(name: &str) -> String {
    format!(
        "{} — {SHOWN_NAME}",
        if name.trim().is_empty() {
            "App"
        } else {
            name.trim()
        }
    )
}

fn app_window_sizes_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|directory| directory.join("app-window-sizes.json"))
        .map_err(|error| error.to_string())
}

fn read_app_window_size(app: &AppHandle, size_key: &str) -> Option<RuntimeAppWindowSize> {
    let path = app_window_sizes_path(app).ok()?;
    let values =
        serde_json::from_slice::<BTreeMap<String, RuntimeAppWindowSize>>(&fs::read(path).ok()?)
            .ok()?;
    values.get(size_key).cloned()
}

fn persist_app_window_size(app: &AppHandle, size_key: &str, width: u32, height: u32) {
    let Ok(path) = app_window_sizes_path(app) else {
        return;
    };
    let mut values = fs::read(&path)
        .ok()
        .and_then(|bytes| {
            serde_json::from_slice::<BTreeMap<String, RuntimeAppWindowSize>>(&bytes).ok()
        })
        .unwrap_or_default();
    values.insert(
        size_key.to_string(),
        RuntimeAppWindowSize {
            width: width.max(640),
            height: height.max(480),
        },
    );
    let Some(parent) = path.parent() else {
        return;
    };
    if fs::create_dir_all(parent).is_err() {
        return;
    }
    let _ = write_secret_file(
        &path,
        &serde_json::to_vec_pretty(&values).unwrap_or_default(),
    );
}

async fn runtime_open_descriptor_inner(
    app: &AppHandle,
    selector: &str,
    target: &str,
) -> Result<RuntimeAppWindowDescriptor, String> {
    let value = run_appliance_json(
        app,
        &[
            "runtime".into(),
            "open".into(),
            selector.into(),
            "--target".into(),
            target.into(),
            "--describe".into(),
            "--json".into(),
        ],
    )
    .await?;
    serde_json::from_value(value)
        .map_err(|error| format!("invalid Runtime app-window descriptor: {error}"))
}

#[tauri::command]
async fn runtime_open_descriptor(
    app: AppHandle,
    selector: String,
    target: String,
) -> Result<RuntimeAppWindowDescriptor, String> {
    runtime_open_descriptor_inner(&app, &selector, &target).await
}

fn validate_runtime_app_window(descriptor: &RuntimeAppWindowDescriptor) -> Result<(), String> {
    if descriptor.ui.kind != "web" {
        return Err(format!("'{}' has no web UI", descriptor.name));
    }
    let host_port = descriptor
        .host_port
        .ok_or_else(|| format!("'{}' has no published UI port", descriptor.name))?;
    let url = descriptor
        .url
        .as_ref()
        .ok_or_else(|| format!("'{}' has no web UI URL", descriptor.name))?
        .parse::<tauri::Url>()
        .map_err(|error| format!("invalid app UI URL: {error}"))?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.port() != Some(host_port)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(
            "app UI URL must be an uncredentialed loopback HTTP URL on its published port"
                .to_string(),
        );
    }
    Ok(())
}

fn runtime_app_navigation_allowed(url: &tauri::Url, host_port: u16) -> bool {
    (url.host_str() == Some("127.0.0.1") && url.port() == Some(host_port))
        || (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
        || (url.scheme() == "http" && url.host_str() == Some("tauri.localhost"))
        || (cfg!(debug_assertions)
            && url.scheme() == "http"
            && url.host_str() == Some("localhost")
            && url.port() == Some(1420))
}

fn open_runtime_app_window(
    app: &AppHandle,
    descriptor: RuntimeAppWindowDescriptor,
    stop_on_close: bool,
) -> Result<(), String> {
    use base64::Engine as _;

    validate_runtime_app_window(&descriptor)?;
    let label = runtime_app_window_label(&descriptor.app_id)?;
    if let Some(window) = app.get_webview_window(&label) {
        window
            .emit("runtime-app-open", &descriptor)
            .map_err(|error| error.to_string())?;
        window.show().map_err(|error| error.to_string())?;
        window.set_focus().map_err(|error| error.to_string())?;
        return Ok(());
    }
    let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(serde_json::to_vec(&descriptor).map_err(|error| error.to_string())?);
    let size = read_app_window_size(app, &label).unwrap_or(RuntimeAppWindowSize {
        width: 1100,
        height: 720,
    });
    let host_port = descriptor.host_port.expect("validated app window port");
    let window = tauri::WebviewWindowBuilder::new(
        app,
        &label,
        tauri::WebviewUrl::App(PathBuf::from(format!("index.html?app-window={encoded}"))),
    )
    .title(runtime_app_window_title(&descriptor.name))
    .inner_size(size.width as f64, size.height as f64)
    .min_inner_size(640.0, 480.0)
    .on_navigation(move |url| runtime_app_navigation_allowed(url, host_port))
    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
    .build()
    .map_err(|error| error.to_string())?;
    let handle = app.clone();
    let app_id = descriptor.app_id.clone();
    let size_key = label.clone();
    let (size_sender, size_receiver) = mpsc::channel::<RuntimeAppWindowSize>();
    let size_handle = app.clone();
    std::thread::Builder::new()
        .name(format!("{label}-size"))
        .spawn(move || {
            while let Ok(mut size) = size_receiver.recv() {
                loop {
                    match size_receiver.recv_timeout(Duration::from_millis(300)) {
                        Ok(next) => size = next,
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            persist_app_window_size(
                                &size_handle,
                                &size_key,
                                size.width,
                                size.height,
                            );
                            break;
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => {
                            persist_app_window_size(
                                &size_handle,
                                &size_key,
                                size.width,
                                size.height,
                            );
                            return;
                        }
                    }
                }
            }
        })
        .map_err(|error| error.to_string())?;
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Resized(size) => {
            let _ = size_sender.send(RuntimeAppWindowSize {
                width: size.width,
                height: size.height,
            });
        }
        tauri::WindowEvent::CloseRequested { .. } if stop_on_close => {
            let handle = handle.clone();
            let app_id = app_id.clone();
            tauri::async_runtime::spawn(async move {
                let _ = runtime_stop_installed(handle, app_id).await;
            });
        }
        _ => {}
    });
    Ok(())
}

#[tauri::command]
fn runtime_open_window(
    app: AppHandle,
    descriptor: RuntimeAppWindowDescriptor,
    #[allow(unused_variables)] stop_on_close: Option<bool>,
) -> Result<(), String> {
    open_runtime_app_window(&app, descriptor, stop_on_close.unwrap_or(false))
}

#[tauri::command]
fn runtime_record_app_metric(app: AppHandle, metric: RuntimeAppMetric) -> Result<(), String> {
    if !matches!(metric.name.as_str(), "app_open_ttv" | "app_stop_ttx")
        || metric.app_id.trim().is_empty()
        || metric.duration_ms > 60_000
        || metric
            .kind
            .as_deref()
            .is_some_and(|kind| !matches!(kind, "cold" | "warm" | "reopen"))
    {
        return Err("invalid desktop app metric".to_string());
    }
    let line = serde_json::to_string(&serde_json::json!({
        "timestamp": chrono::Utc::now().to_rfc3339(),
        "metric": metric,
    }))
    .map_err(|error| error.to_string())?;
    eprintln!("desktop_metric {line}");
    let directory = app
        .path()
        .app_log_dir()
        .map_err(|error| error.to_string())?;
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(directory.join("desktop-metrics.jsonl"))
        .map_err(|error| error.to_string())?;
    writeln!(file, "{line}").map_err(|error| error.to_string())
}

fn desktop_ipc_path() -> Result<PathBuf, String> {
    home_dir()
        .map(|home| {
            home.join(".appliance")
                .join("runtime")
                .join("desktop-ipc.json")
        })
        .ok_or_else(|| "cannot resolve the home directory".to_string())
}

fn start_desktop_ipc(app: AppHandle) -> Result<(), String> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|error| error.to_string())?;
    let port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    let token = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let path = desktop_ipc_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let registration = serde_json::to_vec_pretty(&serde_json::json!({
        "version": 1,
        "pid": std::process::id(),
        "port": port,
        "token": token,
    }))
    .map_err(|error| error.to_string())?;
    write_secret_file(&path, &registration).map_err(|error| error.to_string())?;

    std::thread::Builder::new()
        .name("appliance-desktop-ipc".into())
        .spawn(move || {
            for incoming in listener.incoming() {
                let Ok(mut stream) = incoming else {
                    continue;
                };
                if stream
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .is_err()
                {
                    continue;
                }
                let mut line = String::new();
                let read = std::io::BufReader::new(&stream).read_line(&mut line);
                let request = read
                    .ok()
                    .filter(|count| *count > 0 && line.len() <= 64 * 1024)
                    .and_then(|_| serde_json::from_str::<DesktopIpcRequest>(&line).ok());
                let accepted = request
                    .filter(|request| request.token == token && request.action == "open")
                    .map(|request| {
                        let handle = app.clone();
                        match open_runtime_app_window(&handle, request.descriptor, false) {
                            Ok(()) => true,
                            Err(error) => {
                                eprintln!("warn: desktop IPC open failed: {error}");
                                false
                            }
                        }
                    })
                    .unwrap_or(false);
                let _ = stream.write_all(if accepted { b"ok\n" } else { b"error\n" });
            }
        })
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn shared_profiles_path() -> Option<PathBuf> {
    home_dir().map(|h| h.join(SHARED_PROFILES_DIR).join(SHARED_PROFILES_FILE))
}

/// Read the shared profiles. A file that is there but can't be read is an
/// error: a write would drop every login in it.
fn read_shared_profiles_to_change() -> Result<SharedProfilesFile, HostError> {
    match shared_profiles_path() {
        Some(path) => read_shared_profiles_from(&path),
        None => Ok(SharedProfilesFile::default()),
    }
}

fn read_shared_profiles_from(path: &std::path::Path) -> Result<SharedProfilesFile, HostError> {
    let name = || path.display().to_string();
    match fs::read(path) {
        // The reason of serde can have a part of a secret.
        Ok(raw) => serde_json::from_slice(&raw).map_err(|_| HostError::DamagedFile(name())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(SharedProfilesFile::default())
        }
        Err(error) => Err(HostError::UnreadableFile(name(), error)),
    }
}

/// Only to look something up: None when the file can't be read.
fn read_shared_profiles() -> Option<SharedProfilesFile> {
    read_shared_profiles_to_change().ok()
}

fn write_shared_profiles(file: &SharedProfilesFile) -> Result<(), HostError> {
    let Some(path) = shared_profiles_path() else {
        return Ok(());
    };
    write_shared_profiles_to(&path, file)
}

fn write_shared_profiles_to(
    path: &std::path::Path,
    file: &SharedProfilesFile,
) -> Result<(), HostError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    // Atomic write so a crash during serialization doesn't leave a
    // half-truncated file (which would brick both the desktop and the
    // CLI on next read). The file has secrets: nobody else can open it at any
    // time, and nothing is written if that cannot be made sure. Mirrors
    // writeSecretFile in the CLI, which manages the same file.
    let raw = serde_json::to_string_pretty(file)?;
    write_secret_file(path, raw.as_bytes())?;
    Ok(())
}

/// The CLI and the credential helper take the same lock.
#[cfg(windows)]
fn lock_credential_store() -> Result<ProfilesLock, HostError> {
    let home = home_dir().ok_or_else(|| {
        StoreError::Internal("cannot resolve the current user's home directory".to_string())
    })?;
    let folder = home.join(SHARED_PROFILES_DIR);
    appliance_credential_store::lock_credential_store(&folder, Duration::from_secs(5))
        .map_err(Into::into)
}

/// The secret to persist into the shared profiles.json for a
/// desktop-managed cluster. On macOS the Keychain is canonical, so the
/// file gets an EMPTY secret (the CLI reads it back from the Keychain) —
/// the secret is never written to cleartext on disk. Elsewhere the file
/// is canonical, so the secret is written through. Pure so the policy is
/// unit-testable on any host.
fn shared_secret_for_platform(secret: String, uses_os_store: bool) -> String {
    if uses_os_store {
        String::new()
    } else {
        secret
    }
}

fn vm_profile_uses_os_store(managed: Option<&str>) -> bool {
    cfg!(windows) || (cfg!(target_os = "macos") && managed == Some("desktop"))
}

fn effective_vm_profile_managed(managed: Option<String>) -> String {
    managed.unwrap_or_else(|| "desktop".to_string())
}

/// Reflect the current desktop-side state into the shared file. Reads
/// each cluster's secret out of the OS store (for key_id metadata, and the
/// secret itself on Linux); clusters without an OS-store
/// secret get the entry left as-is from any prior write (defensive —
/// partial state is more useful than a missing entry). CLI-managed
/// entries (managed != "desktop") are preserved untouched, and so is every
/// entry that is not of one of these clusters or of a removed one.
fn mirror_to_shared_profiles(cfg: &PersistedConfig, removed: &[Cluster]) -> Result<(), HostError> {
    #[cfg(windows)]
    let _migration_lock = lock_credential_store()?;
    let mut file = read_shared_profiles_to_change()?;
    let stored = |id: &str| read_api_key(&cluster_keychain_account(id));
    mirror_into(&mut file, cfg, removed, stored);
    write_shared_profiles(&file)
}

/// Whether a shared entry is the desktop's own copy of this cluster. One with
/// the same id can be a login to another server.
fn is_copy_of_cluster(entry: &SharedProfileEntry, cluster: &Cluster) -> bool {
    entry.managed.as_deref() == Some("desktop")
        && (entry.api_url == cluster.api_server_url
            || (cluster.id == LOCAL_RUNTIME_CLUSTER_ID
                && is_pre_phase4_local_runtime_url(&entry.api_url)))
}

fn mirror_into(
    file: &mut SharedProfilesFile,
    cfg: &PersistedConfig,
    removed: &[Cluster],
    stored: impl Fn(&str) -> Option<ApiKey>,
) {
    for cluster in removed {
        if file
            .profiles
            .get(&cluster.id)
            .is_some_and(|entry| is_copy_of_cluster(entry, cluster))
        {
            file.profiles.remove(&cluster.id);
        }
    }
    for cluster in &cfg.clusters {
        // Another entry is CLI-owned (e.g.
        // the microVM engine's profile, written by `appliance vm up`).
        // The desktop adopts such clusters via sync, never the other
        // way: writing here would clobber a CLI re-key with whatever
        // stale copy the keychain holds.
        let prev = file.profiles.get(&cluster.id);
        if prev.is_some_and(|entry| !is_copy_of_cluster(entry, cluster)) {
            continue;
        }
        let prev = prev.cloned().unwrap_or_default();
        let (key_id, secret) = match stored(&cluster.id) {
            Some(key)
                if prev.secret.is_empty()
                    || (&key.id, &key.secret) == (&prev.key_id, &prev.secret) =>
            {
                (
                    key.id,
                    shared_secret_for_platform(
                        key.secret,
                        cfg!(any(target_os = "macos", target_os = "windows")),
                    ),
                )
            }
            // No key in the store, or another one: keep what the shared file
            // has, or write a placeholder so the metadata survives.
            _ => (prev.key_id, prev.secret),
        };
        file.profiles.insert(
            cluster.id.clone(),
            SharedProfileEntry {
                api_url: cluster.api_server_url.clone(),
                key_id,
                secret,
                created_at: Some(cluster.created_at.clone()),
                state_backend_url: cluster.state_backend_url.clone(),
                last_bootstrap_input: cluster.last_bootstrap_input.clone(),
                install_generation: cluster.install_generation.clone(),
                cloud_formation_stack_name: cluster.cloud_formation_stack_name.clone(),
                aws_account_id: cluster.aws_account_id.clone(),
                aws_region: cluster.aws_region.clone(),
                managed: Some("desktop".to_string()),
                name: Some(cluster.name.clone()),
            },
        );
    }
    file.active_profile = cfg.selected_cluster_id.clone();
}

// ============================================================
// Legacy profile credential migration
//
// E4.4 settled the canonical store split (control-plane.md §5):
//   * macOS  → the Keychain is canonical; the CLI reads it directly and
//     the secret is NEVER copied to cleartext. The seed below is a no-op
//     on macOS (see seed_profiles_from_keychain).
//   * Linux → profiles.json (0600) is canonical. Every secret
//     that currently lives ONLY in the keychain (desktop-managed
//     clusters created before this change, where mirror_to_shared_profiles
//     wrote metadata but an older build never copied the secret, or where
//     the shared entry's secret was cleared) must be copied into
//     profiles.json — otherwise the CLI would surface an empty secret and
//     silently break the cluster.
//   * Windows → Credential Manager is canonical for every profile. Existing
//     file values are imported under the user-global migration lock, verified,
//     and scrubbed; conflicts preserve both copies and require re-login.
//
// This step is authoritative-preserving and idempotent: Linux never
// overwrites a non-empty file secret; Windows never overwrites an existing
// store value and clears a file secret only after a verified match.
// ============================================================

/// Outcome of evaluating one cluster for the keychain→profiles.json
/// seed. Pure data so the decision can be unit-tested without touching
/// the real keychain.
#[derive(Debug, PartialEq)]
// Preserve the existing value representation; boxing changes types beyond this sweep.
#[allow(clippy::large_enum_variant)]
enum SeedDecision {
    /// profiles.json already holds a secret for this id (it
    /// is authoritative) — leave it untouched.
    AlreadySeeded,
    /// No secret anywhere we can see (keychain miss and no shared
    /// secret) — nothing to copy; metadata, if any, stays as-is.
    NothingToSeed,
    /// The keychain held the only copy — fold it into profiles.json.
    /// Carries the entry that should be written for `cluster_id`.
    Seed {
        cluster_id: String,
        entry: SharedProfileEntry,
    },
}

/// Decide whether a single desktop cluster's keychain secret needs
/// seeding into profiles.json. Pure: all IO (keychain + file reads) is
/// resolved by the caller and passed in.
///
/// * `cluster` — the desktop's in-memory record (metadata source).
/// * `keychain_key` — what `read_api_key(cluster:<id>)` returned, or
///   `None` if the keychain has no entry / it was unreadable.
/// * `existing` — the current profiles.json entry for this id, if any.
fn decide_seed(
    cluster: &Cluster,
    keychain_key: Option<&ApiKey>,
    existing: Option<&SharedProfileEntry>,
) -> SeedDecision {
    // An existing non-empty shared secret is authoritative — never
    // clobber it from the (now derived) keychain. This is the
    // idempotency guard: once seeded, every later run lands here.
    if let Some(entry) = existing {
        if !entry.secret.is_empty() {
            return SeedDecision::AlreadySeeded;
        }
        // The key is for the server of the cluster. An entry without an
        // address does not say which one it is for.
        if entry.api_url != cluster.api_server_url {
            return SeedDecision::NothingToSeed;
        }
    }

    let Some(key) = keychain_key else {
        // Secret lives nowhere we can read it. Don't fabricate an
        // empty entry; leave whatever metadata exists alone.
        return SeedDecision::NothingToSeed;
    };
    if key.secret.is_empty() || key.id.is_empty() || cluster.api_server_url.is_empty() {
        return SeedDecision::NothingToSeed;
    }

    // Carry forward any metadata the shared entry already had (e.g. a
    // CLI-written `managed`/`name`) so the seed only fills in the
    // missing secret without rewriting unrelated fields. Default the
    // surface marker to "desktop" since that's the only producer that
    // stored a secret solely in the keychain.
    let prev = existing.cloned().unwrap_or_default();
    SeedDecision::Seed {
        cluster_id: cluster.id.clone(),
        entry: SharedProfileEntry {
            api_url: cluster.api_server_url.clone(),
            key_id: key.id.clone(),
            secret: key.secret.clone(),
            created_at: prev.created_at.or_else(|| Some(cluster.created_at.clone())),
            state_backend_url: prev
                .state_backend_url
                .or_else(|| cluster.state_backend_url.clone()),
            last_bootstrap_input: prev
                .last_bootstrap_input
                .or_else(|| cluster.last_bootstrap_input.clone()),
            install_generation: prev
                .install_generation
                .or_else(|| cluster.install_generation.clone()),
            cloud_formation_stack_name: prev
                .cloud_formation_stack_name
                .or_else(|| cluster.cloud_formation_stack_name.clone()),
            aws_account_id: prev
                .aws_account_id
                .or_else(|| cluster.aws_account_id.clone()),
            aws_region: prev.aws_region.or_else(|| cluster.aws_region.clone()),
            managed: prev.managed.or_else(|| Some("desktop".to_string())),
            name: prev.name.or_else(|| Some(cluster.name.clone())),
        },
    }
}

/// Reconcile legacy profile credentials with the platform's canonical store.
/// Linux fills a missing file secret from the legacy keychain. Windows imports
/// every shared profile into Credential Manager and scrubs verified file
/// copies; the shared-map key is the cluster UUID for desktop-managed entries
/// and the profile name otherwise.
///
/// Returns the number of entries newly seeded (0 ⇒ nothing changed, so
/// no write is needed). The shared file is only rewritten when at least
/// one entry was seeded, keeping the steady-state path write-free.
///
/// Hold `config_lock` across the call. On Windows the caller must additionally
/// hold `lock_credential_store` across the preceding profile ingestion and
/// this import/verify/scrub operation.
fn seed_profiles_from_keychain(cfg: &PersistedConfig) -> Result<usize, HostError> {
    // macOS keeps the Keychain canonical and the CLI reads it directly,
    // so there is nothing to seed into profiles.json — and seeding would
    // copy the secret to cleartext, the exact leak the Keychain-first
    // model avoids. Linux keeps the old keychain-to-file seed; Windows uses
    // the inverse import-and-scrub path below.
    if cfg!(target_os = "macos") {
        return Ok(0);
    }
    #[cfg(windows)]
    {
        // Windows reverses the old non-macOS seed direction: Credential
        // Manager is canonical for every profile. Import desktop entries,
        // re-read exact logical values, and only then blank profiles.json.
        let mut file = read_shared_profiles_to_change()?;
        let mut scrubbed = 0usize;
        let _ = cfg;
        let mut migration_states = BTreeMap::new();
        for (profile_name, entry) in &mut file.profiles {
            if entry.key_id.is_empty() || entry.secret.is_empty() {
                continue;
            }
            let legacy = ApiKey {
                id: entry.key_id.clone(),
                secret: entry.secret.clone(),
            };
            let account = cluster_keychain_account(profile_name);
            // It replaces no other key, and none that can't be read.
            match put_key(&desktop_credential_store(), &account, &legacy, false) {
                Ok(()) => {}
                Err(HostError::KeyOfNoLogin(_)) => {
                    eprintln!(
                        "warn: credential migration conflict for profile '{}' — re-login required; both copies preserved",
                        profile_name
                    );
                    migration_states.insert(profile_name.clone(), "conflict".to_string());
                    continue;
                }
                Err(error) => {
                    eprintln!("warn: the credential of profile '{profile_name}' was not migrated: {error}");
                    continue;
                }
            }
            if read_api_key(&account).as_ref() != Some(&legacy) {
                return Err(StoreError::Internal(format!(
                    "credential migration verification failed for profile {}",
                    profile_name
                ))
                .into());
            }
            entry.secret.clear();
            migration_states.insert(profile_name.clone(), "migrated".to_string());
            scrubbed += 1;
        }
        if !migration_states.is_empty() {
            let marker = file
                .credential_store
                .get_or_insert_with(|| CredentialStoreHint {
                    schema: CREDENTIAL_STORE_SCHEMA.to_string(),
                    profiles: BTreeMap::new(),
                });
            if marker.schema != CREDENTIAL_STORE_SCHEMA {
                marker.schema = CREDENTIAL_STORE_SCHEMA.to_string();
                marker.profiles.clear();
            }
            marker.profiles.extend(migration_states);
            write_shared_profiles(&file)?;
        }
        return Ok(scrubbed);
    }
    #[cfg(not(windows))]
    {
        let mut file = read_shared_profiles_to_change()?;
        let mut seeded = 0usize;
        for cluster in &cfg.clusters {
            let keychain_key = read_api_key(&cluster_keychain_account(&cluster.id));
            let existing = file.profiles.get(&cluster.id);
            match decide_seed(cluster, keychain_key.as_ref(), existing) {
                SeedDecision::Seed { cluster_id, entry } => {
                    file.profiles.insert(cluster_id, entry);
                    seeded += 1;
                }
                SeedDecision::AlreadySeeded | SeedDecision::NothingToSeed => {}
            }
        }
        if seeded > 0 {
            write_shared_profiles(&file)?;
        }
        Ok(seeded)
    }
}

/// Launch-time entry point. Takes the process config lock and, on Windows, the
/// cross-process credential migration lock before profile ingestion so no
/// canonical value is overwritten before conflict detection.
fn seed_desktop_profiles(app: &AppHandle) -> Result<usize, HostError> {
    let _guard = config_lock();
    #[cfg(windows)]
    let _migration_lock = lock_credential_store()?;
    let persisted = read_persisted_config(app)?;
    seed_profiles_from_keychain(&persisted)
}

/// Convert a SharedProfilesFile into a PersistedConfig (the desktop's
/// in-memory shape). On non-Windows platforms, also write non-empty secrets
/// into the legacy OS-keychain path. Windows defers all imports to the locked,
/// conflict-aware migration above.
/// Also writes the legacy config.json so the next read short-circuits.
fn ingest_shared_into_legacy(
    store: &impl CredentialStore,
    config_path: &std::path::Path,
    mut shared: SharedProfilesFile,
    app_mode: Option<AppMode>,
) -> Result<PersistedConfig, HostError> {
    let mut refused = Vec::new();
    for (id, entry) in &shared.profiles {
        // Only seed the Keychain when the shared entry actually carries a
        // secret. A macOS desktop-managed entry has an EMPTY secret (the
        // Keychain is canonical), so writing it here would clobber the
        // real Keychain copy with an empty value — never do that.
        // Windows migration reads Credential Manager first and handles a
        // differing file value as a conflict. Writing here would overwrite
        // that canonical winner before the migration can compare it.
        if !entry.secret.is_empty() && !cfg!(windows) {
            let key = ApiKey {
                id: entry.key_id.clone(),
                secret: entry.secret.clone(),
            };
            let account = cluster_keychain_account(id);
            if let Err(error) = put_key(store, &account, &key, false) {
                eprintln!("warn: the profile '{id}' was not added: {error}");
                refused.push(id.clone());
            }
        }
    }
    // The desktop would use the key in its store for such a server.
    shared.profiles.retain(|id, _| !refused.contains(id));
    let cfg = build_ingested_config(&shared, app_mode);

    // Persist to the legacy file so this code path doesn't re-ingest
    // on every read.
    write_config_file(config_path, &cfg)?;
    Ok(cfg)
}

/// Pure half of shared-profile adoption. Keeping mode propagation here
/// makes it testable without a Tauri app handle or OS keychain.
fn build_ingested_config(
    shared: &SharedProfilesFile,
    app_mode: Option<AppMode>,
) -> PersistedConfig {
    PersistedConfig {
        clusters: shared
            .profiles
            .iter()
            .map(|(id, entry)| Cluster {
                id: id.clone(),
                name: entry.name.clone().unwrap_or_else(|| id.clone()),
                api_server_url: entry.api_url.clone(),
                created_at: entry
                    .created_at
                    .clone()
                    .unwrap_or_else(|| chrono::Utc::now().to_rfc3339()),
                state_backend_url: entry.state_backend_url.clone(),
                last_bootstrap_input: entry.last_bootstrap_input.clone(),
                install_generation: entry.install_generation.clone(),
                cloud_formation_stack_name: entry.cloud_formation_stack_name.clone(),
                aws_account_id: entry.aws_account_id.clone(),
                aws_region: entry.aws_region.clone(),
                // The keychain copy comes from this very entry.
                synced_key_id: Some(entry.key_id.clone()),
            })
            .collect(),
        selected_cluster_id: shared.active_profile.clone(),
        app_mode,
        ..Default::default()
    }
}

/// Serializes every read-modify-write of the persisted config.
/// Multiple surfaces touch config.json concurrently — frontend
/// commands (get_config's legacy migration, cluster CRUD) and
/// background work (the launch-time seed + microVM sync) — and an
/// unguarded interleaving lets a later write clobber an earlier one
/// with stale state. Take this for the full read→mutate→write span.
///
/// SCOPE: this guards in-PROCESS races only (it's a process-global
/// Mutex). It does NOT serialize against the CLI, which is a separate
/// process that performs its own read-modify-write of profiles.json
/// (e.g. `appliance keys rotate`). The CLI now takes a cross-process
/// advisory lockfile (profiles.json.lock) around its own RMW cycles;
/// get_config's GC also takes that lock before re-reading profiles. Other
/// desktop write paths have not yet adopted it — see docs/credentials.md.
/// On those paths, a desktop↔CLI interleave is
/// still last-writer-wins (both sides do atomic temp-file renames, so
/// neither can read a half-written file; the residual risk is purely a
/// lost write on interleaved full read→write cycles).
fn config_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// What to tell the user about a damaged config.json, until the desktop ends.
static CONFIG_NOTICE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

fn config_notice() -> Option<String> {
    let notice = CONFIG_NOTICE.lock();
    notice.unwrap_or_else(|p| p.into_inner()).clone()
}

/// The desktop's own state, without adding what only the shared profiles have.
/// Take `config_lock` first: a damaged file is moved.
fn read_config_file(app: &AppHandle) -> Result<PersistedConfig, HostError> {
    read_config_from(&config_path(app)?)
}

fn read_config_from(path: &std::path::Path) -> Result<PersistedConfig, HostError> {
    if let Some(config) = parse_config(path)? {
        return Ok(config);
    }
    let name = path.display().to_string();
    let not_set_aside = |error: std::io::Error| {
        eprintln!("warn: the damaged file '{name}' could not be set aside: {error}");
        HostError::DamagedFile(name.clone())
    };
    // Another process can have set it aside meanwhile, and written a good one.
    let _lock = lock_config_file(path).map_err(not_set_aside)?;
    if let Some(config) = parse_config(path)? {
        return Ok(config);
    }
    let kept = set_aside(path).map_err(not_set_aside)?;
    let notice = format!(
        "The settings file '{name}' was damaged. It is kept as '{}'",
        kept.display()
    );
    eprintln!("warn: {notice}");
    *CONFIG_NOTICE.lock().unwrap_or_else(|p| p.into_inner()) = Some(notice);
    Ok(PersistedConfig::default())
}

/// The config, a new one when there is no file, or None when it is damaged.
fn parse_config(path: &std::path::Path) -> Result<Option<PersistedConfig>, HostError> {
    match fs::read(path) {
        Ok(raw) => Ok(serde_json::from_slice(&raw).ok()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(Some(PersistedConfig::default()))
        }
        Err(error) => Err(HostError::UnreadableFile(path.display().to_string(), error)),
    }
}

/// Move a damaged file to a new name next to it. No file is replaced: an empty
/// one takes the name first, and that one only if there is none.
fn set_aside(path: &std::path::Path) -> std::io::Result<PathBuf> {
    let mut number = 1;
    let kept = loop {
        let kept = path.with_extension(format!("damaged-{number}.json"));
        match fs::File::create_new(&kept) {
            Ok(_) => break kept,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => number += 1,
            Err(error) => return Err(error),
        }
    };
    if let Err(error) = fs::rename(path, &kept) {
        let _ = fs::remove_file(&kept);
        return Err(error);
    }
    Ok(kept)
}

/// Through a new file that nobody else has, so that a crash can't leave half a
/// config and two writers can't mix theirs.
fn write_config_file(path: &std::path::Path, cfg: &PersistedConfig) -> Result<(), HostError> {
    let value = serde_json::to_vec_pretty(cfg)?;
    let _lock = lock_config_file(path)?;
    Ok(write_secret_file(path, &value)?)
}

/// `config_lock` for all processes, until the file is dropped or its process
/// ends. Only around one write, or around the check and the move of a damaged
/// config: no other program can write between these two.
fn lock_config_file(path: &std::path::Path) -> std::io::Result<fs::File> {
    let mut options = OpenOptions::new();
    options.create(true).truncate(false).write(true);
    let file = options.open(path.with_extension("json.lock"))?;
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(fs::TryLockError::WouldBlock) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(error) => return Err(error.into()),
        }
    }
}

fn read_persisted_config(app: &AppHandle) -> Result<PersistedConfig, HostError> {
    read_persisted_config_from(
        &desktop_credential_store(),
        &config_path(app)?,
        read_shared_profiles_to_change,
    )
}

fn read_persisted_config_from(
    store: &impl CredentialStore,
    path: &std::path::Path,
    shared: impl FnOnce() -> Result<SharedProfilesFile, HostError>,
) -> Result<PersistedConfig, HostError> {
    let legacy = read_config_from(path)?;

    // Legacy file already has clusters — use it as the source of truth.
    // The shared file is updated as a mirror on every subsequent write.
    if !legacy.clusters.is_empty() {
        return Ok(legacy);
    }

    // Legacy file is empty/missing. Pull from the shared store if the
    // CLI (or a previous version of this desktop) populated it. One that
    // can't be read is not an empty one.
    let shared = shared()?;
    if !shared.profiles.is_empty() {
        return ingest_shared_into_legacy(store, path, shared, legacy.app_mode);
    }
    Ok(legacy)
}

fn write_persisted_config(app: &AppHandle, cfg: &PersistedConfig) -> Result<(), HostError> {
    write_config_without(app, cfg, &[])
}

/// Write the config after these clusters were removed from it.
fn write_config_without(
    app: &AppHandle,
    cfg: &PersistedConfig,
    removed: &[Cluster],
) -> Result<(), HostError> {
    write_config_file(&config_path(app)?, cfg)?;
    // Best-effort mirror — if writing the shared file fails (e.g.
    // unwritable home dir), the desktop's own state is still
    // consistent; the CLI just won't see the latest set.
    if let Err(e) = mirror_to_shared_profiles(cfg, removed) {
        eprintln!("warn: shared-profile mirror failed: {e}");
    }
    Ok(())
}

fn cluster_store_key(account: &str) -> Result<StoreKey, HostError> {
    let cluster_id = account
        .strip_prefix("cluster:")
        .ok_or_else(|| StoreError::Internal(format!("invalid typed cluster account: {account}")))?;
    Ok(StoreKey::cluster(encode_identifier(cluster_id))?)
}

#[cfg(any(windows, target_os = "macos"))]
fn desktop_credential_store() -> impl CredentialStore {
    KeyringStore::new()
}

#[cfg(not(any(windows, target_os = "macos")))]
fn desktop_credential_store() -> impl CredentialStore {
    let root = home_dir()
        .map(|home| home.join(SHARED_PROFILES_DIR))
        .unwrap_or_else(|| PathBuf::from(SHARED_PROFILES_DIR));
    AclFileStore::new(root)
}

/// The stored key to use. To change or remove one, see `stored_key`.
fn read_api_key(account: &str) -> Option<ApiKey> {
    stored_key(&desktop_credential_store(), account)
        .ok()
        .flatten()
}

/// The stored key of a login. One that can't be read is an error, not None.
fn stored_key(store: &impl CredentialStore, account: &str) -> Result<Option<ApiKey>, HostError> {
    let raw = store.get(&cluster_store_key(account)?)?;
    // The reason of serde can have a part of the value.
    raw.map(|raw| {
        serde_json::from_slice(&raw).map_err(|_| HostError::DamagedKey(account.to_string()))
    })
    .transpose()
}

/// Save the key of a login: the only way to write one to the store. Another
/// key is replaced only when it `is_known` that it is of this login, and one
/// that can't be read never.
fn put_key(
    store: &impl CredentialStore,
    account: &str,
    key: &ApiKey,
    is_known: bool,
) -> Result<(), HostError> {
    match stored_key(store, account)? {
        Some(stored) if stored == *key => return Ok(()),
        Some(_) if !is_known => return Err(HostError::KeyOfNoLogin(account.to_string())),
        _ => {}
    }
    let payload = serde_json::to_string(key)?;
    store.put(&cluster_store_key(account)?, payload.as_bytes())?;
    Ok(())
}

/// Remove the key of a login: the only way to remove one from the store. One
/// that can't be read stays.
fn remove_key(store: &impl CredentialStore, account: &str) -> Result<(), HostError> {
    if stored_key(store, account)?.is_some() {
        store.delete(&cluster_store_key(account)?)?;
    }
    Ok(())
}

// The neutral store deliberately has no untyped legacy account. Keep this
// read/delete-only bridge isolated to the one-time `api-key` migration.
fn read_legacy_api_key() -> Option<ApiKey> {
    keyring::Entry::new(KEYCHAIN_SERVICE, LEGACY_KEYCHAIN_ACCOUNT)
        .ok()
        .and_then(|entry| entry.get_password().ok())
        .and_then(|raw| serde_json::from_str::<ApiKey>(&raw).ok())
}

fn delete_legacy_api_key() {
    if let Ok(entry) = keyring::Entry::new(KEYCHAIN_SERVICE, LEGACY_KEYCHAIN_ACCOUNT) {
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(_) => {
                // Best-effort: a stuck keychain entry shouldn't block the rest of the operation.
            }
        }
    }
}

// On read, fold any legacy single-cluster state into the new shape.
// Idempotent: once migrated, the legacy fields are gone and this is a
// no-op. Returns true if the persisted file was rewritten so the
// caller can persist + clean up the old keychain slot.
fn migrate_legacy(app: &AppHandle, cfg: &mut PersistedConfig) -> Result<bool, HostError> {
    let mut migrated = migrate_legacy_top_level_url(cfg)?;
    migrated |= migrate_legacy_local_runtime_urls(cfg);
    if migrated {
        write_persisted_config(app, cfg)?;
    }
    Ok(migrated)
}

/// Original field-shape migration: top-level `api_server_url` →
/// `clusters[]` entry. Runs once per upgrade from the pre-clusters
/// era.
fn migrate_legacy_top_level_url(cfg: &mut PersistedConfig) -> Result<bool, HostError> {
    if !cfg.clusters.is_empty() {
        // Already migrated. Drop the legacy field if it lingered.
        return Ok(cfg.api_server_url.take().is_some());
    }
    let Some(legacy_url) = cfg.api_server_url.take() else {
        return Ok(false);
    };
    let Some(legacy_key) = read_legacy_api_key() else {
        // URL but no key — drop the orphan URL silently.
        return Ok(true);
    };

    let id = uuid::Uuid::new_v4().to_string();
    let cluster = Cluster {
        id: id.clone(),
        name: derive_name_from_url(&legacy_url),
        api_server_url: legacy_url,
        created_at: chrono::Utc::now().to_rfc3339(),
        state_backend_url: None,
        last_bootstrap_input: None,
        install_generation: None,
        cloud_formation_stack_name: None,
        aws_account_id: None,
        aws_region: None,
        synced_key_id: None,
    };

    put_key(
        &desktop_credential_store(),
        &cluster_keychain_account(&id),
        &legacy_key,
        false,
    )?;
    delete_legacy_api_key();
    cfg.clusters.push(cluster);
    cfg.selected_cluster_id = Some(id);
    Ok(true)
}

/// Phase-4 URL-shape migration. Pre-Phase-4 desktops registered the
/// Local Runtime cluster with `http://localhost:<api_port>` because
/// api-server ran as a host-side child process. Phase 4 moves
/// api-server in-cluster and re-derives the URL as
/// `http://api.appliance.localhost:<host_port>`. Without this fixup a
/// post-upgrade lookup of the legacy `local-runtime` cluster against
/// the new URL would come up empty and risk a duplicate registration.
/// Rewriting in place keeps the cluster id (so the keychain entry
/// survives) and lets the freshly in-cluster api-server pick up the
/// existing API key the moment it's reachable.
fn migrate_legacy_local_runtime_urls(cfg: &mut PersistedConfig) -> bool {
    let new_url = format!(
        "http://{}:{}",
        IN_CLUSTER_API_SERVER_HOSTNAME, DEFAULT_LOCAL_HOST_PORT
    );
    let mut migrated = false;
    for cluster in &mut cfg.clusters {
        if cluster.id != LOCAL_RUNTIME_CLUSTER_ID {
            continue;
        }
        if is_pre_phase4_local_runtime_url(&cluster.api_server_url) {
            cluster.api_server_url = new_url.clone();
            migrated = true;
        }
    }
    migrated
}

fn is_pre_phase4_local_runtime_url(url: &str) -> bool {
    // Pre-Phase-4 default port was DEFAULT_LOCAL_API_PORT (3030) but
    // users could override via LocalRuntimeInput.api_port to anything;
    // matching the host (localhost / 127.0.0.1) is the discriminator
    // that catches the legacy shape without false-positiving on the
    // new `api.appliance.localhost` form.
    let stripped = url.strip_prefix("http://").unwrap_or(url);
    stripped.starts_with("localhost:") || stripped.starts_with("127.0.0.1:")
}

fn derive_name_from_url(url: &str) -> String {
    // Strip scheme + path so the cluster shows a recognisable hostname.
    let without_scheme = url.split("://").nth(1).unwrap_or(url);
    let host = without_scheme.split('/').next().unwrap_or(without_scheme);
    host.strip_prefix("api.").unwrap_or(host).to_string()
}

/// Remove the logins of VMs that are gone, from the shared profiles too: the
/// usual mirror keeps the entries of the CLI. Returns their ids, and those of
/// which it is not known whether the VM is there.
fn remove_logins_of_gone_vms(
    store: &impl CredentialStore,
    home: &std::path::Path,
    config: &mut PersistedConfig,
    ports: &[(String, u16)],
) -> Result<(Vec<String>, HashSet<String>), HostError> {
    let path = home.join(SHARED_PROFILES_DIR).join(SHARED_PROFILES_FILE);
    let mut shared = read_shared_profiles_from(&path)?;
    let vms = vm_logins(config, &shared, ports);
    let cluster_gc::GcDecisions { gone, unavailable } = cluster_gc::classify_profiles(home, &vms);
    let logins = gone
        .iter()
        .filter_map(|id| vm_login_to_remove(store, config, &shared, &vms[id], id, ports))
        .collect();
    let removed = remove_vm_logins(store, config, &mut shared, logins);
    if !removed.is_empty() {
        write_shared_profiles_to(&path, &shared)?;
    }
    Ok((removed, unavailable))
}

#[tauri::command]
fn get_config(app: AppHandle) -> Result<HostConfig, HostError> {
    let _guard = config_lock();
    with_config_notice(read_host_config(&app), config_notice())
}

/// The notice goes with an error too: both files can be damaged.
fn with_config_notice(
    config: Result<HostConfig, HostError>,
    notice: Option<String>,
) -> Result<HostConfig, HostError> {
    match (config, notice) {
        (Ok(config), notice) => Ok(HostConfig { notice, ..config }),
        (Err(error), Some(notice)) => Err(HostError::WithNotice(Box::new(error), notice)),
        (Err(error), None) => Err(error),
    }
}

fn read_host_config(app: &AppHandle) -> Result<HostConfig, HostError> {
    let home = home_dir().ok_or_else(|| std::io::Error::other("home unavailable"))?;
    // Lock before re-reading either registry. Hold through GC decisions,
    // shared-file replacement, mirroring and keychain cleanup.
    let directory = home.join(SHARED_PROFILES_DIR);
    std::fs::create_dir_all(&directory)?;
    let _profiles_guard =
        ProfilesLock::acquire(&directory.join("profiles.json.lock"), PROFILES_LOCK_TIMEOUT)?;
    let mut persisted = read_persisted_config(app)?;
    migrate_legacy(app, &mut persisted)?;

    // Consult the engine registry before exposing any signing credentials.
    let (removed, unavailable) = remove_logins_of_gone_vms(
        &desktop_credential_store(),
        &home,
        &mut persisted,
        &vm_ports(),
    )?;
    if !removed.is_empty() {
        write_persisted_config(app, &persisted)?;
    }

    let api_key = persisted
        .selected_cluster_id
        .as_deref()
        .filter(|id| !unavailable.contains(*id))
        .and_then(|id| read_api_key(&cluster_keychain_account(id)));

    Ok(HostConfig {
        clusters: persisted.clusters,
        selected_cluster_id: persisted.selected_cluster_id,
        api_key,
        notice: None,
    })
}

#[tauri::command]
fn get_app_mode(app: AppHandle) -> Result<Option<AppMode>, HostError> {
    let _guard = config_lock();
    let mut persisted = read_persisted_config(&app)?;
    migrate_legacy(&app, &mut persisted)?;
    Ok(effective_app_mode(&persisted))
}

/// Upgrades must preserve the historical developer shell. Only a machine
/// with neither an explicit choice nor an existing cluster is truly fresh.
fn effective_app_mode(persisted: &PersistedConfig) -> Option<AppMode> {
    persisted
        .app_mode
        .or_else(|| (!persisted.clusters.is_empty()).then_some(AppMode::Developer))
}

#[tauri::command]
fn set_app_mode(app: AppHandle, mode: AppMode) -> Result<(), HostError> {
    let _guard = config_lock();
    let mut persisted = read_persisted_config(&app)?;
    migrate_legacy(&app, &mut persisted)?;
    persisted.app_mode = Some(mode);
    write_persisted_config(&app, &persisted)
}

/// Before a server is asked for a key that it gives out once.
#[tauri::command]
fn check_can_add_cluster(app: AppHandle) -> Result<(), HostError> {
    let _guard = config_lock();
    let mut persisted = read_persisted_config(&app)?;
    migrate_legacy(&app, &mut persisted)?;
    new_key::check_it_can_be_saved(&desktop_credential_store(), &[&config_path(&app)?])
}

#[tauri::command]
fn add_cluster(app: AppHandle, input: AddClusterInput) -> Result<Cluster, HostError> {
    let _guard = config_lock();
    let kept = input
        .is_only_copy
        .then(|| new_key::keep_key(&input.api_server_url, &input.api_key));
    let name = input.name.clone();
    match (save_new_cluster(&app, input), kept) {
        (Err(error), Some(kept)) => {
            let notice = kept.how_to_save(&unused_profile_name(&name));
            Err(HostError::WithNotice(Box::new(error), notice))
        }
        (saved, kept) => {
            if let Some(kept) = kept {
                kept.remove();
            }
            saved
        }
    }
}

/// A name that no login of the CLI has yet.
fn unused_profile_name(name: &str) -> String {
    let profiles = read_shared_profiles_to_change()
        .unwrap_or_default()
        .profiles;
    let numbered = (2..).map(|number| format!("{name}-{number}"));
    std::iter::once(name.to_string())
        .chain(numbered)
        .find(|name| !profiles.contains_key(name))
        .expect("there is always one more")
}

fn save_new_cluster(app: &AppHandle, input: AddClusterInput) -> Result<Cluster, HostError> {
    let mut persisted = read_persisted_config(app)?;
    migrate_legacy(app, &mut persisted)?;

    let cluster = Cluster {
        id: uuid::Uuid::new_v4().to_string(),
        name: input.name,
        api_server_url: input.api_server_url,
        created_at: chrono::Utc::now().to_rfc3339(),
        synced_key_id: None,
        state_backend_url: input.state_backend_url,
        last_bootstrap_input: input.last_bootstrap_input,
        install_generation: input.install_generation,
        cloud_formation_stack_name: input.cloud_formation_stack_name,
        aws_account_id: input.aws_account_id,
        aws_region: input.aws_region,
    };

    let account = cluster_keychain_account(&cluster.id);
    let store = desktop_credential_store();
    put_key(&store, &account, &input.api_key, false)?;
    persisted.clusters.push(cluster.clone());
    persisted.selected_cluster_id = Some(cluster.id.clone());
    if let Err(error) = write_persisted_config(app, &persisted) {
        // No cluster has this name, so nothing would find the key again.
        let _ = remove_key(&store, &account);
        return Err(error);
    }
    let is_saved = stored_key(&store, &account)? == Some(input.api_key)
        && read_config_file(app)?
            .clusters
            .iter()
            .any(|c| c.id == cluster.id && c.api_server_url == cluster.api_server_url);
    if !is_saved {
        return Err(HostError::NotSaved(cluster.name));
    }
    Ok(cluster)
}

#[tauri::command]
fn select_cluster(app: AppHandle, cluster_id: Option<String>) -> Result<(), HostError> {
    let _guard = config_lock();
    let mut persisted = read_persisted_config(&app)?;
    migrate_legacy(&app, &mut persisted)?;

    if let Some(ref id) = cluster_id {
        if !persisted.clusters.iter().any(|c| &c.id == id) {
            return Err(HostError::ClusterNotFound(id.clone()));
        }
    }
    persisted.selected_cluster_id = cluster_id;
    write_persisted_config(&app, &persisted)
}

/// Set (or clear, with `None`) the cached `stateBackendUrl` on a
/// cluster. Settings calls this after promotion (clear, since the
/// local state has been archived) and after demotion (set to the
/// URL we demoted from, so a future re-promotion can default the
/// input field). Idempotent.
#[tauri::command]
fn set_cluster_state_backend(
    app: AppHandle,
    cluster_id: String,
    url: Option<String>,
) -> Result<(), HostError> {
    let _guard = config_lock();
    let mut persisted = read_persisted_config(&app)?;
    migrate_legacy(&app, &mut persisted)?;

    let cluster = persisted
        .clusters
        .iter_mut()
        .find(|c| c.id == cluster_id)
        .ok_or_else(|| HostError::ClusterNotFound(cluster_id.clone()))?;
    cluster.state_backend_url = url;
    write_persisted_config(&app, &persisted)
}

#[tauri::command]
fn remove_cluster(app: AppHandle, cluster_id: String) -> Result<(), HostError> {
    let _guard = config_lock();
    let mut persisted = read_persisted_config(&app)?;
    migrate_legacy(&app, &mut persisted)?;

    let Some(index) = persisted.clusters.iter().position(|c| c.id == cluster_id) else {
        return Err(HostError::ClusterNotFound(cluster_id));
    };
    let cluster = persisted.clusters.remove(index);

    // A shared profile that is not the desktop's copy stays, with its key.
    let shared = read_shared_profiles_to_change()?;
    let keeps_key = shared.profiles.get(&cluster_id).is_some_and(|entry| {
        vm_profile_uses_os_store(entry.managed.as_deref()) && !is_copy_of_cluster(entry, &cluster)
    });
    if !keeps_key {
        remove_key(
            &desktop_credential_store(),
            &cluster_keychain_account(&cluster_id),
        )?;
    }

    // If we removed the selected cluster, fall back to the first
    // remaining one (or null when the list is now empty).
    if persisted.selected_cluster_id.as_deref() == Some(cluster_id.as_str()) {
        persisted.selected_cluster_id = persisted.clusters.first().map(|c| c.id.clone());
    }
    write_config_without(&app, &persisted, &[cluster])
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AwsProfile {
    name: String,
    /// True when the profile is configured for SSO (sso_session = ...
    /// or legacy sso_start_url). Surfaced to the wizard so the UI can
    /// hint at `aws sso login` failures distinctly from access-key
    /// profiles.
    is_sso: bool,
    /// Source file the profile was discovered in — purely informational.
    source: AwsProfileSource,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum AwsProfileSource {
    Config,
    Credentials,
}

/// Enumerate AWS profiles from `~/.aws/config` and `~/.aws/credentials`.
/// Returns an empty list if neither file exists. Parses INI lazily —
/// any malformed section is skipped silently rather than aborting the
/// whole listing, so the wizard always has *something* to show.
#[tauri::command]
fn list_aws_profiles() -> Result<Vec<AwsProfile>, HostError> {
    let home = match home_dir() {
        Some(home) => home,
        None => return Ok(Vec::new()),
    };
    let aws_dir = home.join(".aws");
    let mut out: Vec<AwsProfile> = Vec::new();

    let config_path = aws_dir.join("config");
    if config_path.exists() {
        if let Ok(text) = fs::read_to_string(&config_path) {
            for (name, body) in parse_ini_sections(&text) {
                // Strip the `profile ` prefix that ~/.aws/config uses
                // for everything except `[default]`. Skip sso-session
                // sections — they're not profiles, just shared config.
                let profile_name = if name == "default" {
                    Some("default".to_string())
                } else {
                    name.strip_prefix("profile ")
                        .map(|rest| rest.trim().to_string())
                };
                if let Some(profile_name) = profile_name {
                    let is_sso = body.contains("sso_session") || body.contains("sso_start_url");
                    out.push(AwsProfile {
                        name: profile_name,
                        is_sso,
                        source: AwsProfileSource::Config,
                    });
                }
            }
        }
    }

    let creds_path = aws_dir.join("credentials");
    if creds_path.exists() {
        if let Ok(text) = fs::read_to_string(&creds_path) {
            for (name, _body) in parse_ini_sections(&text) {
                if out.iter().any(|p| p.name == name) {
                    continue;
                }
                out.push(AwsProfile {
                    name,
                    is_sso: false,
                    source: AwsProfileSource::Credentials,
                });
            }
        }
    }

    Ok(out)
}

/// Tiny INI section parser — yields (section_name, section_body) for
/// each `[section]` block. Good enough for `~/.aws/*`; doesn't try to
/// be a general-purpose INI reader.
fn parse_ini_sections(text: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut current_name: Option<String> = None;
    let mut current_body = String::new();
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.starts_with('[') && line.ends_with(']') {
            if let Some(name) = current_name.take() {
                out.push((name, std::mem::take(&mut current_body)));
            }
            current_name = Some(line[1..line.len() - 1].trim().to_string());
            continue;
        }
        if current_name.is_some() {
            current_body.push_str(raw_line);
            current_body.push('\n');
        }
    }
    if let Some(name) = current_name {
        out.push((name, current_body));
    }
    out
}

// Resolve the path to the compiled bootstrap sidecar. Dev-only: uses
// CARGO_MANIFEST_DIR to find the sibling `sidecar/dist/main.mjs`.
// Production packaging (bundling the sidecar into the installer as a
// Tauri resource or externalBin) is tracked in RFC 0017 alongside the
// downloadable bootstrapper stack.
fn sidecar_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("sidecar")
        .join("dist")
        .join("main.mjs")
}

/// Spawn the sidecar with the given JSON input, stream NDJSON events
/// back to the frontend via the Tauri Channel, and return whatever
/// the sidecar emits as its final `result` line.
///
/// Each sidecar invocation reads one JSON object from stdin and
/// terminates after emitting `{type: "result", ...}` or
/// `{type: "error", ...}` on stdout. The sidecar internally
/// dispatches on the input's `kind` field — see `sidecar/src/main.ts`.
async fn invoke_sidecar(
    input: serde_json::Value,
    on_event: Channel<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let script = sidecar_path();
    if !script.exists() {
        return Err(format!(
            "sidecar not built. Run `pnpm --filter @appliance.sh/desktop run sidecar:build` first. (expected at {})",
            script.display()
        ));
    }

    let mut child = quiet_command("node")
        .arg(&script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            // The Node sidecar drives the AWS bootstrap path (Pulumi
            // automation), which still needs a system Node. Day-to-day
            // local-runtime use no longer touches this code path —
            // the helper-install flow uses the Bun-compiled CLI
            // directly. So this error is only surfaced when an
            // operator runs the bootstrap wizard without Node.
            if e.kind() == std::io::ErrorKind::NotFound {
                "Node.js is not installed or not on PATH. The AWS bootstrap flow requires Node — \
install it from https://nodejs.org/ (or `brew install node`) and retry. The Local Runtime page \
doesn't need Node and should work without this dependency."
                    .to_string()
            } else {
                format!("failed to spawn node sidecar: {}", e)
            }
        })?;

    // Write the input JSON to stdin and close it so the sidecar's
    // `for await (const chunk of process.stdin)` loop terminates.
    {
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "sidecar stdin unavailable".to_string())?;
        let payload = serde_json::to_vec(&input).map_err(|e| e.to_string())?;
        stdin
            .write_all(&payload)
            .await
            .map_err(|e| format!("failed to write sidecar stdin: {}", e))?;
    }

    // Tee stderr into `log`-level events so Pulumi's warnings surface
    // in the UI instead of disappearing. Runs on a detached task so
    // it doesn't block the stdout reader.
    if let Some(stderr) = child.stderr.take() {
        let stderr_channel = on_event.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = stderr_channel.send(serde_json::json!({
                    "type": "log",
                    "level": "info",
                    "message": line,
                }));
            }
        });
    }

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "sidecar stdout unavailable".to_string())?;
    let mut lines = BufReader::new(stdout).lines();

    let mut final_result: Option<serde_json::Value> = None;
    let mut error: Option<String> = None;

    while let Ok(Some(line)) = lines.next_line().await {
        let event: serde_json::Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(_) => {
                // Not JSON — surface as a log event. Sidecar should
                // always emit NDJSON, but anything else (e.g. a node
                // crash trace) still reaches the user.
                let _ = on_event.send(serde_json::json!({
                    "type": "log",
                    "level": "warn",
                    "message": line,
                }));
                continue;
            }
        };

        match event.get("type").and_then(|v| v.as_str()) {
            Some("result") => final_result = event.get("result").cloned(),
            Some("error") => {
                error = event
                    .get("error")
                    .and_then(|v| v.as_str())
                    .map(String::from)
                    .or(Some("sidecar reported unspecified error".to_string()));
            }
            _ => {
                let _ = on_event.send(event);
            }
        }
    }

    let status = child
        .wait()
        .await
        .map_err(|e| format!("sidecar wait failed: {}", e))?;

    if let Some(e) = error {
        return Err(e);
    }
    if !status.success() {
        return Err(format!("sidecar exited with {}", status));
    }
    final_result.ok_or_else(|| "sidecar exited without producing a result".to_string())
}

/// Drive a helper-install by spawning the bundled, statically-linked
/// `appliance` CLI binary with `local install --json`.
///
/// The binary is registered as a Tauri externalBin (see tauri.conf
/// `bundle.externalBin`) and resolved here via tauri-plugin-shell's
/// `sidecar` API. The same binary is also published as a GitHub
/// Release asset by `.github/workflows/release-cli-binaries.yml`
/// for standalone CLI users; the desktop ships its own copy so the
/// first-start flow doesn't depend on a network download.
///
/// The CLI emits NDJSON: one JSON object per stdout line, with a
/// final `{type: "result", result: {outcomes: [...]}}`. Progress
/// lines flow through `on_event` so the UI can render live status.
/// Because the CLI is a Bun-compiled binary with no runtime
/// dependencies, this works on a fresh user's machine without Node
/// or any other runtime — the original bootstrap deadlock is gone.
#[tauri::command]
async fn local_helper_install(
    app: AppHandle,
    input: serde_json::Value,
    on_event: Channel<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let _work = switch::Work::Install.begin();
    let payload = match input {
        serde_json::Value::Object(map) => map,
        serde_json::Value::Null => serde_json::Map::new(),
        other => {
            return Err(format!(
                "local_helper_install expected an object input, got: {}",
                other
            ))
        }
    };

    let force = payload
        .get("force")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let tools: Vec<String> = match payload.get("tools") {
        Some(serde_json::Value::Array(arr)) => arr
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect(),
        Some(serde_json::Value::Null) | None => Vec::new(),
        Some(other) => {
            return Err(format!(
                "`tools` must be an array of strings, got: {}",
                other
            ))
        }
    };

    let mut args: Vec<String> = vec!["local".into(), "install".into()];
    for t in &tools {
        args.push(t.clone());
    }
    if force {
        args.push("--force".into());
    }
    args.push("--json".into());

    let sidecar = app
        .shell()
        .sidecar("appliance")
        .map_err(|e| {
            format!(
                "Bundled appliance CLI is unavailable: {e}. Rebuild with `pnpm --filter @appliance.sh/desktop build` so the CLI binary lands in src-tauri/binaries/."
            )
        })?
        .args(&args);

    let (mut rx, _child) = sidecar
        .spawn()
        .map_err(|e| format!("failed to spawn appliance CLI: {e}"))?;

    let mut final_outcomes: Option<serde_json::Value> = None;
    let mut error: Option<String> = None;
    let mut exit_code: Option<i32> = None;

    while let Some(event) = rx.recv().await {
        match event {
            CommandEvent::Stdout(bytes) => {
                handle_cli_line(&bytes, &on_event, &mut final_outcomes, &mut error);
            }
            CommandEvent::Stderr(bytes) => {
                let line = String::from_utf8_lossy(&bytes).trim().to_string();
                if !line.is_empty() {
                    let _ = on_event.send(serde_json::json!({
                        "type": "log",
                        "level": "info",
                        "message": line,
                    }));
                }
            }
            CommandEvent::Error(msg) => {
                error = Some(msg);
            }
            CommandEvent::Terminated(payload) => {
                exit_code = payload.code;
            }
            _ => {}
        }
    }

    if let Some(msg) = error {
        return Err(msg);
    }
    let outcomes = final_outcomes.unwrap_or_else(|| {
        if exit_code.map(|c| c != 0).unwrap_or(true) {
            serde_json::json!([{
                "tool": "cli",
                "status": "failed",
                "message": format!(
                    "appliance CLI exited with code {}",
                    exit_code.map_or_else(|| "?".to_string(), |c| c.to_string()),
                ),
            }])
        } else {
            serde_json::json!([])
        }
    });

    Ok(serde_json::json!({ "outcomes": outcomes }))
}

/// Parse one line of CLI stdout. Most lines are NDJSON; anything that
/// fails to parse is forwarded as a log event so we don't drop output
/// (e.g. if chalk color codes ever leak through despite --json).
fn handle_cli_line(
    bytes: &[u8],
    on_event: &Channel<serde_json::Value>,
    final_outcomes: &mut Option<serde_json::Value>,
    error: &mut Option<String>,
) {
    let line = String::from_utf8_lossy(bytes);
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return;
    }
    let parsed: serde_json::Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(_) => {
            let _ = on_event.send(serde_json::json!({
                "type": "log",
                "level": "info",
                "message": trimmed,
            }));
            return;
        }
    };
    let kind = parsed.get("type").and_then(|v| v.as_str()).unwrap_or("");
    match kind {
        "result" => {
            *final_outcomes = parsed
                .get("result")
                .and_then(|r| r.get("outcomes"))
                .cloned();
        }
        "error" => {
            *error = parsed
                .get("error")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
        }
        _ => {
            let _ = on_event.send(parsed);
        }
    }
}

/// Drive a full bootstrap (phases 1–3) via the sidecar. The frontend
/// passes `{bootstrapInput, options?}`; this command tags the payload
/// with `kind: "bootstrap"` so the sidecar dispatches to runBootstrap.
#[tauri::command]
async fn run_bootstrap(
    app: AppHandle,
    input: serde_json::Value,
    on_event: Channel<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let _work = switch::Work::ClusterChange.begin();
    // It ends with a key that the new server gives out once.
    check_can_add_cluster(app).map_err(|error| error.to_string())?;
    let mut payload = match input {
        serde_json::Value::Object(map) => map,
        other => {
            return Err(format!(
                "run_bootstrap expected an object input, got: {}",
                other
            ))
        }
    };
    payload.insert(
        "kind".to_string(),
        serde_json::Value::String("bootstrap".to_string()),
    );
    invoke_sidecar(serde_json::Value::Object(payload), on_event).await
}

/// Run phase 3 (state promotion) standalone via the sidecar. Used by
/// the Settings page to detach a cluster's state from this device
/// after the fact.
#[tauri::command]
async fn promote_state(
    input: serde_json::Value,
    on_event: Channel<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let _work = switch::Work::ClusterChange.begin();
    let mut payload = match input {
        serde_json::Value::Object(map) => map,
        other => {
            return Err(format!(
                "promote_state expected an object input, got: {}",
                other
            ))
        }
    };
    payload.insert(
        "kind".to_string(),
        serde_json::Value::String("promote-state".to_string()),
    );
    invoke_sidecar(serde_json::Value::Object(payload), on_event).await
}

/// Inverse of `promote_state`: pull installer Pulumi state out of S3
/// back into the local file backend on this device. Used by Settings
/// to reattach a cluster's installer state for offline / debugging
/// work.
#[tauri::command]
async fn demote_state(
    input: serde_json::Value,
    on_event: Channel<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let _work = switch::Work::ClusterChange.begin();
    let mut payload = match input {
        serde_json::Value::Object(map) => map,
        other => {
            return Err(format!(
                "demote_state expected an object input, got: {}",
                other
            ))
        }
    };
    payload.insert(
        "kind".to_string(),
        serde_json::Value::String("demote-state".to_string()),
    );
    invoke_sidecar(serde_json::Value::Object(payload), on_event).await
}

/// Self-update the api-server + api-worker on the cluster to a new
/// image version. The sidecar runs the mirror-to-ECR step (needs
/// docker, which Lambda doesn't have) then drives the deploys via
/// the cluster's existing deployment API.
#[tauri::command]
async fn update_api_server(
    input: serde_json::Value,
    on_event: Channel<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let _work = switch::Work::ClusterChange.begin();
    let mut payload = match input {
        serde_json::Value::Object(map) => map,
        other => {
            return Err(format!(
                "update_api_server expected an object input, got: {}",
                other
            ))
        }
    };
    payload.insert(
        "kind".to_string(),
        serde_json::Value::String("update-api-server".to_string()),
    );
    invoke_sidecar(serde_json::Value::Object(payload), on_event).await
}

/// Re-run phase 1 against the cluster's installer stack to update the
/// infra baseline (state bucket, ECR, CloudFront, edge router, system
/// roles, etc.) to whatever ships with this version of @appliance.sh/infra.
#[tauri::command]
async fn update_baseline(
    input: serde_json::Value,
    on_event: Channel<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let _work = switch::Work::ClusterChange.begin();
    let mut payload = match input {
        serde_json::Value::Object(map) => map,
        other => {
            return Err(format!(
                "update_baseline expected an object input, got: {}",
                other
            ))
        }
    };
    payload.insert(
        "kind".to_string(),
        serde_json::Value::String("update-baseline".to_string()),
    );
    invoke_sidecar(serde_json::Value::Object(payload), on_event).await
}

/// Resolve the latest semver-shaped tag on a ghcr.io image. The
/// sidecar talks Docker Registry v2 directly (anonymous pull token).
/// No event stream — this is a single-shot lookup, but we route it
/// through the sidecar for consistency with the rest of the
/// bootstrap-pkg surface.
#[tauri::command]
async fn latest_api_server_version(
    input: serde_json::Value,
    on_event: Channel<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let mut payload = match input {
        serde_json::Value::Object(map) => map,
        serde_json::Value::Null => serde_json::Map::new(),
        other => {
            return Err(format!(
                "latest_api_server_version expected an object or null input, got: {}",
                other
            ))
        }
    };
    payload.insert(
        "kind".to_string(),
        serde_json::Value::String("latest-version".to_string()),
    );
    invoke_sidecar(serde_json::Value::Object(payload), on_event).await
}

/// Destroy the installer stack this device bootstrapped (the inverse of
/// `run_bootstrap`). The sidecar runs `pulumi destroy` against the
/// installer state in `~/.appliance` and archives the local state. This
/// only tears down the base AWS infrastructure — user-deployed
/// appliances live in a separate Pulumi project and must be destroyed
/// first. The frontend forgets the local cluster registration once this
/// resolves.
#[tauri::command]
async fn teardown_cluster(
    input: serde_json::Value,
    on_event: Channel<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let _work = switch::Work::ClusterChange.begin();
    let mut payload = match input {
        serde_json::Value::Object(map) => map,
        serde_json::Value::Null => serde_json::Map::new(),
        other => {
            return Err(format!(
                "teardown_cluster expected an object or null input, got: {}",
                other
            ))
        }
    };
    payload.insert(
        "kind".to_string(),
        serde_json::Value::String("teardown".to_string()),
    );
    invoke_sidecar(serde_json::Value::Object(payload), on_event).await
}

// Default cluster name + namespace the desktop's runtime-config
// resolution falls back to. `appliance-local` doubles as the
// "unset cluster name" sentinel kube_target_args maps to the
// canonical microVM. Must match DEFAULT_LOCAL_CLUSTER_NAME in
// `packages/infra/src/lib/local/LocalContainerDeploymentService.ts`.
const DEFAULT_LOCAL_CLUSTER_NAME: &str = "appliance-local";
const DEFAULT_LOCAL_NAMESPACE: &str = "appliance";
const DEFAULT_LOCAL_HOST_PORT: u16 = 8081;
// Stable cluster id == profile name used by the CLI's `--profile`
// flag and the shared profiles.json key. Survives as the id the
// pre-Phase-4 URL migration rewrites in place.
const LOCAL_RUNTIME_CLUSTER_ID: &str = "local-runtime";
const MICROVM_CLUSTER_NAME: &str = "Dev Machine";
// Pre-rename cluster label; sync_microvm_cluster migrates persisted
// entries carrying it (bare or "(name)"-qualified) to the current one.
const LEGACY_MICROVM_CLUSTER_NAME: &str = "MicroVM Runtime";
// Mirrors MICROVM_PROFILE in packages/cli/src/appliance-vm.ts — the
// CLI's `vm up` writes this profile; the desktop adopts it as a
// cluster with the same stable id.
const MICROVM_CLUSTER_ID: &str = "microvm";

// Tools the local-runtime path shells out to. Centralised so preflight
// + spawn error mapping stay in sync — if one of these is renamed or a
// new one is added (e.g. `crane`), everything downstream picks it up.
//
// `auto_installable` mirrors the `Provider.autoInstallable` flag in
// `@appliance.sh/helper`. The UI uses it to decide whether to render
// an Install button vs. fall back to copy-paste guidance. Stays in
// lockstep with the helper's provider definitions.
struct PrereqTool {
    name: &'static str,
    purpose: &'static str,
    // Argv to print a version banner. Tool-specific: kubectl predates
    // `--version` and only accepts `version --client`.
    version_args: &'static [&'static str],
    auto_installable: bool,
}

const LOCAL_PREREQS: &[PrereqTool] = &[
    PrereqTool {
        name: "docker",
        purpose: "Container runtime for the deprecated host-Docker local runtime. App deploys no longer need it — images build server-side.",
        version_args: &["--version"],
        // Container runtimes are an OS-level install (kernel
        // features, privileged daemon, GUI on macOS); we can't ship
        // one, so guidance-only.
        auto_installable: false,
    },
    PrereqTool {
        name: "kubectl",
        purpose: "Used to read Deployments / Services / pod logs from the microVM.",
        version_args: &["version", "--client"],
        auto_installable: true,
    },
];

/// Per-OS install command for a prerequisite. Surfaced to the UI so
/// the user can copy-paste a working install line for their platform
/// instead of hunting through docs after seeing a spawn error.
fn install_hint(tool: &str) -> &'static str {
    if cfg!(target_os = "macos") {
        match tool {
            "docker" => "Install any container runtime (Docker Desktop, OrbStack, Colima, Rancher Desktop). https://www.docker.com/products/docker-desktop/ — https://orbstack.dev — https://github.com/abiosoft/colima",
            "kubectl" => "brew install kubectl",
            _ => "",
        }
    } else if cfg!(target_os = "linux") {
        match tool {
            "docker" => "Install any container runtime (Docker Engine, Podman, Rancher Desktop). Docker Engine: curl -fsSL https://get.docker.com | sh",
            "kubectl" => "curl -LO https://dl.k8s.io/release/$(curl -L -s https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl && sudo install -m 0755 kubectl /usr/local/bin/kubectl",
            _ => "",
        }
    } else if cfg!(target_os = "windows") {
        match tool {
            "docker" => "Install any container runtime (Docker Desktop, Rancher Desktop, Podman Desktop). https://www.docker.com/products/docker-desktop/",
            "kubectl" => "winget install Kubernetes.kubectl",
            _ => "",
        }
    } else {
        ""
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PreflightCheck {
    /// Tool name as invoked on the command line (`docker`, `kubectl`, …).
    tool: String,
    /// True when the tool resolved on PATH and `<tool> --version` exited 0.
    installed: bool,
    /// First non-empty line of stdout from `<tool> --version`. Useful for
    /// confirming compatibility (e.g. older tool versions miss flags).
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    /// One-line human description of what this tool is used for.
    purpose: String,
    /// Platform-appropriate install command. Empty on unsupported OSes.
    install_hint: String,
    /// True when `appliance local install <tool>` can ship a working
    /// binary without manual steps. Drives whether the UI shows an
    /// Install button vs. only the copy-paste hint.
    auto_installable: bool,
    /// stderr captured when the version check itself failed (e.g. docker
    /// daemon not running for `docker version`). Lets the UI distinguish
    /// "not installed" from "installed but broken".
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    /// For docker only: whether a daemon is actually *reachable*, not
    /// just whether the CLI is installed. `None` for tools where daemon
    /// state is meaningless (kubectl), so the UI only special-cases
    /// docker. A `Some(false)` here is "installed but not running".
    #[serde(skip_serializing_if = "Option::is_none")]
    daemon_running: Option<bool>,
    /// For docker only, meaningful when `daemon_running` is `Some(false)`:
    /// whether appliance can start the runtime itself (colima is the
    /// active runtime). Drives a "Start runtime" button vs. manual-start
    /// guidance in the doctor view.
    #[serde(skip_serializing_if = "Option::is_none")]
    daemon_startable: Option<bool>,
}

/// Probe each required CLI tool with `--version`. Designed to never
/// fail the call itself — every tool returns a structured record the UI
/// can render even when nothing is installed, so users can copy the
/// install commands without first hitting a cryptic spawn error.
#[tauri::command]
async fn local_preflight() -> Vec<PreflightCheck> {
    let mut out = Vec::with_capacity(LOCAL_PREREQS.len() + 1);
    // Windows: WSL2 is THE gating prerequisite — the Dev Machine is a
    // WSL2 distro. Without this row, a machine with WSL missing or
    // virtualization disabled shows an all-green checkup and then dies
    // minutes later at first boot with a generic error.
    #[cfg(windows)]
    out.push(wsl_preflight_check().await);
    for tool in LOCAL_PREREQS {
        let mut check = probe_tool(tool).await;
        // Docker is special: `--version` only proves the CLI exists, not
        // that a daemon is reachable. Probe the daemon too so the doctor
        // view can show "installed but not running" (and offer to start
        // it) instead of a misleading green check followed by a failed
        // Start. kubectl has no daemon, so leave its fields None.
        if tool.name == "docker" && check.installed {
            let reachable = docker_daemon_reachable().await;
            check.daemon_running = Some(reachable);
            if !reachable {
                let startable = colima_is_active_runtime().await;
                check.daemon_startable = Some(startable);
                check.error = Some(if startable {
                    "Docker is installed but its colima VM isn't running.".to_string()
                } else {
                    docker_unreachable_hint()
                });
            }
        }
        out.push(check);
    }
    out
}

/// Decode wsl.exe output: BOM means UTF-16LE; otherwise a NUL in byte
/// positions 2, 4, 6, ... of the first 64 bytes is the UTF-16LE tell.
/// This crate drives appliance-vm as a sidecar binary, so the small
/// platform-neutral decoder is fixture-locked instead of code-shared.
#[cfg_attr(not(windows), allow(dead_code))]
// Keep `chunks_exact` until the crate MSRV reaches Rust 1.88 (`slice::as_chunks`).
#[allow(unknown_lints, clippy::chunks_exact_to_as_chunks)]
fn decode_wsl_text(bytes: &[u8]) -> String {
    let has_bom = bytes.starts_with(&[0xff, 0xfe]);
    let has_utf16_nul = bytes
        .iter()
        .take(64)
        .skip(1)
        .step_by(2)
        .any(|&byte| byte == 0);
    if has_bom || has_utf16_nul {
        let payload = if has_bom { &bytes[2..] } else { bytes };
        let units: Vec<u16> = payload
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

#[cfg(windows)]
const WSL_MIRRORED_REMEDIATION: &str =
    "Set `networkingMode=NAT` under `[wsl2]` in `%USERPROFILE%\\.wslconfig` \
     (or remove the setting), run `wsl --shutdown`, then retry.";

#[cfg(any(windows, test))]
fn wslconfig_uses_mirrored_networking(text: &str) -> bool {
    let mut in_wsl2 = false;
    let mut mode: Option<&str> = None;
    for raw in text.lines() {
        let line = raw.trim().trim_start_matches('\u{feff}');
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_wsl2 = line[1..line.len() - 1].trim().eq_ignore_ascii_case("wsl2");
            continue;
        }
        if !in_wsl2 {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if key.trim().eq_ignore_ascii_case("networkingMode") {
            mode = Some(value.split(['#', ';']).next().unwrap_or_default().trim());
        }
    }
    mode.is_some_and(|value| value.eq_ignore_ascii_case("mirrored"))
}

#[cfg(any(windows, test))]
fn decode_wslconfig(bytes: &[u8]) -> String {
    decode_wsl_text(bytes)
}

/// Probe WSL2 readiness for the doctor view. Reports "installed but
/// broken" with wsl.exe's own first diagnostic line (virtualization
/// disabled, kernel outdated, …) rather than a bare boolean.
#[cfg(windows)]
async fn wsl_preflight_check() -> PreflightCheck {
    let mirrored = std::env::var_os("USERPROFILE")
        .and_then(|home| std::fs::read(std::path::PathBuf::from(home).join(".wslconfig")).ok())
        .is_some_and(|bytes| wslconfig_uses_mirrored_networking(&decode_wslconfig(&bytes)));
    if mirrored {
        return PreflightCheck {
            tool: "wsl".to_string(),
            installed: false,
            version: None,
            purpose: "Windows Subsystem for Linux 2 — mirrored networking is unsupported by the Dev Machine.".to_string(),
            install_hint: WSL_MIRRORED_REMEDIATION.to_string(),
            auto_installable: false,
            error: Some("WSL mirrored networking is enabled.".to_string()),
            daemon_running: None,
            daemon_startable: None,
        };
    }
    let probe = quiet_command("wsl.exe").arg("--status").output().await;
    let (installed, version, error) = match probe {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (
            false,
            None,
            Some("WSL is not installed (wsl.exe not found).".to_string()),
        ),
        Err(e) => (false, None, Some(format!("could not run wsl.exe: {e}"))),
        Ok(out) if out.status.success() => (true, Some("WSL2 ready".to_string()), None),
        Ok(out) => {
            let text = decode_wsl_text(&[&out.stdout[..], &out.stderr[..]].concat());
            let first = text
                .lines()
                .map(str::trim)
                .find(|l| !l.is_empty())
                .unwrap_or("WSL is not ready")
                .to_string();
            (false, None, Some(first))
        }
    };
    PreflightCheck {
        tool: "wsl".to_string(),
        installed,
        version,
        purpose: "Windows Subsystem for Linux 2 — runs the Dev Machine (the managed VM).".to_string(),
        install_hint:
            "Open PowerShell as Administrator, run `wsl --install`, then reboot. If it still fails, enable virtualization in your BIOS/UEFI and run `wsl --update`."
                .to_string(),
        auto_installable: false,
        error,
        daemon_running: None,
        daemon_startable: None,
    }
}

async fn probe_tool(tool: &PrereqTool) -> PreflightCheck {
    let probe = quiet_command(tool.name)
        .args(tool.version_args)
        .output()
        .await;
    match probe {
        Ok(output) if output.status.success() => {
            let line = String::from_utf8_lossy(&output.stdout)
                .lines()
                .next()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            PreflightCheck {
                tool: tool.name.to_string(),
                installed: true,
                version: line,
                purpose: tool.purpose.to_string(),
                install_hint: install_hint(tool.name).to_string(),
                auto_installable: tool.auto_installable,
                error: None,
                daemon_running: None,
                daemon_startable: None,
            }
        }
        Ok(output) => {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let (hint, error) = resolve_missing_hint(
                tool.name,
                if stderr.is_empty() {
                    None
                } else {
                    Some(stderr)
                },
            )
            .await;
            PreflightCheck {
                tool: tool.name.to_string(),
                installed: false,
                version: None,
                purpose: tool.purpose.to_string(),
                install_hint: hint,
                auto_installable: tool.auto_installable,
                error,
                daemon_running: None,
                daemon_startable: None,
            }
        }
        Err(err) => {
            let raw = if err.kind() == std::io::ErrorKind::NotFound {
                "not on PATH".to_string()
            } else {
                err.to_string()
            };
            let (hint, error) = resolve_missing_hint(tool.name, Some(raw)).await;
            PreflightCheck {
                tool: tool.name.to_string(),
                installed: false,
                version: None,
                purpose: tool.purpose.to_string(),
                install_hint: hint,
                auto_installable: tool.auto_installable,
                error,
                daemon_running: None,
                daemon_startable: None,
            }
        }
    }
}

/// Customise the install hint for a missing tool when an adjacent
/// runtime is already on PATH. Appliance shells out to the `docker`
/// CLI specifically, so a Colima- or Podman-only setup looks like
/// "I have a runtime" to the user but trips us up. Detect those and
/// turn the generic "install a runtime" hint into one targeted line:
///
///   * Colima present → `brew install docker` (Colima is the daemon;
///     the user just needs the matching CLI client).
///   * Podman present → suggest podman-mac-helper / aliasing (Podman
///     ships its own CLI; bridging it to `docker` gives Appliance what
///     it needs).
///
/// Returns `(install_hint, error_message)`.
async fn resolve_missing_hint(tool: &str, raw_error: Option<String>) -> (String, Option<String>) {
    if tool != "docker" {
        return (install_hint(tool).to_string(), raw_error);
    }
    if which_succeeds("colima").await {
        let hint =
            "brew install docker  # Colima is already on PATH; this adds the matching `docker` CLI client.".to_string();
        let note = "Colima is installed but Appliance needs the `docker` CLI (it shells out to `docker build` / `docker save`). Install the client alongside the runtime."
            .to_string();
        return (hint, merge_note(raw_error, note));
    }
    if which_succeeds("podman").await {
        let hint = if cfg!(target_os = "macos") {
            "brew install podman-mac-helper && sudo podman-mac-helper install  # exposes Podman as a `docker`-compatible socket+CLI".to_string()
        } else {
            "Install the `podman-docker` package, or alias `docker` to `podman`".to_string()
        };
        let note = "Podman is installed but Appliance shells out to the `docker` CLI. Bridge them via podman-docker / an alias and retry."
            .to_string();
        return (hint, merge_note(raw_error, note));
    }
    (install_hint(tool).to_string(), raw_error)
}

async fn which_succeeds(cmd: &str) -> bool {
    quiet_command(cmd)
        .arg("--version")
        .output()
        .await
        .map(|o| o.status.success())
        .unwrap_or(false)
}

fn merge_note(raw: Option<String>, note: String) -> Option<String> {
    match raw {
        Some(prev) if !prev.is_empty() => Some(format!("{note} ({prev})")),
        _ => Some(note),
    }
}

/// Wrap a spawn error in an actionable, installer-aware message when the
/// underlying OS error is "command not found". Other errors pass through
/// unchanged so debugging info isn't lost.
fn map_spawn_error(tool: &str, err: std::io::Error) -> String {
    if err.kind() == std::io::ErrorKind::NotFound {
        let hint = install_hint(tool);
        if hint.is_empty() {
            format!("`{tool}` is not installed or not on PATH.")
        } else {
            format!(
                "`{tool}` is not installed or not on PATH. Install it with:\n  {hint}\nThen retry."
            )
        }
    } else {
        format!("failed to spawn {tool}: {err}")
    }
}

/// Build a `tokio::process::Command` that never flashes a console
/// window on Windows. The desktop is a GUI (windowless) process, so
/// spawning a console child (`appliance-vm.exe`, `kubectl`, `node`)
/// allocates a fresh console that blinks on screen by default — and the
/// VM status poll runs every few seconds. Every raw spawn in this crate
/// must go through here (tauri's shell-plugin sidecars already hide
/// their consoles themselves).
fn quiet_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd
}

async fn run_status_command(args: &[&str]) -> Result<(bool, String, String), String> {
    let output = quiet_command(args[0])
        .args(&args[1..])
        .output()
        .await
        .map_err(|e| map_spawn_error(args[0], e))?;
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    Ok((output.status.success(), stdout, stderr))
}

// A cold colima VM boot (disk allocation, base image pull, network
// setup) can take well over a minute on first start; bound it
// generously so a genuinely wedged `colima start` still can't hang the
// caller forever, while leaving plenty of headroom for a normal boot.
const COLIMA_START_TIMEOUT_SECS: u64 = 240;

/// Probe whether a Docker daemon is actually *reachable* — distinct
/// from "the `docker` CLI is on PATH". The preflight's `docker
/// --version` only proves the client binary exists; it exits 0 even
/// when no daemon is running. `docker version --format
/// {{.Server.Version}}` forces a round-trip to the daemon, so a
/// non-zero exit here means "installed but not running" — the exact
/// state a stopped colima VM leaves the machine in.
async fn docker_daemon_reachable() -> bool {
    matches!(
        run_status_command(&["docker", "version", "--format", "{{.Server.Version}}"]).await,
        Ok((true, _, _))
    )
}

/// Docker contexts created by GUI runtimes. When any of these exist
/// alongside colima, the machine has a competing runtime that may own
/// the default socket — auto-starting colima could race or confuse
/// it, so we stay hands-off and surface guidance instead.
const GUI_RUNTIME_CONTEXTS: [&str; 3] = ["desktop-linux", "orbstack", "rancher-desktop"];

/// Whether the user has a colima VM instance (running or stopped).
/// `colima list -j` emits one JSON object per line, one per instance;
/// empty when the user never created a VM (`colima start` would then
/// build a fresh one — a bigger action than restarting the VM they
/// already had, so we don't auto-start in that case).
async fn colima_instance_exists() -> bool {
    match run_status_command(&["colima", "list", "-j"]).await {
        Ok((true, out, _)) => out.lines().filter(|l| !l.trim().is_empty()).any(|l| {
            serde_json::from_str::<serde_json::Value>(l)
                .ok()
                .and_then(|v| {
                    v.get("name")
                        .and_then(|n| n.as_str())
                        .map(|s| !s.is_empty())
                })
                .unwrap_or(false)
        }),
        _ => false,
    }
}

/// True when colima is the runtime providing Docker on this machine —
/// the guard for auto-start: we only bring colima up when the user's
/// docker is actually backed by it, never when they're on Docker
/// Desktop / OrbStack with a stray colima install sitting alongside.
///
/// Detection, in order of confidence:
///   1. `DOCKER_HOST` points at a colima socket.
///   2. The active docker context is `colima`.
///   3. The active context is `default` (a clean `colima stop` resets
///      the context, so a stopped colima looks exactly like "no
///      runtime" here), a colima VM instance exists, and no GUI
///      runtime context is present to claim the default socket
///      instead.
async fn colima_is_active_runtime() -> bool {
    if !which_succeeds("colima").await {
        return false;
    }
    if std::env::var("DOCKER_HOST")
        .map(|h| h.contains(".colima"))
        .unwrap_or(false)
    {
        return true;
    }
    let current = match run_status_command(&["docker", "context", "show"]).await {
        Ok((true, ctx, _)) => ctx.trim().to_string(),
        _ => return false,
    };
    if current == "colima" {
        return true;
    }
    if current != "default" {
        return false;
    }
    let names: Vec<String> =
        match run_status_command(&["docker", "context", "ls", "--format", "{{.Name}}"]).await {
            Ok((true, out, _)) => out
                .lines()
                .map(|l| l.trim().to_string())
                .filter(|l| !l.is_empty())
                .collect(),
            _ => return false,
        };
    if names
        .iter()
        .any(|n| GUI_RUNTIME_CONTEXTS.contains(&n.as_str()))
    {
        return false;
    }
    colima_instance_exists().await
}

/// Platform-appropriate nudge for "Docker is installed but the daemon
/// isn't reachable" in the cases appliance can't safely auto-start
/// (Docker Desktop is a GUI app, system dockerd needs root). colima is
/// handled before we ever reach this, so we don't suggest it as the
/// primary fix here.
fn docker_unreachable_hint() -> String {
    if cfg!(target_os = "macos") {
        "Docker isn't running. Start your container runtime — Docker Desktop, OrbStack, or `colima start` — and retry.".to_string()
    } else if cfg!(target_os = "linux") {
        "Docker isn't running. Start it with `sudo systemctl start docker` and retry.".to_string()
    } else {
        "Docker isn't running. Start Docker Desktop and retry.".to_string()
    }
}

/// Like `run_status_command` but bounded by `timeout`. Reserved for the
/// few operations that can legitimately run for a minute-plus (booting
/// a colima VM) where a wedged invocation must not hang the caller
/// indefinitely.
async fn run_command_with_timeout(
    args: &[&str],
    timeout: Duration,
) -> Result<(bool, String, String), String> {
    match tokio::time::timeout(timeout, run_status_command(args)).await {
        Ok(result) => result,
        Err(_) => Err(format!(
            "`{}` timed out after {}s.",
            args.join(" "),
            timeout.as_secs()
        )),
    }
}

/// Bring the container runtime up if appliance can do so safely.
///
/// The `docker` provider is intentionally detect-only — we don't
/// install or boot arbitrary runtimes (Docker Desktop is a GUI app,
/// system dockerd needs root; both "fork system trust decisions").
/// Colima is the one exception worth automating: it's a userland CLI
/// the user installed themselves, and `colima start` is an ordinary
/// unprivileged, idempotent command — exactly what they'd type by
/// hand. So when Docker is unreachable *and* the CLI is wired to
/// colima, we start it for them; every other "daemon down" case
/// returns an actionable message instead of letting a cryptic
/// container-runtime timeout surface downstream.
async fn ensure_docker_running() -> Result<(), String> {
    if docker_daemon_reachable().await {
        return Ok(());
    }
    if !colima_is_active_runtime().await {
        return Err(docker_unreachable_hint());
    }
    // colima start is idempotent: a no-op if already running, boots the
    // VM otherwise.
    match run_command_with_timeout(
        &["colima", "start"],
        Duration::from_secs(COLIMA_START_TIMEOUT_SECS),
    )
    .await
    {
        Ok((true, _, _)) => {}
        Ok((false, _, stderr)) => {
            return Err(format!(
                "Docker isn't running and `colima start` failed: {}",
                stderr.trim()
            ));
        }
        Err(e) => return Err(e),
    }
    // The host-side docker socket can lag a beat behind colima
    // reporting ready while the forward is wired up, so poll briefly
    // rather than assuming reachability the instant `colima start`
    // returns.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        if docker_daemon_reachable().await {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(
                "colima started but the Docker daemon is still unreachable. Check `colima status` and `docker info`."
                    .to_string(),
            );
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// Start the container runtime (colima) on behalf of the user when
/// appliance can do so safely. Thin command wrapper over
/// `ensure_docker_running` so the doctor view's "Start runtime" button
/// and the implicit cluster-start path share one code path; the error
/// string carries actionable guidance for runtimes we can't auto-start.
#[tauri::command]
async fn start_container_runtime() -> Result<(), String> {
    ensure_docker_running().await
}

// ============================================================
// Local runtime support surface
//
// What remains after bare k3d's removal: the shared runtime-config
// resolution that the in-cluster api-server bootstrap and the
// engine-routed workload/log reads build on. The local runtime itself
// is the microVM (driven through the `vm`/microVM commands), an
// `appliance-base-kubernetes` cluster that registers like any other.
// ============================================================

/// Runtime input shared by the in-cluster bootstrap + the engine-routed
/// workload/log reads. All fields are optional and fall back to
/// baked-in defaults.
#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
struct LocalRuntimeInput {
    cluster_name: Option<String>,
    namespace: Option<String>,
    host_port: Option<u16>,
    data_dir: Option<String>,
    /// Which local engine kubectl-level reads (workloads, pod logs)
    /// address — "microvm" routes through the microVM's fetched
    /// kubeconfig. The sole local engine now that bare k3d is gone.
    engine: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ResolvedRuntimeConfig {
    cluster_name: String,
    namespace: String,
    host_port: u16,
    data_dir: String,
    api_server_url: String,
}

fn resolve_runtime_config(
    app: &AppHandle,
    input: &LocalRuntimeInput,
) -> Result<ResolvedRuntimeConfig, String> {
    let cluster_name = input
        .cluster_name
        .clone()
        .unwrap_or_else(|| DEFAULT_LOCAL_CLUSTER_NAME.to_string());
    let namespace = input
        .namespace
        .clone()
        .unwrap_or_else(|| DEFAULT_LOCAL_NAMESPACE.to_string());
    let host_port = input.host_port.unwrap_or(DEFAULT_LOCAL_HOST_PORT);
    let data_dir = match &input.data_dir {
        Some(p) => PathBuf::from(p),
        None => default_local_runtime_dir(app)?,
    };
    // api-server lives in-cluster behind the Ingress, reached at
    // `host_port`. URL omits the port when it's 80.
    let api_server_url = if host_port == 80 {
        format!("http://{}", IN_CLUSTER_API_SERVER_HOSTNAME)
    } else {
        format!("http://{}:{}", IN_CLUSTER_API_SERVER_HOSTNAME, host_port)
    };
    Ok(ResolvedRuntimeConfig {
        cluster_name,
        namespace,
        host_port,
        data_dir: data_dir.to_string_lossy().to_string(),
        api_server_url,
    })
}

/// Default data dir for the local runtime. Shared with the CLI:
/// `~/.appliance/local-runtime/` (same convention `appliance` already
/// uses for its credentials store + the demo script). Falling back to
/// the Tauri-managed `app_data_dir()` when $HOME is unset keeps Linux
/// CI / sandbox builds working — the only case where the env var
/// might not be set.
///
/// Migration: if the legacy `<app-config>/local-runtime/` directory
/// exists but the new one doesn't, surface a one-line warning to
/// stderr so the operator can move the data over manually. Auto-
/// migration of a multi-GB Pulumi/api-server state dir is too risky
/// to do silently.
fn default_local_runtime_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let preferred = home_dir().map(|h| h.join(SHARED_PROFILES_DIR).join("local-runtime"));
    let legacy = app
        .path()
        .app_data_dir()
        .map(|d| d.join("local-runtime"))
        .ok();

    if let Some(preferred) = preferred {
        if let Some(legacy) = legacy.as_ref() {
            if legacy.exists() && !preferred.exists() {
                eprintln!(
                    "warn: legacy local-runtime data at {} — move it to {} to share state with the CLI",
                    legacy.display(),
                    preferred.display()
                );
            }
        }
        return Ok(preferred);
    }

    legacy.ok_or_else(|| {
        "could not resolve a local-runtime data dir (no $HOME, no app data dir)".to_string()
    })
}

/// Generate a short opaque token used as BOOTSTRAP_TOKEN for the
/// in-cluster api-server. Valid only for the lifetime of this
/// bootstrap call — once we mint an api key, the token is forgotten.
fn random_bootstrap_token() -> String {
    uuid::Uuid::new_v4().to_string().replace('-', "")
}

// ============================================================
// In-cluster api-server bootstrap
//
// Generates and applies the manifests that run api-server *inside*
// the cluster — Deployment + Service + Ingress, plus a
// ServiceAccount/Role bound to the appliance namespace so the
// in-cluster api-server can drive deploys against itself via
// loadFromCluster(). The same image works against any kubernetes
// cluster; here it's pulled from the cluster-attached registry.
//
// This is the model for `appliance-base-kubernetes`: a Tauri command
// the frontend invokes against a reachable cluster (the microVM passes
// its fetched kubeconfig), independent of any host-side runtime
// lifecycle.
// ============================================================

const IN_CLUSTER_API_SERVER_NAMESPACE: &str = "appliance-system";
const IN_CLUSTER_API_SERVER_NAME: &str = "api-server";
const IN_CLUSTER_API_SERVER_HOSTNAME: &str = "api.appliance.localhost";
const IN_CLUSTER_API_SERVER_PORT: u16 = 3000;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct BootstrapInClusterInput {
    /// Override the runtime input that resolves cluster name, data
    /// dir, namespace, host port, etc. Defaults to the baked-in
    /// runtime-config defaults.
    runtime: Option<LocalRuntimeInput>,
    /// The api-server image reference. Required: the caller takes it from
    /// the signed release file, by digest. For local dev iteration build
    /// the image and push to `<registry_url>/appliance-api-server:<tag>`,
    /// then pass that ref through here so the cluster pulls from the local
    /// registry mirror instead.
    image: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct BootstrapInClusterResult {
    /// Hostname the in-cluster api-server is reachable at. Always
    /// goes through the cluster's Ingress so the URL is identical
    /// across local + remote deploys of the same image.
    api_server_url: String,
    /// API key minted via the bootstrap token. Caller persists this
    /// alongside the cluster registration so the SDK can sign
    /// subsequent requests.
    api_key: ApiKey,
}

/// Build the JSON `APPLIANCE_BASE_CONFIG` env value for the in-cluster
/// api-server. Uses the new `appliance-base-kubernetes` variant — the
/// in-cluster api-server authenticates via its mounted ServiceAccount
/// (loadFromCluster()), so we don't ship server/token here.
fn build_in_cluster_base_config(cfg: &ResolvedRuntimeConfig) -> String {
    // namespace must track cfg.namespace (which honors user
    // input.namespace override). Hardcoding to DEFAULT_LOCAL_NAMESPACE
    // would silently diverge from the namespace the api-server's
    // workloads endpoint queries against. hostnameSuffix +
    // ingressClassName are currently not user-overridable so the
    // defaults match LocalContainerDeploymentService's defaults; lift
    // them onto ResolvedRuntimeConfig if/when an override surface
    // appears. The registry is configured by the engine's own bring-up
    // (the microVM's in-VM registry), not from here.
    let kubernetes = serde_json::json!({
        "dataDir": "/data",
        "namespace": cfg.namespace,
        "hostnameSuffix": "appliance.localhost",
        "ingressClassName": "traefik",
        // The ingress publishes :80 on this host port — deploy-result
        // URLs must carry it to be clickable from the host
        // (KubernetesDeploymentService composes
        // `http://<stack>.<suffix>[:<hostPort>]` from it).
        "hostPort": cfg.host_port,
    });
    serde_json::json!({
        "type": "appliance-base-kubernetes",
        "name": "local-runtime",
        "kubernetes": kubernetes,
    })
    .to_string()
}

/// Minimal-escape transform for values interpolated into YAML
/// double-quoted scalars. Covers the three characters that can
/// break a double-quoted scalar: `\` (escape lead-in), `\n` (closes
/// the scalar mid-string), `"` (terminates the scalar). Quoting at
/// the call sites is unconditional, so we don't need to handle the
/// plain-scalar reserved characters here.
fn yaml_double_quoted(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('\n', "\\n")
        .replace('"', "\\\"")
}

/// Compose the multi-document YAML manifest deployed via kubectl apply.
/// Resource breakdown:
///   * Namespace `appliance-system` — keeps system components separate
///     from user appliances (which land in `appliance`).
///   * ServiceAccount + ClusterRole + ClusterRoleBinding — grants the
///     in-cluster api-server CRUD on the resources it manages
///     (deployments, services, ingresses, pods, namespaces, secrets).
///   * Secret — carries APPLIANCE_BASE_CONFIG + BOOTSTRAP_TOKEN so the
///     deployment env doesn't expose them in `kubectl describe`.
///   * PersistentVolume + PersistentVolumeClaim — hostPath-backed PV
///     mounted into the api-server pod as /data, mirroring the
///     filesystem object store path the cloud path stores in S3.
///   * Deployment + Service + Ingress — the api-server itself, fronted
///     by the cluster's Traefik at `api.appliance.localhost`.
fn render_in_cluster_api_server_manifest(
    cfg: &ResolvedRuntimeConfig,
    image: &str,
    bootstrap_token: &str,
) -> String {
    let base_config = build_in_cluster_base_config(cfg);
    let escaped_base_config = yaml_double_quoted(&base_config);
    // Windows resolves data_dir through Tauri's app_data_dir() into
    // a backslash-laden path (`C:\Users\..`). YAML 1.2 only accepts
    // a fixed set of escapes inside double-quoted scalars (`\n`, `\t`,
    // `\\`, `\"`, `\uNNNN`, `\UNNNNNNNN`, …); a bare `\U` followed
    // by anything other than 8 hex digits parses as an invalid
    // escape and kubectl rejects the whole apply. Same escape pass
    // as base_config keeps both safe for Windows + arbitrary
    // user-supplied overrides.
    let host_data_dir = yaml_double_quoted(&cfg.data_dir);
    format!(
        r#"apiVersion: v1
kind: Namespace
metadata:
  name: {ns}
  labels:
    app.kubernetes.io/managed-by: appliance.sh
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: {name}
  namespace: {ns}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: appliance-api-server
rules:
- apiGroups: [""]
  resources: ["namespaces", "services", "pods", "secrets", "configmaps", "persistentvolumeclaims", "events"]
  verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
- apiGroups: ["apps"]
  resources: ["deployments", "replicasets"]
  verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
- apiGroups: ["networking.k8s.io"]
  resources: ["ingresses"]
  verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
- apiGroups: [""]
  resources: ["pods/log"]
  verbs: ["get", "list"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: appliance-api-server
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: appliance-api-server
subjects:
- kind: ServiceAccount
  name: {name}
  namespace: {ns}
---
apiVersion: v1
kind: Secret
metadata:
  name: {name}-config
  namespace: {ns}
type: Opaque
stringData:
  APPLIANCE_BASE_CONFIG: "{base_config}"
  BOOTSTRAP_TOKEN: "{token}"
---
apiVersion: v1
kind: PersistentVolume
metadata:
  name: appliance-data
  labels:
    app.kubernetes.io/managed-by: appliance.sh
spec:
  capacity:
    storage: 10Gi
  accessModes: [ReadWriteOnce]
  hostPath:
    path: "{data_dir}"
  persistentVolumeReclaimPolicy: Retain
  storageClassName: ""
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: appliance-data
  namespace: {ns}
spec:
  accessModes: [ReadWriteOnce]
  resources:
    requests:
      storage: 10Gi
  volumeName: appliance-data
  storageClassName: ""
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {name}
  namespace: {ns}
  labels:
    app.kubernetes.io/name: {name}
    app.kubernetes.io/managed-by: appliance.sh
spec:
  replicas: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: {name}
  template:
    metadata:
      labels:
        app.kubernetes.io/name: {name}
        app.kubernetes.io/managed-by: appliance.sh
    spec:
      serviceAccountName: {name}
      containers:
      - name: api-server
        image: "{image}"
        imagePullPolicy: IfNotPresent
        ports:
        - containerPort: {port}
          name: http
        envFrom:
        - secretRef:
            name: {name}-config
        env:
        - name: APPLIANCE_MODE
          value: "server"
        - name: PORT
          value: "{port}"
        - name: HOST
          value: "0.0.0.0"
        readinessProbe:
          httpGet:
            path: /bootstrap/status
            port: {port}
          initialDelaySeconds: 2
          periodSeconds: 2
        volumeMounts:
        - name: data
          mountPath: /data
      volumes:
      - name: data
        persistentVolumeClaim:
          claimName: appliance-data
---
apiVersion: v1
kind: Service
metadata:
  name: {name}
  namespace: {ns}
  labels:
    app.kubernetes.io/managed-by: appliance.sh
spec:
  selector:
    app.kubernetes.io/name: {name}
  ports:
  - port: 80
    targetPort: {port}
    protocol: TCP
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: {name}
  namespace: {ns}
  labels:
    app.kubernetes.io/managed-by: appliance.sh
spec:
  ingressClassName: traefik
  rules:
  - host: {hostname}
    http:
      paths:
      - path: /
        pathType: Prefix
        backend:
          service:
            name: {name}
            port:
              number: 80
"#,
        ns = IN_CLUSTER_API_SERVER_NAMESPACE,
        name = IN_CLUSTER_API_SERVER_NAME,
        hostname = IN_CLUSTER_API_SERVER_HOSTNAME,
        port = IN_CLUSTER_API_SERVER_PORT,
        image = image,
        data_dir = host_data_dir,
        base_config = escaped_base_config,
        token = bootstrap_token,
    )
}

/// Read the existing BOOTSTRAP_TOKEN out of the api-server Secret in
/// the appliance-system namespace. Returns None when the Secret
/// doesn't exist yet (first bootstrap), when kubectl fails (cluster
/// down), or when the field is absent. Used so re-bootstrap reuses
/// the token the already-running pod's env was seeded with — see
/// bug_004 reasoning in bootstrap_in_cluster_api_server.
async fn read_existing_bootstrap_token() -> Option<String> {
    let (ok, stdout, _stderr) = run_status_command(&[
        "kubectl",
        "-n",
        IN_CLUSTER_API_SERVER_NAMESPACE,
        "get",
        "secret",
        &format!("{}-config", IN_CLUSTER_API_SERVER_NAME),
        "-o",
        "jsonpath={.data.BOOTSTRAP_TOKEN}",
    ])
    .await
    .ok()?;
    if !ok {
        return None;
    }
    let encoded = stdout.trim();
    if encoded.is_empty() {
        return None;
    }
    // Secret values are base64-encoded on read. Decode and validate
    // it's a non-empty UTF-8 string before reusing.
    use base64::Engine;
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()?;
    let token = String::from_utf8(decoded).ok()?;
    if token.is_empty() {
        None
    } else {
        Some(token)
    }
}

/// Pipe a manifest string into `kubectl apply -f -` so we don't have
/// to materialize a temp file on disk. Surfaces stderr verbatim — the
/// kubectl error messages are usually self-explanatory and the caller
/// just bubbles them up to the UI.
async fn kubectl_apply_manifest(manifest: &str) -> Result<(), String> {
    let mut child = quiet_command("kubectl")
        .args(["apply", "-f", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("spawn kubectl: {e}"))?;
    {
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "kubectl stdin unavailable".to_string())?;
        stdin
            .write_all(manifest.as_bytes())
            .await
            .map_err(|e| format!("write kubectl stdin: {e}"))?;
    }
    let output = child
        .wait_with_output()
        .await
        .map_err(|e| format!("kubectl wait: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("kubectl apply failed: {}", stderr));
    }
    Ok(())
}

/// Poll an arbitrary URL until /bootstrap/status returns 2xx, or the
/// timeout elapses. Used to detect when the in-cluster api-server is
/// past its readiness probe and reachable via the cluster's Ingress.
async fn wait_for_api_server_url(url: &str, max_wait: Duration) -> Result<(), String> {
    let deadline = tokio::time::Instant::now() + max_wait;
    let target = format!("{}/bootstrap/status", url.trim_end_matches('/'));
    let names = local_names::curl_args(&target);
    let mut curl = vec!["curl", "-fsS", "-o", "/dev/null", target.as_str()];
    curl.extend(names.iter().map(String::as_str));
    loop {
        let (ok, _stdout, _stderr) = run_status_command(&curl).await?;
        if ok {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(format!(
                "in-cluster api-server did not become reachable at {url} within {}s",
                max_wait.as_secs()
            ));
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// Mint an api key against an api-server's bootstrap route. Mirrors
/// the host-side `mint_api_key` but takes the full URL instead of a
/// loopback port — same `/bootstrap/create-key` route, same payload.
/// `key_name` is the human label stored with the key.
async fn mint_api_key_url(
    api_server_url: &str,
    token: &str,
    key_name: &str,
) -> Result<ApiKey, String> {
    mint_api_key_with("curl", api_server_url, token, key_name).await
}

async fn mint_api_key_with(
    curl: &str,
    api_server_url: &str,
    token: &str,
    key_name: &str,
) -> Result<ApiKey, String> {
    let url = format!(
        "{}/bootstrap/create-key",
        api_server_url.trim_end_matches('/')
    );
    let body = serde_json::json!({ "name": key_name }).to_string();
    // Other programs can see the arguments of a process, so curl reads the
    // header with the token from its input.
    // `-q` comes first: a .curlrc could make curl print the header.
    let mut child = quiet_command(curl)
        .args(["-q", "-fsS", "-X", "POST", &url, "-H", "@-"])
        .args(["-H", "content-type: application/json", "-d", &body])
        .args(local_names::curl_args(&url))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| map_spawn_error(curl, e))?;
    if let Some(mut stdin) = child.stdin.take() {
        // When curl has already ended, its own error says more than this one.
        let _ = stdin
            .write_all(format!("X-Bootstrap-Token: {token}\n").as_bytes())
            .await;
    }
    let output = child
        .wait_with_output()
        .await
        .map_err(|e| map_spawn_error(curl, e))?;
    if !output.status.success() {
        // Without what curl printed: that can have the token in it.
        return Err(match output.status.code() {
            Some(22) => "mint api key failed: the server refused the request".to_string(),
            Some(code) => format!("mint api key failed: curl ended with exit code {code}"),
            None => "mint api key failed: curl was stopped".to_string(),
        });
    }
    // No reason: a part of the key can be in it.
    serde_json::from_slice::<ApiKey>(&output.stdout)
        .map_err(|_| "the server's answer has no key with an id and a secret".to_string())
}

/// Apply the in-cluster api-server manifests to the running
/// cluster, wait for the deployment to become reachable, and mint
/// the first API key. The api-server image must already be present
/// in the cluster-attached registry (pushed by `appliance vm up`'s
/// provisioning, or pre-pulled from a remote registry). Idempotent:
/// applying twice reconciles the manifest in place and mints a
/// fresh key.
#[tauri::command]
async fn bootstrap_in_cluster_api_server(
    app: AppHandle,
    input: BootstrapInClusterInput,
) -> Result<BootstrapInClusterResult, String> {
    let _work = switch::Work::ClusterChange.begin();
    let image = input.image.ok_or("the api-server image is missing")?;
    let runtime_input = input.runtime.unwrap_or_default();
    let cfg = resolve_runtime_config(&app, &runtime_input)?;
    // Reuse the existing Secret's BOOTSTRAP_TOKEN when one is
    // present — the running api-server pod's env was populated via
    // envFrom at container start, which is a one-shot snapshot;
    // updating the Secret does NOT re-inject env vars or restart
    // the pod, so minting a fresh token here would mean the pod's
    // env (old token) and the curl we POST below (new token) never
    // match — 401 forever, until manual pod restart. Reading the
    // existing token sidesteps this and keeps re-bootstrap clean
    // when the pod is already up.
    let bootstrap_token = read_existing_bootstrap_token()
        .await
        .unwrap_or_else(random_bootstrap_token);
    let manifest = render_in_cluster_api_server_manifest(&cfg, &image, &bootstrap_token);
    kubectl_apply_manifest(&manifest).await?;

    // The Ingress goes through the cluster's serverlb host port. URL
    // shape mirrors what user appliances get (`<name>.appliance.localhost`)
    // so the desktop's cluster registry can treat the in-cluster
    // api-server as just-another-reachable-URL.
    let api_server_url = if cfg.host_port == 80 {
        format!("http://{}", IN_CLUSTER_API_SERVER_HOSTNAME)
    } else {
        format!(
            "http://{}:{}",
            IN_CLUSTER_API_SERVER_HOSTNAME, cfg.host_port
        )
    };
    wait_for_api_server_url(&api_server_url, Duration::from_secs(60)).await?;
    check_can_add_cluster(app).map_err(|error| error.to_string())?;
    let api_key = mint_api_key_url(&api_server_url, &bootstrap_token, "Local Runtime").await?;
    // The caller saves it. Until then, only this file has it.
    let kept = new_key::keep_key(&api_server_url, &api_key);
    eprintln!(
        "{}",
        kept.how_to_save(&unused_profile_name("local-runtime"))
    );
    Ok(BootstrapInClusterResult {
        api_server_url,
        api_key,
    })
}

// --- microVM engine ---------------------------------------------------
//
// The microVM runtime (packages/vm — appliance-vm) is driven through
// two channels: lifecycle reads/stops go straight to the appliance-vm
// binary; the full `up` orchestration (in-VM registry wait, api-server
// image push, bootstrap, profile registration) lives in the bundled
// appliance CLI (`appliance vm up`) and is streamed here, so desktop
// and CLI share one implementation of the control-plane logic.
//
// The engine binary itself is desktop-managed: packaged builds carry
// it as a bundle resource (scripts/copy-vm.mjs), dev builds reach for
// the repo's cargo output, and `microvm_install` places it in
// ~/.appliance/bin — the shared managed location the CLI resolves too.

/// Platform file name of the microVM engine binary (cargo emits
/// `appliance-vm.exe` on Windows, `appliance-vm` elsewhere). Every
/// path that stores, stages, or resolves the engine must use this —
/// a bare `appliance-vm` never matches on Windows.
const VM_BIN_NAME: &str = if cfg!(windows) {
    "appliance-vm.exe"
} else {
    "appliance-vm"
};

/// Locate the appliance-vm binary: the helper-managed bin dir first
/// (the CLI's `appliance vm` resolves the same path), then PATH.
fn vm_binary() -> Option<PathBuf> {
    if let Some(home) = home_dir() {
        let managed = home.join(SHARED_PROFILES_DIR).join("bin").join(VM_BIN_NAME);
        if managed.exists() {
            return Some(managed);
        }
    }
    which_path(VM_BIN_NAME)
}

/// Where an installable appliance-vm binary can come from: the
/// bundled resource (packaged builds; placed by scripts/copy-vm.mjs),
/// or — in dev builds — the repo checkout's cargo output.
fn vm_install_source(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(resource) = app.path().resolve(
        format!("vm-bin/{VM_BIN_NAME}"),
        tauri::path::BaseDirectory::Resource,
    ) {
        if resource.is_file() {
            return Some(resource);
        }
    }
    #[cfg(debug_assertions)]
    {
        let vm_target = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../vm/target");
        for profile in ["release", "debug"] {
            let candidate = vm_target.join(profile).join(VM_BIN_NAME);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Repo-built guest api-server staged as a bundle resource by
/// scripts/stage-apiserver.mjs (dev/debug pipelines only; the release
/// pipeline clears the dir). When present, the CLI spawns that stage
/// guest artifacts (`vm up` / `agent start`) export it as
/// APPLIANCE_API_SERVER_BINARY so the bundled CLI stages this build
/// instead of its version-pinned release download — a desktop built
/// from unreleased main can be schema-skewed against the released
/// guest binary.
fn bundled_api_server_binary(app: &AppHandle) -> Option<PathBuf> {
    let (arch, other_arch) = if cfg!(target_arch = "aarch64") {
        ("arm64", "x64")
    } else {
        ("x64", "arm64")
    };
    let name = format!("appliance-api-server-linux-{arch}");
    let other_name = format!("appliance-api-server-linux-{other_arch}");

    let mut staging_dirs: Vec<PathBuf> = Vec::new();
    if let Ok(resource_dir) = app
        .path()
        .resolve("apiserver-bin", tauri::path::BaseDirectory::Resource)
    {
        staging_dirs.push(resource_dir);
    }
    // Dev runs can outrace the resource copy tauri-build does at
    // compile time — fall back to the checkout's staging dir.
    #[cfg(debug_assertions)]
    staging_dirs.push(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("apiserver-bin"));

    for dir in &staging_dirs {
        let staged = dir.join(&name);
        if staged.is_file() {
            return Some(staged);
        }
    }
    // A wrong-arch staging (e.g. a Rosetta x64 Node staged `-x64` into
    // an arm64 app) is genuinely unusable: the guest VM runs the host's
    // arch, so a linux-x64 binary cannot boot in an arm64 VM. Never
    // export it — warn loudly instead so the developer knows staging
    // misfired rather than letting the release download silently
    // resurrect the schema skew this staging exists to prevent.
    for dir in &staging_dirs {
        let other = dir.join(&other_name);
        if other.is_file() {
            eprintln!(
                "[appliance] apiserver-bin arch mismatch: staging produced {} but this {arch} build \
                 needs {} — ignoring it (the CLI falls back to its release download). \
                 Re-run stage-apiserver.mjs with a {arch}-native toolchain.",
                other.display(),
                dir.join(&name).display()
            );
            return None;
        }
    }
    None
}

/// The entitlement Virtualization.framework gates VM creation on —
/// compiled in from packages/vm/vz.entitlements (one source of truth).
#[cfg(target_os = "macos")]
const VZ_ENTITLEMENTS: &str = include_str!("../../../vm/vz.entitlements");

/// Re-sign an installed appliance-vm with the virtualization
/// entitlement (ad-hoc). Copying the binary out of the app bundle
/// leaves it outside the bundle's signature, and an unentitled binary
/// can't create VMs.
#[cfg(target_os = "macos")]
async fn sign_with_vz_entitlement(binary: &std::path::Path) -> Result<(), String> {
    let entitlements_path = std::env::temp_dir().join("appliance-vz.entitlements");
    fs::write(&entitlements_path, VZ_ENTITLEMENTS)
        .map_err(|e| format!("write {}: {e}", entitlements_path.display()))?;
    let entitlements = entitlements_path.to_string_lossy().to_string();
    let binary = binary.to_string_lossy().to_string();
    let (ok, _stdout, stderr) = run_status_command(&[
        "codesign",
        "--force",
        "--sign",
        "-",
        "--entitlements",
        &entitlements,
        &binary,
    ])
    .await?;
    if !ok {
        return Err(format!("codesign {binary} failed: {}", stderr.trim()));
    }
    Ok(())
}

/// Install the appliance-vm engine into ~/.appliance/bin, where both
/// the desktop and the CLI resolve it. Returns the installed path.
#[tauri::command]
async fn microvm_install(app: AppHandle) -> Result<String, String> {
    let _work = switch::Work::Install.begin();
    let source = vm_install_source(&app)
        .ok_or("no installable appliance-vm binary ships with this build")?;
    let home = home_dir().ok_or("cannot resolve the home directory")?;
    let bin_dir = home.join(SHARED_PROFILES_DIR).join("bin");
    fs::create_dir_all(&bin_dir).map_err(|e| format!("create {}: {e}", bin_dir.display()))?;
    let dest = bin_dir.join(VM_BIN_NAME);
    // In the app with both desktops the launcher has put it there, with the
    // signature that it was released with, which one made here would replace.
    if is_installed(&source, &dest) {
        return Ok(dest.to_string_lossy().to_string());
    }
    // Unlink first: overwriting in place would truncate the inode a
    // still-running VM host process executes from.
    let _ = fs::remove_file(&dest);
    fs::copy(&source, &dest).map_err(|e| format!("copy to {}: {e}", dest.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dest, fs::Permissions::from_mode(0o755))
            .map_err(|e| format!("chmod {}: {e}", dest.display()))?;
    }
    #[cfg(target_os = "macos")]
    sign_with_vz_entitlement(&dest).await?;
    Ok(dest.to_string_lossy().to_string())
}

/// Whether the engine is there already: with the same bytes, and as a program.
fn is_installed(source: &std::path::Path, dest: &std::path::Path) -> bool {
    let its = |path| fs::metadata(path).ok().filter(|its| its.is_file());
    let (Some(ours), Some(there)) = (its(source), its(dest)) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if there.permissions().mode() & 0o100 == 0 {
            return false;
        }
    }
    // The size first, before reading both in full.
    ours.len() == there.len()
        && matches!((fs::read(source), fs::read(dest)), (Ok(ours), Ok(there)) if ours == there)
}

/// Ensure the managed engine binary in ~/.appliance/bin matches the one
/// this build bundles, (re)installing when it's **missing or stale**.
/// The engine reports a fixed `--version`, so a version string can't
/// tell builds apart; we compare bytes against the bundled source
/// instead. The launcher of the app with both desktops, and `microvm_install`
/// for a build that is signed ad hoc, leave a byte-identical one. Of a released
/// app by itself it is signed again each time. A no-op when the build ships no
/// installable source (we then use whatever is already on PATH/managed).
///
/// This is what keeps `appliance vm dev up` (spawned via the bundled CLI,
/// which resolves the managed binary) from running a stale engine that
/// predates flags like `--dev`.
async fn ensure_vm_installed(
    app: &AppHandle,
    on_event: &Channel<serde_json::Value>,
) -> Result<(), String> {
    let Some(source) = vm_install_source(app) else {
        return Ok(());
    };
    let dest = home_dir().map(|h| h.join(SHARED_PROFILES_DIR).join("bin").join(VM_BIN_NAME));
    if dest.is_some_and(|dest| is_installed(&source, &dest)) {
        return Ok(());
    }
    let _ = on_event.send(serde_json::json!({
        "type": "log",
        "level": "info",
        "message": "installing the microVM engine (appliance-vm) into ~/.appliance/bin",
    }));
    microvm_install(app.clone()).await?;
    Ok(())
}

/// Adopt the CLI-managed microVM profile (~/.appliance/profiles.json,
/// written by `appliance vm up`) as a desktop cluster, so the deploy
/// wizard and cluster switcher target the engine like any other
/// cluster. The CLI stays the source of truth for these credentials:
/// the keychain copy is refreshed from the shared entry (catching CLI
/// re-keys), and mirror_to_shared_profiles never writes over
/// CLI-managed entries. A login to another server with this name is neither
/// adopted nor replaced. Idempotent — no-ops once everything matches.
fn sync_microvm_cluster(app: &AppHandle, name: &str) -> Result<(), HostError> {
    let _guard = config_lock();
    let cluster_id = microvm_cluster_id(name);
    let cluster_label = microvm_cluster_label(name);
    let shared = read_shared_profiles_to_change()?;
    let Some(entry) = shared.profiles.get(&cluster_id) else {
        return Ok(());
    };
    if entry.api_url.is_empty() || entry.key_id.is_empty() {
        return Ok(());
    }

    let mut persisted = read_persisted_config(app)?;
    migrate_legacy(app, &mut persisted)?;
    check_vm_login(&persisted, &shared, name, &cluster_id, &vm_ports())?;

    // Freshness is judged by comparing the shared entry against the
    // cluster record (synced_key_id), never by reading the keychain:
    // this runs on every status poll, and a keychain read can block on
    // a macOS access prompt. The keychain is written only when the
    // CLI actually re-keyed.
    let (store, account) = (
        desktop_credential_store(),
        cluster_keychain_account(&cluster_id),
    );
    let api_key = if cfg!(target_os = "windows") && entry.secret.is_empty() {
        let Some(key) = stored_key(&store, &account)? else {
            return Ok(());
        };
        key
    } else {
        if entry.secret.is_empty() {
            return Ok(());
        }
        ApiKey {
            id: entry.key_id.clone(),
            secret: entry.secret.clone(),
        }
    };
    let changed = match persisted.clusters.iter_mut().find(|c| c.id == cluster_id) {
        Some(cluster) => {
            let mut changed = false;
            if cluster.api_server_url != entry.api_url {
                cluster.api_server_url = entry.api_url.clone();
                changed = true;
            }
            // A bare ingest from profiles.json labels the cluster with
            // its slug; upgrade it to the human name. Entries persisted
            // before the "Dev Machine" rename migrate the same way.
            if cluster.name == cluster_id || cluster.name.starts_with(LEGACY_MICROVM_CLUSTER_NAME) {
                cluster.name = cluster_label.clone();
                changed = true;
            }
            if cluster.synced_key_id.as_deref() != Some(entry.key_id.as_str()) {
                put_key(&store, &account, &api_key, true)?;
                cluster.synced_key_id = Some(entry.key_id.clone());
                changed = true;
            }
            changed
        }
        None => {
            let is_known = vm_profile_uses_os_store(entry.managed.as_deref());
            put_key(&store, &account, &api_key, is_known)?;
            persisted.clusters.push(Cluster {
                id: cluster_id.clone(),
                name: cluster_label,
                api_server_url: entry.api_url.clone(),
                created_at: entry
                    .created_at
                    .clone()
                    .unwrap_or_else(|| chrono::Utc::now().to_rfc3339()),
                state_backend_url: None,
                last_bootstrap_input: None,
                install_generation: entry.install_generation.clone(),
                cloud_formation_stack_name: entry.cloud_formation_stack_name.clone(),
                aws_account_id: entry.aws_account_id.clone(),
                aws_region: entry.aws_region.clone(),
                synced_key_id: Some(entry.key_id.clone()),
            });
            // First-cluster convenience: select it when nothing else
            // is, never override a user's choice.
            if persisted.selected_cluster_id.is_none() {
                persisted.selected_cluster_id = Some(cluster_id.clone());
            }
            true
        }
    };
    if changed {
        write_persisted_config(app, &persisted)?;
    }
    Ok(())
}

/// A login of a VM, as it is before the VM is deleted.
struct VmLogin {
    id: String,
    record: Option<Cluster>,
    profile: Option<SharedProfileEntry>,
    key: Option<ApiKey>,
}

/// The logins that can be removed with their VM, by id, and the name of the VM:
/// all that is saved with that id is the VM's own.
fn vm_logins(
    config: &PersistedConfig,
    shared: &SharedProfilesFile,
    ports: &[(String, u16)],
) -> BTreeMap<String, String> {
    let ids = config
        .clusters
        .iter()
        .map(|c| &c.id)
        .chain(shared.profiles.keys());
    ids.filter_map(|id| Some((id, cluster_gc::vm_name(id)?)))
        .filter(|(id, vm)| is_vms_login(config, shared, vm, id, ports))
        .map(|(id, vm)| (id.clone(), vm.to_string()))
        .collect()
}

/// Whether what the desktop's cluster record and the shared profile have with
/// this id is the VM's own login: they have one stored key together.
fn is_vms_login(
    config: &PersistedConfig,
    shared: &SharedProfilesFile,
    vm: &str,
    id: &str,
    ports: &[(String, u16)],
) -> bool {
    let record = config
        .clusters
        .iter()
        .find(|c| c.id == id)
        .map(|c| &c.api_server_url);
    let profile = shared.profiles.get(id).map(|p| &p.api_url);
    let mut urls = record.into_iter().chain(profile);
    urls.all(|url| is_own_login(url, vm, ports))
}

/// What to remove when this VM is deleted. None when there is nothing with this
/// id, when it is a login to another server, or when its key can't be read.
fn vm_login_to_remove(
    store: &impl CredentialStore,
    config: &PersistedConfig,
    shared: &SharedProfilesFile,
    vm: &str,
    id: &str,
    ports: &[(String, u16)],
) -> Option<VmLogin> {
    let record = config.clusters.iter().find(|c| c.id == id).cloned();
    let profile = shared.profiles.get(id).cloned();
    if (record.is_none() && profile.is_none()) || !is_vms_login(config, shared, vm, id, ports) {
        return None;
    }
    let uses_store = record.is_some()
        || profile
            .as_ref()
            .is_some_and(|p| vm_profile_uses_os_store(p.managed.as_deref()));
    let key = if uses_store {
        stored_key(store, &cluster_keychain_account(id))
    } else {
        Ok(None)
    };
    match key {
        Ok(key) => Some(VmLogin {
            id: id.to_string(),
            record,
            profile,
            key,
        }),
        Err(error) => {
            eprintln!("warn: the login '{id}' is kept: {error}");
            None
        }
    }
}

/// Remove the logins of a deleted VM: the key first, so that no key is left
/// without a login. One that was changed since stays. Returns the ids.
fn remove_vm_logins(
    store: &impl CredentialStore,
    config: &mut PersistedConfig,
    shared: &mut SharedProfilesFile,
    logins: Vec<VmLogin>,
) -> Vec<String> {
    let mut removed = Vec::new();
    for VmLogin {
        id,
        record,
        profile,
        key,
    } in logins
    {
        let now = config.clusters.iter().find(|c| c.id == id);
        let same_record = now.is_none_or(|now| {
            record.is_some_and(|old| {
                (&now.api_server_url, &now.synced_key_id)
                    == (&old.api_server_url, &old.synced_key_id)
            })
        });
        // The engine removes the profile too.
        let same_profile = shared
            .profiles
            .get(&id)
            .is_none_or(|now| Some(now) == profile.as_ref());
        if !same_record || !same_profile {
            eprintln!("warn: the login '{id}' has just been changed, so it was not removed");
            continue;
        }
        if let Some(key) = key {
            let account = cluster_keychain_account(&id);
            let gone = match stored_key(store, &account) {
                Ok(Some(now)) if now != key => Err(HostError::KeyOfNoLogin(account)),
                _ => remove_key(store, &account),
            };
            if let Err(error) = gone {
                eprintln!("warn: the login '{id}' was not removed: {error}");
                continue;
            }
        }
        config.clusters.retain(|c| c.id != id);
        if config.selected_cluster_id.as_ref() == Some(&id) {
            config.selected_cluster_id = None;
        }
        shared.profiles.remove(&id);
        if shared.active_profile.as_ref() == Some(&id) {
            shared.active_profile = None;
        }
        removed.push(id);
    }
    removed
}

/// The logins of a VM that is about to be deleted, while it has its port.
fn vm_logins_to_remove(app: &AppHandle, name: &str) -> Result<Vec<VmLogin>, HostError> {
    let _guard = config_lock();
    let (config, shared) = (read_config_file(app)?, read_shared_profiles_to_change()?);
    let (store, ports) = (desktop_credential_store(), vm_ports());
    let ids = vm_profile_ids(name).into_iter();
    Ok(ids
        .filter_map(|id| vm_login_to_remove(&store, &config, &shared, name, &id, &ports))
        .collect())
}

/// The status is polled, so say the same about a VM only once.
fn warn_once_about_sync(name: &str, result: Result<(), HostError>) {
    static LAST: std::sync::Mutex<BTreeMap<String, String>> =
        std::sync::Mutex::new(BTreeMap::new());
    let problem = result.err().map(|e| e.to_string()).unwrap_or_default();
    let mut last = LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let is_new = last.insert(name.to_string(), problem.clone()).as_ref() != Some(&problem);
    if is_new && !problem.is_empty() {
        eprintln!("warn: microvm cluster sync failed: {problem}");
    }
}

/// Drop the microVM cluster registration (config + keychain + shared
/// profile) — its credentials live in the VM's data disk, so deleting
/// the VM invalidates them. `logins` are from before that. Best-effort.
fn unregister_microvm_cluster(app: &AppHandle, logins: Vec<VmLogin>) -> Result<(), HostError> {
    let _guard = config_lock();
    let mut persisted = read_config_file(app)?;
    let mut shared = read_shared_profiles_to_change()?;
    let store = desktop_credential_store();
    let changed = unregister_vm_logins(&store, &mut persisted, &mut shared, logins);
    if changed.profiles {
        write_shared_profiles(&shared)?;
    }
    if changed.config {
        write_persisted_config(app, &persisted)?;
    }
    Ok(())
}

struct Changed {
    profiles: bool,
    config: bool,
}

/// A config without this VM is not to be written: its selection goes to the
/// shared profiles too, and it is empty after a damaged file was set aside.
fn unregister_vm_logins(
    store: &impl CredentialStore,
    config: &mut PersistedConfig,
    shared: &mut SharedProfilesFile,
    logins: Vec<VmLogin>,
) -> Changed {
    let (clusters, selected) = (config.clusters.len(), config.selected_cluster_id.clone());
    let removed = remove_vm_logins(store, config, shared, logins);
    let is_selected = selected == config.selected_cluster_id;
    if !is_selected {
        config.selected_cluster_id = config.clusters.first().map(|c| c.id.clone());
    }
    Changed {
        profiles: !removed.is_empty(),
        config: !is_selected || clusters != config.clusters.len(),
    }
}

fn which_path(cmd: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(cmd);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct MicroVmStatus {
    /// appliance-vm binary present on this machine.
    available: bool,
    /// Not installed, but this build carries a binary it can install
    /// (surface an Install action instead of a dead-end message).
    installable: bool,
    exists: bool,
    running: bool,
    /// The VM spec includes the lazily provisioned deployment layer
    /// (k3s, registry, BuildKit, and api-server). This is independent of
    /// readiness: a stopped cluster VM remains provisioned.
    cluster_provisioned: bool,
    /// kubeconfig fetched and the host process alive — the cluster
    /// answers. Gated on `running` so a stopped VM (whose kubeconfig
    /// file lingers on disk) doesn't read as ready.
    kubeconfig_ready: bool,
    /// MV1 launcher marker is reachable in this running guest.
    control_plane_update_capable: bool,
    /// The bundled CLI has active signed-release trust.
    self_update_enabled: bool,
    /// Current bring-up stage while starting: media | booting | network |
    /// cluster (+ cluster-node/cluster-images/cluster-api/ingress
    /// sub-phases) | ready | failed. `None` when not running. Lets the UI
    /// show "starting (k3s)" / "failed" instead of a blunt "running".
    #[serde(skip_serializing_if = "Option::is_none")]
    phase: Option<String>,
    /// Free-text context for `phase` (what the engine is waiting on) —
    /// rendered as the live detail under the in-flight bring-up rung.
    #[serde(skip_serializing_if = "Option::is_none")]
    phase_detail: Option<String>,
    /// Whether this VM is provisioned as a development environment
    /// (`appliance vm dev up`). Drives the dev-shell affordance.
    dev: bool,
    /// Host folder shared into `/persist/workspace` (`devMount` in the
    /// VM's `vm.json`), when one is mounted. The agent launcher gates on
    /// this: launching writes to + scopes the run to this folder, and
    /// without it the CLI would restart the VM to remount.
    #[serde(skip_serializing_if = "Option::is_none")]
    dev_mount: Option<String>,
    api_server_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    /// What deleting the VM takes along besides the system that it uses, in
    /// words for the question before that.
    #[serde(skip_serializing_if = "Option::is_none")]
    also_deleted: Option<String>,
}

const MICROVM_NAME: &str = "appliance";
const MICROVM_HOST_PORT: u16 = 8081;

/// Resolve a VM name from an optional command argument. Defaults to the
/// canonical "appliance" VM so existing single-VM callers keep working.
fn vm_name(name: Option<String>) -> String {
    name.map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| MICROVM_NAME.to_string())
}

fn capability_cache() -> &'static Mutex<BTreeMap<String, (u64, bool)>> {
    static CACHE: OnceLock<Mutex<BTreeMap<String, (u64, bool)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(BTreeMap::new()))
}

async fn cached_control_plane_capability(bin: &str, name: &str, pid: u64) -> bool {
    if let Some((cached_pid, capable)) = capability_cache().lock().unwrap().get(name).copied() {
        if cached_pid == pid {
            return capable;
        }
    }
    let capable = run_command_with_timeout(
        &[bin, "control-plane-capability", name],
        Duration::from_secs(12),
    )
    .await
    .map(|(ok, _, _)| ok)
    .unwrap_or(false);
    capability_cache()
        .lock()
        .unwrap()
        .insert(name.to_string(), (pid, capable));
    capable
}

async fn bundled_self_update_enabled(app: &AppHandle) -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    if let Some(enabled) = ENABLED.get() {
        return *enabled;
    }
    let args = vec!["vm".to_string(), "self-update-enabled".to_string()];
    let output = tokio::time::timeout(Duration::from_secs(12), run_appliance_capture(app, &args))
        .await
        .ok()
        .and_then(Result::ok);
    let Some(output) = output else { return false };
    let enabled = output.lines().any(|line| line.trim() == "true");
    let _ = ENABLED.set(enabled);
    enabled
}

/// The desktop cluster id (and CLI profile name) a VM owns. Mirrors
/// profileForVm in packages/cli/src/appliance-vm.ts: the default VM
/// keeps the plain "microvm" id; each other VM gets "microvm-<name>".
fn microvm_cluster_id(name: &str) -> String {
    if name == MICROVM_NAME {
        MICROVM_CLUSTER_ID.to_string()
    } else {
        format!("{MICROVM_CLUSTER_ID}-{name}")
    }
}

/// Human-facing cluster label for a VM.
fn microvm_cluster_label(name: &str) -> String {
    if name == MICROVM_NAME {
        MICROVM_CLUSTER_NAME.to_string()
    } else {
        format!("{MICROVM_CLUSTER_NAME} ({name})")
    }
}

/// New engines report the persisted `VmSpec.cluster` bit directly. For
/// older engines, require both artifacts written by cluster bring-up: the
/// CLI profile and the fetched kubeconfig. A stale profile alone must not
/// turn a core-only VM into a deploy target.
fn microvm_cluster_provisioned(status: &serde_json::Value, name: &str) -> bool {
    if let Some(cluster) = status.get("cluster").and_then(|v| v.as_bool()) {
        return cluster;
    }
    let has_profile = read_shared_profiles()
        .is_some_and(|profiles| profiles.profiles.contains_key(&microvm_cluster_id(name)));
    let has_kubeconfig = home_dir()
        .map(|home| {
            home.join(SHARED_PROFILES_DIR)
                .join("vm")
                .join(name)
                .join("kubeconfig.yaml")
                .is_file()
        })
        .unwrap_or(false);
    has_profile && has_kubeconfig
}

/// One VM as reported by `appliance-vm list` — its allocated ports and
/// running state, plus the desktop cluster id it registers under.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct MicroVmSummary {
    name: String,
    running: bool,
    /// Whether this VM's persisted spec includes the deployment layer.
    cluster_provisioned: bool,
    /// Cluster answers (kubeconfig fetched) while running — lets the
    /// switcher show "starting" vs "ready" per VM. `false` for older
    /// engine binaries that don't report it.
    cluster_ready: bool,
    /// Current bring-up stage while starting. `None` when not running or
    /// when the engine predates phase reporting.
    #[serde(skip_serializing_if = "Option::is_none")]
    phase: Option<String>,
    host_port: u16,
    api_port: u16,
    registry_port: u16,
    egress_port: u16,
    cluster_id: String,
}

#[tauri::command]
async fn microvm_list() -> Result<Vec<MicroVmSummary>, String> {
    let Some(bin) = vm_binary() else {
        return Ok(Vec::new());
    };
    let bin = bin.to_string_lossy().to_string();
    let (ok, stdout, stderr) = run_status_command(&[&bin, "list"]).await?;
    if !ok {
        return Err(format!("appliance-vm list failed: {}", stderr.trim()));
    }
    let parsed: Vec<serde_json::Value> = serde_json::from_str(stdout.trim()).unwrap_or_default();
    Ok(parsed
        .into_iter()
        .map(|v| {
            let name = v
                .get("name")
                .and_then(|n| n.as_str())
                .unwrap_or("")
                .to_string();
            let cluster_id = microvm_cluster_id(&name);
            MicroVmSummary {
                running: v.get("running").and_then(|r| r.as_bool()).unwrap_or(false),
                cluster_provisioned: microvm_cluster_provisioned(&v, &name),
                cluster_ready: v
                    .get("clusterReady")
                    .and_then(|r| r.as_bool())
                    .unwrap_or(false),
                phase: v
                    .get("phase")
                    .and_then(|p| p.as_str())
                    .map(|s| s.to_string()),
                host_port: v.get("hostPort").and_then(|p| p.as_u64()).unwrap_or(0) as u16,
                api_port: v.get("apiPort").and_then(|p| p.as_u64()).unwrap_or(0) as u16,
                registry_port: v.get("registryPort").and_then(|p| p.as_u64()).unwrap_or(0) as u16,
                egress_port: v.get("egressPort").and_then(|p| p.as_u64()).unwrap_or(0) as u16,
                cluster_id,
                name,
            }
        })
        .collect())
}

#[tauri::command]
async fn microvm_status(app: AppHandle, name: Option<String>) -> MicroVmStatus {
    let name = vm_name(name);
    let self_update_enabled = bundled_self_update_enabled(&app).await;
    // Fallback URL before we know the VM's allocated port (binary
    // missing, or status failed). The default VM keeps 8081; a named VM
    // we can't probe yet gets its host:port filled in from status below.
    let api_server_url = format!(
        "http://{}:{}",
        IN_CLUSTER_API_SERVER_HOSTNAME, MICROVM_HOST_PORT
    );
    let Some(bin) = vm_binary() else {
        let installable = vm_install_source(&app).is_some();
        return MicroVmStatus {
            available: false,
            installable,
            exists: false,
            running: false,
            cluster_provisioned: false,
            kubeconfig_ready: false,
            control_plane_update_capable: false,
            self_update_enabled,
            phase: None,
            phase_detail: None,
            dev: false,
            dev_mount: None,
            api_server_url,
            message: Some(if installable {
                "The microVM engine isn't installed yet.".into()
            } else {
                "appliance-vm is not installed (expected in ~/.appliance/bin or on PATH) \
                 and this build has no bundled copy. In a repo checkout: \
                 `cargo build --release && ./scripts/sign-dev.sh --release` in packages/vm."
                    .into()
            }),
            also_deleted: None,
        };
    };
    let bin = bin.to_string_lossy().to_string();
    let (ok, stdout, stderr) = match run_status_command(&[&bin, "status", &name]).await {
        Ok(t) => t,
        Err(e) => {
            return MicroVmStatus {
                available: false,
                installable: false,
                exists: false,
                running: false,
                cluster_provisioned: false,
                kubeconfig_ready: false,
                control_plane_update_capable: false,
                self_update_enabled,
                phase: None,
                phase_detail: None,
                dev: false,
                dev_mount: None,
                api_server_url,
                message: Some(e),
                also_deleted: None,
            }
        }
    };
    if !ok {
        return MicroVmStatus {
            available: true,
            installable: false,
            exists: false,
            running: false,
            cluster_provisioned: false,
            kubeconfig_ready: false,
            control_plane_update_capable: false,
            self_update_enabled,
            phase: None,
            phase_detail: None,
            dev: false,
            dev_mount: None,
            api_server_url,
            message: Some(stderr.trim().to_string()),
            also_deleted: None,
        };
    }
    let parsed: serde_json::Value = serde_json::from_str(&stdout).unwrap_or_default();
    // Prefer the VM's actual forwarded ingress port (status now reports
    // it) so a named VM resolves to its own api-server URL.
    let api_server_url = match parsed.get("hostPort").and_then(|v| v.as_u64()) {
        Some(port) => format!("http://{}:{}", IN_CLUSTER_API_SERVER_HOSTNAME, port),
        None => api_server_url,
    };
    let running = parsed
        .get("running")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let cluster_provisioned = microvm_cluster_provisioned(&parsed, &name);
    // The engine now reports `clusterReady` (kubeconfig fetched *and* the
    // host process alive) directly — prefer it. Fall back to the on-disk
    // kubeconfig check for older engine binaries that predate the field,
    // gating on `running` so a stopped VM's lingering kubeconfig doesn't
    // read as ready.
    let kubeconfig_ready = match parsed.get("clusterReady").and_then(|v| v.as_bool()) {
        Some(ready) => ready,
        None => {
            running
                && home_dir()
                    .map(|h| {
                        h.join(SHARED_PROFILES_DIR)
                            .join("vm")
                            .join(&name)
                            .join("kubeconfig.yaml")
                            .exists()
                    })
                    .unwrap_or(false)
        }
    };
    let phase = parsed
        .get("phase")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let phase_detail = parsed
        .get("phaseDetail")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let control_plane_update_capable = if running {
        let pid = parsed
            .get("pid")
            .and_then(|value| value.as_u64())
            .unwrap_or(0);
        cached_control_plane_capability(&bin, &name, pid).await
    } else {
        false
    };
    if running && kubeconfig_ready {
        // Keep the desktop's cluster registration in step with the
        // CLI-owned profile while the engine is up — this also catches
        // an `appliance vm up` run outside the desktop, and re-keys.
        warn_once_about_sync(&name, sync_microvm_cluster(&app, &name));
    }
    MicroVmStatus {
        available: true,
        installable: false,
        exists: parsed
            .get("exists")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        running,
        cluster_provisioned,
        kubeconfig_ready,
        control_plane_update_capable,
        self_update_enabled,
        phase,
        phase_detail,
        dev: parsed.get("dev").and_then(|v| v.as_bool()).unwrap_or(false),
        dev_mount: vm_dev_mount(&name),
        api_server_url,
        message: parsed
            .get("message")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        also_deleted: parsed
            .get("alsoDeleted")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
    }
}

// ============================================================
// MicroVM credential self-heal
//
// A microVM's api-server keeps its key store on the VM's data disk, so
// recreating the VM silently invalidates every credential a client
// holds — the desktop would 401 forever with no recovery path (the
// CLI's `vm up` re-mints, but only when it runs). This command is the
// desktop's counterpart: when the frontend sees an auth-shaped error
// from a microVM cluster, it asks the host to verify-and-re-mint using
// the VM's on-disk bootstrap token (~/.appliance/vm/<name>/bootstrap-token
// — its presence proves this host owns the VM). The fresh key is
// written to profiles.json (the CLI-shared store) and propagated to
// the keychain + cluster registry via the existing sync path.
// ============================================================

/// Minimum spacing between mint attempts per VM. One heal per window;
/// if the freshly minted key still fails, the banner fallback shows
/// instead of minting in a loop.
const HEAL_COOLDOWN: Duration = Duration::from_secs(60);
/// If the key WE minted is the one being rejected, the failure isn't
/// credential-shaped (clock skew, digest mismatch, server bug) —
/// refuse to mint again for this long so heal can't mask a real bug
/// behind an ever-growing key store.
const HEAL_REMINT_GUARD: Duration = Duration::from_secs(600);

/// CLI-canonical profile the default VM owns. Mirrors LOCAL_PROFILE /
/// profileForVm in packages/cli/src/utils/microvm-up.ts.
const LOCAL_CLI_PROFILE: &str = "local";

#[derive(Default, Clone)]
struct HealRecord {
    /// A mint is currently running for this VM.
    in_flight: bool,
    /// When the last mint attempt finished (success or failure).
    last_attempt: Option<std::time::Instant>,
    /// Key id of the last successful mint.
    last_minted_key: Option<String>,
    /// When a clock sync was last attempted for a `clock_skew` cause.
    /// A second clock_skew inside HEAL_REMINT_GUARD means the sync
    /// didn't fix it — banner instead of syncing in a loop (the guest
    /// engine's `sync-clock` verifies by read-back, but a persistent
    /// skew source would otherwise flap heal→retry→401 forever).
    last_clock_sync: Option<std::time::Instant>,
}

fn heal_state() -> &'static std::sync::Mutex<BTreeMap<String, HealRecord>> {
    static STATE: std::sync::OnceLock<std::sync::Mutex<BTreeMap<String, HealRecord>>> =
        std::sync::OnceLock::new();
    STATE.get_or_init(|| std::sync::Mutex::new(BTreeMap::new()))
}

#[derive(Debug, PartialEq)]
enum HealDecision {
    /// Mint a fresh key via the bootstrap token.
    Proceed,
    /// The shared profile already carries a different key than the one
    /// that failed (the CLI re-keyed) — sync it instead of minting.
    AlreadyRekeyed,
    /// The server said `clock_skew`: push the host clock into the guest
    /// (`appliance-vm sync-clock`) instead of minting — a fresh key
    /// would be rejected exactly the same way.
    SyncClock,
    /// Do nothing; the caller falls back to the auth-expired banner.
    Skip(&'static str),
}

/// Decide whether a heal request should mint. Pure: all clock/store
/// reads are resolved by the caller and passed in. `cause` is the
/// server's machine-readable 401 classification (AuthFailureCause) when
/// it sent one; cause-less (older) servers keep the local heuristics.
fn decide_heal(
    record: &HealRecord,
    now: std::time::Instant,
    failed_key_id: Option<&str>,
    stored_key_id: Option<&str>,
    cause: Option<&str>,
) -> HealDecision {
    if record.in_flight {
        return HealDecision::Skip("heal already in flight");
    }
    match cause {
        Some("clock_skew") => {
            // One sync per guard window: if a clock push already ran and
            // clock_skew is back, syncing again can't help (the skew is
            // persistent or the sync path is broken) — banner instead of
            // an infinite heal→invalidate→401 flap.
            if record
                .last_clock_sync
                .is_some_and(|at| now.duration_since(at) < HEAL_REMINT_GUARD)
            {
                return HealDecision::Skip("clock already synced recently — skew persists");
            }
            return HealDecision::SyncClock;
        }
        // Not credential-shaped: the request itself is what the server
        // rejects (body digest, signature structure). Minting can't fix
        // it and would only grow the key store — banner instead.
        Some("digest_mismatch") | Some("malformed_signature") => {
            return HealDecision::Skip("server says the failure is not credential-shaped");
        }
        // unknown_key / signature_mismatch are credential-shaped —
        // today's mint path below. Unrecognized future causes fall
        // through to the cause-less heuristics too.
        _ => {}
    }
    // Someone (CLI `vm up`, another window) already replaced the key
    // the caller failed with — adopt it rather than minting yet
    // another. Checked before the cooldown so a stale caller converges
    // on the fresh key immediately.
    if let (Some(failed), Some(stored)) = (failed_key_id, stored_key_id) {
        if failed != stored {
            return HealDecision::AlreadyRekeyed;
        }
    }
    // The blunt remint guard exists to infer exactly what a cause now
    // states outright ("would a fresh key help?") — a cause-carrying
    // credential-shaped 401 supersedes it; cause-less servers keep it.
    let credential_shaped = matches!(cause, Some("unknown_key") | Some("signature_mismatch"));
    if !credential_shaped {
        if let (Some(failed), Some(minted)) = (failed_key_id, record.last_minted_key.as_deref()) {
            if failed == minted
                && record
                    .last_attempt
                    .is_some_and(|at| now.duration_since(at) < HEAL_REMINT_GUARD)
            {
                return HealDecision::Skip(
                    "freshly minted key still rejected — not credential-shaped",
                );
            }
        }
    }
    if record
        .last_attempt
        .is_some_and(|at| now.duration_since(at) < HEAL_COOLDOWN)
    {
        return HealDecision::Skip("cooldown");
    }
    HealDecision::Proceed
}

/// The ingress port that the engine reports for a VM (ports can be reallocated
/// across recreates). None when the engine does not say it, or does not say
/// that the VM is running and ready: another program can have the port then.
async fn ready_vm_port(name: &str) -> Option<u16> {
    let bin = vm_binary()?.to_string_lossy().to_string();
    let Ok((true, stdout, _stderr)) = run_status_command(&[&bin, "status", name]).await else {
        return None;
    };
    port_of_ready_vm(&serde_json::from_str(&stdout).ok()?)
}

fn port_of_ready_vm(status: &serde_json::Value) -> Option<u16> {
    let is_ready = status["running"] == true && status["clusterReady"] == true;
    let port = status["hostPort"].as_u64().filter(|_| is_ready)?;
    u16::try_from(port).ok()
}

fn vm_api_url(host_port: u16) -> String {
    format!("http://{IN_CLUSTER_API_SERVER_HOSTNAME}:{host_port}")
}

/// Every VM on this computer, with the host port of its api-server.
fn vm_ports() -> Vec<(String, u16)> {
    let Some(root) = home_dir().map(|home| home.join(SHARED_PROFILES_DIR).join("vm")) else {
        return Vec::new();
    };
    let vms = fs::read_dir(root).into_iter().flatten().flatten();
    vms.filter_map(|vm| {
        let raw = fs::read_to_string(vm.path().join("vm.json")).ok()?;
        let spec: serde_json::Value = serde_json::from_str(&raw).ok()?;
        let port = u16::try_from(spec.get("hostPort")?.as_u64()?).ok()?;
        Some((vm.file_name().to_string_lossy().into_owned(), port))
    })
    .collect()
}

/// Whether a saved login is this VM's own. A login with the name that a VM's
/// would have can belong to any server; only its address says whose it is. It
/// can have a port that the VM had before, but not one that another VM has:
/// when two VMs have it, it is not known whose it is.
/// Mirrors isOwnLogin in packages/cli/src/utils/vm-login.ts.
fn is_own_login(saved_url: &str, vm: &str, ports: &[(String, u16)]) -> bool {
    let Ok(saved) = tauri::Url::parse(saved_url) else {
        return false;
    };
    let port = saved.port().unwrap_or(80);
    if !tauri::Url::parse(&vm_api_url(port)).is_ok_and(|own| own == saved) {
        return false;
    }
    ports
        .iter()
        .filter(|(_, p)| *p == port)
        .all(|(name, _)| name == vm)
}

/// Refuse to go on while another VM has the port of this one: a key could go to
/// the wrong one, or be saved for it.
fn check_vm_port(vm: &str, port: u16, ports: &[(String, u16)]) -> Result<(), HostError> {
    let others = ports.iter().filter(|(name, p)| *p == port && name != vm);
    let mut names: Vec<_> = others.map(|(name, _)| name.clone()).collect();
    if names.is_empty() {
        return Ok(());
    }
    names.push(vm.to_string());
    names.sort();
    Err(HostError::SharedPort {
        names: names.join("' and '"),
        port,
    })
}

/// The profiles a VM's key is saved to. The default VM has the CLI-canonical
/// `local` profile and the legacy `microvm` id the desktop's cluster registry
/// reads. Mirrors profilesForVm in packages/cli/src/utils/vm-login.ts.
fn vm_profile_ids(name: &str) -> Vec<String> {
    let id = microvm_cluster_id(name);
    if name == MICROVM_NAME {
        vec![LOCAL_CLI_PROFILE.to_string(), id]
    } else {
        vec![id]
    }
}

/// Refuse to save a key of this VM to a login that is not its own.
fn check_vm_login(
    config: &PersistedConfig,
    shared: &SharedProfilesFile,
    name: &str,
    id: &str,
    ports: &[(String, u16)],
) -> Result<(), HostError> {
    if let Some((_, port)) = ports.iter().find(|(vm, _)| vm == name) {
        check_vm_port(name, *port, ports)?;
    }
    if is_vms_login(config, shared, name, id, ports) {
        Ok(())
    } else {
        Err(HostError::OtherLogin(id.to_string()))
    }
}

/// Check every place that a key of this VM is saved to, and return the stored
/// keys that it replaces, by account. It is an error when one of the places has
/// a login to another server, or a key that can't be read or is of no login.
fn keys_to_replace(
    store: &impl CredentialStore,
    config: &PersistedConfig,
    shared: &SharedProfilesFile,
    name: &str,
    ports: &[(String, u16)],
) -> Result<Vec<(String, Option<ApiKey>)>, HostError> {
    let mut keys = Vec::new();
    for id in vm_profile_ids(name) {
        check_vm_login(config, shared, name, &id, ports)?;
        let profile = shared.profiles.get(&id);
        let managed = effective_vm_profile_managed(profile.and_then(|p| p.managed.clone()));
        if !vm_profile_uses_os_store(Some(&managed)) {
            continue;
        }
        let is_known = config.clusters.iter().any(|c| c.id == id)
            || profile.is_some_and(|p| vm_profile_uses_os_store(p.managed.as_deref()));
        let account = cluster_keychain_account(&id);
        let key = stored_key(store, &account)?;
        if key.is_some() && !is_known {
            return Err(HostError::KeyOfNoLogin(account));
        }
        keys.push((account, key));
    }
    Ok(keys)
}

/// Write a freshly minted VM credential to the store and into profiles.json:
/// the only way to save one here. All places are checked first, and none is
/// changed when one of them is not this VM's. Mirrors saveVmLogins in
/// packages/cli/src/utils/profile-store.ts. Non-secret metadata on an existing
/// entry is carried forward.
fn save_vm_logins(app: &AppHandle, name: &str, new: &NewVmKey) -> Result<(), HostError> {
    let _guard = config_lock();
    let Some(path) = shared_profiles_path() else {
        return Ok(());
    };
    let config = read_config_file(app)?;
    save_vm_logins_to(
        &desktop_credential_store(),
        &path,
        &config,
        &vm_ports(),
        name,
        new,
    )
}

/// Whether the file that was read back has these logins as they were written.
/// The secret is empty in both when it is in the credential store.
fn has_same_logins(now: &SharedProfilesFile, saved: &SharedProfilesFile, ids: &[String]) -> bool {
    let login = |file: &SharedProfilesFile, id: &String| {
        let entry = file.profiles.get(id)?;
        Some((
            entry.api_url.clone(),
            entry.key_id.clone(),
            entry.secret.clone(),
        ))
    };
    ids.iter()
        .all(|id| login(now, id).is_some() && login(now, id) == login(saved, id))
}

struct NewVmKey<'a> {
    api_url: &'a str,
    key: &'a ApiKey,
    /// What `saved_vm_logins` was before the key was made.
    seen: serde_json::Value,
}

/// What is saved for a VM, to compare. `keys` are those of `keys_to_replace`.
fn saved_vm_logins(
    shared: &SharedProfilesFile,
    name: &str,
    keys: &[(String, Option<ApiKey>)],
) -> Result<serde_json::Value, HostError> {
    let ids = vm_profile_ids(name);
    let entries: Vec<_> = ids.iter().map(|id| shared.profiles.get(id)).collect();
    Ok(serde_json::to_value((entries, keys))?)
}

fn save_vm_logins_to(
    store: &impl CredentialStore,
    path: &std::path::Path,
    config: &PersistedConfig,
    ports: &[(String, u16)],
    name: &str,
    NewVmKey { api_url, key, seen }: &NewVmKey,
) -> Result<(), HostError> {
    let mut file = read_shared_profiles_from(path)?;
    let old_keys = keys_to_replace(store, config, &file, name, ports)?;
    if saved_vm_logins(&file, name, &old_keys)? != *seen {
        return Err(HostError::ChangedLogin(name.to_string()));
    }
    for id in vm_profile_ids(name) {
        let prev = file.profiles.get(&id).cloned().unwrap_or_default();
        let managed = effective_vm_profile_managed(prev.managed.clone());
        let uses_os_store = vm_profile_uses_os_store(Some(&managed));
        file.profiles.insert(
            id,
            SharedProfileEntry {
                api_url: api_url.to_string(),
                key_id: key.id.clone(),
                secret: shared_secret_for_platform(key.secret.clone(), uses_os_store),
                created_at: Some(chrono::Utc::now().to_rfc3339()),
                managed: Some(managed),
                ..prev
            },
        );
    }
    let puts = old_keys
        .iter()
        .try_for_each(|(account, _)| put_key(store, account, key, true));
    let saved = puts.and_then(|()| write_shared_profiles_to(path, &file));
    if saved.is_err() {
        // The logins are as before, so their keys must be too.
        for (account, old) in &old_keys {
            let undone = match old {
                Some(old) => put_key(store, account, old, true),
                None => remove_key(store, account),
            };
            if let Err(error) = undone {
                eprintln!("warn: the stored key '{account}' could not be put back: {error}");
            }
        }
    }
    saved?;
    let now = read_shared_profiles_from(path)?;
    let mut is_saved = has_same_logins(&now, &file, &vm_profile_ids(name));
    for (account, _) in &old_keys {
        is_saved &= stored_key(store, account)?.as_ref() == Some(key);
    }
    if is_saved {
        Ok(())
    } else {
        Err(HostError::NotSaved(name.to_string()))
    }
}

/// Mint + persist + propagate. Returns the new key id. The token is sent only
/// to a VM that is running and ready, and no key is made when it could not be
/// saved.
async fn heal_mint(app: &AppHandle, name: &str, token: &str) -> Result<String, String> {
    let port = ready_vm_port(name)
        .await
        .ok_or_else(|| format!("the VM '{name}' is not running and ready"))?;
    let check = || -> Result<serde_json::Value, HostError> {
        let _guard = config_lock();
        let (config, shared) = (read_config_file(app)?, read_shared_profiles_to_change()?);
        let ports = vm_ports();
        check_vm_port(name, port, &ports)?;
        let store = desktop_credential_store();
        let keys = keys_to_replace(&store, &config, &shared, name, &ports)?;
        let profiles = shared_profiles_path();
        new_key::check_it_can_be_saved(&store, profiles.as_deref().as_slice())?;
        saved_vm_logins(&shared, name, &keys)
    };
    let seen = check().map_err(|e| format!("check saved credentials: {e}"))?;
    let api_url = vm_api_url(port);
    let key = mint_api_key_url(&api_url, token, &microvm_cluster_label(name)).await?;
    let kept = new_key::keep_key(&api_url, &key);
    let new = NewVmKey {
        api_url: &api_url,
        key: &key,
        seen,
    };
    if let Err(error) = save_vm_logins(app, name, &new) {
        let own = vm_profile_ids(name).remove(0);
        let profile = match error {
            HostError::ChangedLogin(_) => unused_profile_name(&own),
            _ => own,
        };
        let notice = kept.how_to_save(&profile);
        return Err(format!("persist healed credentials: {error}. {notice}"));
    }
    kept.remove();
    sync_microvm_cluster(app, name).map_err(|e| format!("sync healed cluster: {e}"))?;
    Ok(key.id)
}

/// Recover from a rejected microVM credential: re-mint via the VM's
/// on-disk bootstrap token and persist everywhere the old key lived.
/// Returns `true` when fresh credentials are in place (retry now),
/// `false` when there is nothing to heal with or an attempt was made
/// too recently (show the normal auth-expired UI).
#[tauri::command]
async fn microvm_heal_credentials(
    app: AppHandle,
    name: Option<String>,
    failed_key_id: Option<String>,
    cause: Option<String>,
) -> Result<bool, String> {
    let name = vm_name(name);
    let cluster_id = microvm_cluster_id(&name);

    // The bootstrap token is the heal credential; no token, no heal.
    let token = home_dir()
        .map(|h| {
            h.join(SHARED_PROFILES_DIR)
                .join("vm")
                .join(&name)
                .join("bootstrap-token")
        })
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty());
    let Some(token) = token else {
        return Ok(false);
    };

    let stored_key_id = read_shared_profiles()
        .and_then(|f| f.profiles.get(&cluster_id).map(|e| e.key_id.clone()))
        .filter(|k| !k.is_empty());

    let decision = {
        let mut st = heal_state().lock().unwrap();
        let record = st.entry(name.clone()).or_default();
        let decision = decide_heal(
            record,
            std::time::Instant::now(),
            failed_key_id.as_deref(),
            stored_key_id.as_deref(),
            cause.as_deref(),
        );
        if decision == HealDecision::Proceed {
            record.in_flight = true;
        }
        if decision == HealDecision::SyncClock {
            // Recorded at attempt time (success or failure): decide_heal
            // banners a recurring clock_skew inside the guard window
            // either way, so a broken sync can't flap the banner.
            record.last_clock_sync = Some(std::time::Instant::now());
        }
        decision
    };
    match decision {
        HealDecision::Skip(reason) => {
            eprintln!("microvm heal skipped for '{name}': {reason}");
            return Ok(false);
        }
        HealDecision::AlreadyRekeyed => {
            sync_microvm_cluster(&app, &name).map_err(|e| e.to_string())?;
            return Ok(true);
        }
        HealDecision::SyncClock => {
            // One-shot host→guest clock push via the engine binary
            // (which verifies by read-back and exits non-zero when the
            // set didn't take); the resident 30s sync thread keeps it
            // corrected after. Not recorded as a mint attempt — a later
            // credential-shaped heal isn't cooldown-blocked by a clock
            // fix — but it IS recorded as `last_clock_sync` above, so a
            // clock_skew recurring inside the guard window banners
            // instead of looping.
            let Some(bin) = vm_binary() else {
                eprintln!("microvm heal: clock_skew reported but no engine binary to sync with");
                return Ok(false);
            };
            let bin = bin.to_string_lossy().to_string();
            return match run_status_command(&[&bin, "sync-clock", &name]).await {
                Ok((true, _, _)) => {
                    eprintln!(
                        "microvm heal: pushed host clock into VM '{name}' (cause=clock_skew)"
                    );
                    Ok(true)
                }
                Ok((false, _, stderr)) => {
                    eprintln!(
                        "microvm heal: clock sync failed for '{name}': {}",
                        stderr.trim()
                    );
                    Ok(false)
                }
                Err(e) => {
                    eprintln!("microvm heal: clock sync failed for '{name}': {e}");
                    Ok(false)
                }
            };
        }
        HealDecision::Proceed => {}
    }

    let result = heal_mint(&app, &name, &token).await;

    {
        let mut st = heal_state().lock().unwrap();
        let record = st.entry(name.clone()).or_default();
        record.in_flight = false;
        record.last_attempt = Some(std::time::Instant::now());
        if let Ok(key_id) = &result {
            record.last_minted_key = Some(key_id.clone());
        }
    }
    match result {
        Ok(key_id) => {
            eprintln!("microvm heal minted fresh credentials for '{name}' ({key_id})");
            Ok(true)
        }
        Err(e) => Err(e),
    }
}

/// Run `appliance vm up` through the bundled CLI, streaming output
/// lines to the frontend. This intentionally stops at the fast core
/// sandbox; the deployment layer and profile are provisioned lazily.
#[tauri::command]
async fn microvm_up(
    app: AppHandle,
    name: Option<String>,
    on_event: Channel<serde_json::Value>,
) -> Result<(), String> {
    let name = vm_name(name);
    run_microvm_up(app, name, false, false, None, on_event).await
}

/// Boot a microVM as a development environment (`appliance vm dev up`):
/// the same core-first bring-up as `microvm_up`, plus the dev toolchain
/// and persistent `/persist/workspace` you shell into.
#[tauri::command]
async fn microvm_dev_up(
    app: AppHandle,
    name: Option<String>,
    mount: Option<String>,
    on_event: Channel<serde_json::Value>,
) -> Result<(), String> {
    let name = vm_name(name);
    run_microvm_up(app, name, true, false, mount, on_event).await
}

/// Lazily add the deployment layer to an existing core sandbox. The CLI's
/// one-way promotion preserves the persisted dev flag while stopping and
/// fully bringing the VM back up with k3s, BuildKit, registry, and API server.
#[tauri::command]
async fn microvm_cluster_up(
    app: AppHandle,
    name: Option<String>,
    on_event: Channel<serde_json::Value>,
) -> Result<(), String> {
    let name = vm_name(name);
    run_microvm_up(app, name, false, true, None, on_event).await
}

/// Run the exact CLI update path used by `appliance vm update`. Keeping
/// the bridge argv-only means desktop and terminal users share signed
/// staging, transport, guest verification, health polling, and rollback.
#[tauri::command]
async fn microvm_update(
    app: AppHandle,
    name: Option<String>,
    version: Option<String>,
    on_event: Channel<serde_json::Value>,
) -> Result<String, String> {
    let _work = switch::Work::ClusterChange.begin();
    let name = vm_name(name);
    let mut argv = vec![
        "vm".to_string(),
        "update".to_string(),
        "--name".to_string(),
        name,
    ];
    if let Some(version) = version.filter(|value| !value.trim().is_empty()) {
        argv.extend(["--version".to_string(), version]);
    }
    let (mut rx, child) = app
        .shell()
        .sidecar("appliance")
        .map_err(|error| format!("Bundled appliance CLI is unavailable: {error}"))?
        .args(argv)
        .spawn()
        .map_err(|error| format!("failed to spawn appliance CLI: {error}"))?;
    let mut stdout = String::new();
    let mut stderr = String::new();
    let mut exit_code = None;
    let receive = async {
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(bytes) => {
                    let text = String::from_utf8_lossy(&bytes);
                    stdout.push_str(&text);
                    for message in text.lines().filter_map(microvm_update_phase) {
                        let _ =
                            on_event.send(serde_json::json!({ "type": "log", "message": message }));
                    }
                }
                CommandEvent::Stderr(bytes) => {
                    let text = String::from_utf8_lossy(&bytes);
                    stderr.push_str(&text);
                }
                CommandEvent::Error(message) => return Err(message),
                CommandEvent::Terminated(payload) => exit_code = payload.code,
                _ => {}
            }
        }
        Ok::<(), String>(())
    };
    match tokio::time::timeout(Duration::from_secs(300), receive).await {
        Ok(result) => result?,
        Err(_) => {
            let _ = child.kill();
            return Err("microVM update timed out after 300 seconds; check the running control-plane version before retrying".into());
        }
    }
    if exit_code == Some(0) {
        Ok(stdout.trim().to_string())
    } else {
        Err(stderr.trim().to_string())
    }
}

fn microvm_update_phase(line: &str) -> Option<&str> {
    let line = line.trim();
    line.starts_with('»').then_some(line)
}

/// Shared bring-up for core, dev, and lazy cluster promotion. `dev` selects
/// the `vm dev up` subcommand (provisioned dev environment) over the
/// plain `vm up`; `cluster` adds `--cluster` to that plain command;
/// `mount` (dev only) shares a host folder into the workspace. Everything
/// else — engine self-heal, log streaming, and best-effort/no-op profile
/// adoption for core boots — is identical.
async fn run_microvm_up(
    app: AppHandle,
    name: String,
    dev: bool,
    cluster: bool,
    mount: Option<String>,
    on_event: Channel<serde_json::Value>,
) -> Result<(), String> {
    let _work = switch::Work::SandboxStart.begin();
    // Inspection trust boundary: a later ancestor mount must not expose any
    // previously captured baseline. This does not gate launch on baseline I/O.
    if let Some(directory) = mount.as_deref().filter(|value| !value.trim().is_empty()) {
        inspection::validate_mount(&app, directory)?;
    } else if let Some(directory) = vm_dev_mount(&name) {
        inspection::validate_mount(&app, &directory)?;
    }
    // Self-heal: refresh the managed engine binary the bundled CLI below
    // resolves (~/.appliance/bin) when it's missing OR stale, so a freshly
    // bundled engine always wins over a leftover older install.
    ensure_vm_installed(&app, &on_event).await?;
    // `vm dev up` and `vm up` share the same bring-up; the dev variant
    // additionally provisions the toolchain + workspace, and may share a
    // host folder into it.
    let mount = mount.filter(|m| !m.trim().is_empty());
    let mut argv: Vec<&str> = if dev {
        vec!["vm", "dev", "up", "--name", &name]
    } else {
        vec!["vm", "up", "--name", &name]
    };
    if cluster {
        argv.push("--cluster");
    }
    if let Some(m) = mount.as_deref() {
        argv.extend(["--mount", m]);
    }
    let mut sidecar = app
        .shell()
        .sidecar("appliance")
        .map_err(|e| format!("Bundled appliance CLI is unavailable: {e}"))?
        .args(argv);
    // Prefer the bundle's repo-built guest api-server over the CLI's
    // version-pinned release download (dev/debug builds only — release
    // bundles carry no staged binary).
    if let Some(bin) = bundled_api_server_binary(&app) {
        sidecar = sidecar.env(
            "APPLIANCE_API_SERVER_BINARY",
            bin.to_string_lossy().to_string(),
        );
    }
    let (mut rx, _child) = sidecar
        .spawn()
        .map_err(|e| format!("failed to spawn appliance CLI: {e}"))?;

    let mut exit_code: Option<i32> = None;
    let mut tail: Vec<String> = Vec::new();
    while let Some(event) = rx.recv().await {
        match event {
            CommandEvent::Stdout(bytes) | CommandEvent::Stderr(bytes) => {
                let line = String::from_utf8_lossy(&bytes).trim_end().to_string();
                if line.is_empty() {
                    continue;
                }
                tail.push(line.clone());
                if tail.len() > 12 {
                    tail.remove(0);
                }
                let _ = on_event.send(serde_json::json!({
                    "type": "log",
                    "level": "info",
                    "message": line,
                }));
            }
            CommandEvent::Error(msg) => return Err(msg),
            CommandEvent::Terminated(payload) => exit_code = payload.code,
            _ => {}
        }
    }
    match exit_code {
        Some(0) => {
            // Cluster promotion writes/verifies the microVM profile and
            // this adopts it immediately. Core boots intentionally write
            // no profile, so sync_microvm_cluster quietly returns Ok(()).
            match sync_microvm_cluster(&app, &name) {
                // The VM is up, and has no key to register.
                Err(e @ HostError::OtherLogin(_)) => {
                    let _ = on_event.send(serde_json::json!({
                        "type": "log",
                        "level": "warn",
                        "message": e.to_string(),
                    }));
                    Ok(())
                }
                synced => synced.map_err(|e| format!("register microVM cluster: {e}")),
            }
        }
        code => Err(format!(
            "appliance vm up exited with {:?}\n{}",
            code,
            tail.join("\n")
        )),
    }
}

#[tauri::command]
async fn microvm_stop(name: Option<String>) -> Result<(), String> {
    let name = vm_name(name);
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let (ok, _stdout, stderr) = run_status_command(&[&bin, "stop", &name]).await?;
    if !ok {
        return Err(format!("appliance-vm stop failed: {}", stderr.trim()));
    }
    Ok(())
}

/// On Windows an upgraded VM keeps its old system, with the data in it.
const CAN_HAVE_TWO_SYSTEMS: bool = cfg!(windows);

/// Fails if this engine is from before a VM could have two systems. It would
/// delete both and name only one.
async fn engine_can_tell(bin: &str, name: &str) -> Result<(), String> {
    let (ok, _, stderr) = run_status_command(&[bin, "delete", name, "--what"]).await?;
    match ok {
        true => Ok(()),
        false if is_too_old_to_tell(&stderr) => Err(TOO_OLD_TO_TELL.into()),
        false => Err(format!("Nothing was deleted: {}", stderr.trim())),
    }
}

/// Under its lock the engine compares what the person agreed to with what there
/// is now. Without that, a VM is deleted only where it has just one system.
async fn delete_told(bin: &str, name: &str, told: &str, can_have_two: bool) -> Result<(), String> {
    let (mut ok, _, mut stderr) = run_status_command(&[bin, "delete", name, &format!("--told={told}")]).await?;
    if !ok && is_too_old_to_tell(&stderr) {
        if can_have_two {
            return Err(TOO_OLD_TO_TELL.into());
        }
        (ok, _, stderr) = run_status_command(&[bin, "delete", name]).await?;
    }
    if !ok {
        return Err(format!("appliance-vm delete failed: {}", stderr.trim()));
    }
    Ok(())
}

const TOO_OLD_TO_TELL: &str = "Nothing was deleted: the engine that runs this Sandbox is older than the app, and \
    cannot say if a second system with your data would be deleted too. Start the Sandbox once, which updates the \
    engine, and then delete it.";

fn is_too_old_to_tell(stderr: &str) -> bool {
    stderr.contains("unexpected argument '--told") || stderr.contains("unexpected argument '--what")
}

#[tauri::command]
async fn microvm_delete(app: AppHandle, name: Option<String>, told: Option<String>) -> Result<(), String> {
    let _work = switch::Work::SandboxDelete.begin();
    let name = vm_name(name);
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let told = told.unwrap_or_default();
    if CAN_HAVE_TWO_SYSTEMS {
        // Before anything is stopped. The engine compares again when it deletes.
        engine_can_tell(&bin, &name).await?;
    }
    // Stop first (delete refuses while running), tolerating "not running".
    let _ = run_status_command(&[&bin, "stop", &name]).await;
    // Give the host process a moment to exit before delete checks the pidfile.
    for _ in 0..20 {
        let (ok, stdout, _) = run_status_command(&[&bin, "status", &name]).await?;
        if ok {
            let parsed: serde_json::Value = serde_json::from_str(&stdout).unwrap_or_default();
            if !parsed
                .get("running")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    // While the VM still has its port.
    let logins = vm_logins_to_remove(&app, &name);
    delete_told(&bin, &name, &told, CAN_HAVE_TWO_SYSTEMS).await?;
    // The credentials lived in the VM's data disk — drop the now-dead
    // cluster registration (best-effort; the VM itself is gone).
    if let Err(e) = logins.and_then(|logins| unregister_microvm_cluster(&app, logins)) {
        eprintln!("warn: microvm cluster unregister failed: {e}");
    }
    Ok(())
}

// --- egress (outbound-traffic control) ------------------------------
//
// The desktop drives the same `appliance-vm egress` surface the CLI
// uses, so the policy file stays single-sourced. Reads go through
// `egress policy` (JSON); mutations through the typed subcommands —
// the binary owns CA generation when MITM is switched on.

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct EgressPolicy {
    #[serde(default)]
    default: String,
    #[serde(default)]
    allow: Vec<String>,
    #[serde(default)]
    deny: Vec<String>,
    #[serde(default)]
    mitm: bool,
    /// Engine-owned boundary contract: `"enforced"` or `"cooperative"`.
    #[serde(default)]
    boundary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    enforcement: Option<EgressEnforcement>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wsl_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    apps: Option<Vec<EgressAppPolicy>>,
    /// CA cert path, populated for the UI when interception is on and
    /// the cert exists — the user injects this into clients to trust
    /// the interceptor.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ca_path: Option<String>,
    /// True when this VM's host netstack is the ENFORCED egress boundary
    /// (`net_link=Netstack`): default-DENY plus the baked allowlist, and
    /// `microvm_egress_get` returns the *effective* merged policy. False
    /// for the cooperative NAT proxy (`net_link=Nat`, default-Allow).
    /// Derived from the engine's boundary contract for legacy UI callers.
    #[serde(default)]
    enforced: bool,
    /// `"netstack"` | `"nat"` — the VM's resolved network link, so the
    /// desktop can label the boundary without re-deriving it from the
    /// effective default.
    #[serde(default)]
    net_link: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct EgressEnforcement {
    backend: String,
    bypassable: bool,
    scope: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct EgressAppPolicy {
    app: String,
    principal: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    service: Option<String>,
    #[serde(default)]
    hosts: Vec<EgressHostPolicy>,
    #[serde(default)]
    mitm: bool,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct EgressHostPolicy {
    host: String,
    #[serde(default)]
    ports: Vec<u16>,
}

/// Resolve a VM's effective network link by reading the engine's
/// persisted spec (`~/.appliance/vm/<name>/vm.json`, `netLink` field) and
/// applying the same `APPLIANCE_NETSTACK=1` force-on override the engine's
/// `VmSpec::net_link()` uses (packages/vm/src/spec.rs). Returns true when
/// the host netstack is the enforced egress boundary (`net_link=Netstack`),
/// false for the cooperative NAT proxy. A missing / unreadable spec ⇒ Nat
/// unless the override is set, mirroring the engine. Read-only: this never
/// writes the spec.
fn microvm_netstack_enforced(name: &str) -> bool {
    if std::env::var("APPLIANCE_NETSTACK")
        .map(|v| v == "1")
        .unwrap_or(false)
    {
        return true;
    }
    let Some(path) = home_dir().map(|h| {
        h.join(SHARED_PROFILES_DIR)
            .join("vm")
            .join(name)
            .join("vm.json")
    }) else {
        return false;
    };
    let Ok(raw) = fs::read_to_string(&path) else {
        return false;
    };
    serde_json::from_str::<serde_json::Value>(&raw)
        .ok()
        .and_then(|spec| {
            spec.get("netLink")
                .and_then(|v| v.as_str())
                .map(|s| s.to_ascii_lowercase())
        })
        .map(|link| link == "netstack")
        .unwrap_or(false)
}

fn microvm_ca_path(name: &str) -> Option<PathBuf> {
    let p = home_dir()?
        .join(SHARED_PROFILES_DIR)
        .join("vm")
        .join(name)
        .join("egress-ca.pem");
    p.is_file().then_some(p)
}

#[tauri::command]
async fn microvm_egress_get(name: Option<String>) -> Result<EgressPolicy, String> {
    let name = vm_name(name);
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let (ok, stdout, stderr) = run_status_command(&[&bin, "egress", "policy", &name]).await?;
    if !ok {
        return Err(format!("read egress policy failed: {}", stderr.trim()));
    }
    // The engine prints the EFFECTIVE policy for a Netstack VM (default-Deny
    // + the baked allowlist merged over the operator's rules) — see
    // `egress::effective_policy`. We display that as-is and use its explicit
    // boundary contract, falling back to the VM spec only for older engines
    // that omit `boundary`.
    let mut policy: EgressPolicy = serde_json::from_str(&stdout).map_err(|e| e.to_string())?;
    policy.ca_path = microvm_ca_path(&name).map(|p| p.to_string_lossy().into_owned());
    policy.enforced = if policy.boundary.is_empty() {
        microvm_netstack_enforced(&name)
    } else {
        policy.boundary == "enforced"
    };
    policy.net_link = if policy.enforced {
        "netstack".into()
    } else {
        "nat".into()
    };
    Ok(policy)
}

#[tauri::command]
async fn microvm_egress_wsl_mode(name: Option<String>, mode: String) -> Result<(), String> {
    let name = vm_name(name);
    if mode != "strict" && mode != "cooperative" {
        return Err("wsl-mode must be strict or cooperative".into());
    }
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let (ok, _stdout, stderr) =
        run_status_command(&[&bin, "egress", "wsl-mode", &mode, "--name", &name]).await?;
    if !ok {
        return Err(format!("set wsl-mode failed: {}", stderr.trim()));
    }
    Ok(())
}

#[tauri::command]
async fn microvm_egress_default(name: Option<String>, action: String) -> Result<(), String> {
    let name = vm_name(name);
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let (ok, _o, stderr) =
        run_status_command(&[&bin, "egress", "default", &action, "--name", &name]).await?;
    if !ok {
        return Err(format!("set default failed: {}", stderr.trim()));
    }
    Ok(())
}

/// Incrementally allow/deny a single host on the VM's PERSISTED policy.
///
/// CRITICAL (Quinn's F3 review): this drives the engine's typed
/// `egress allow|deny <host>` subcommand, which does `load_policy` → add
/// the one rule → `save_policy` against the persisted `egress-policy.json`.
/// It is the host-side counterpart of the "allow this blocked host"
/// affordance. It must NEVER be implemented as a `get-effective → modify →
/// set` round-trip: `microvm_egress_get` returns the *effective merged*
/// policy (default=Deny + the baked allowlist for a Netstack VM), so
/// writing that whole object back would persist `default=Deny` + the baked
/// hosts into the file and mis-enforce if the VM were later switched to
/// NAT. Adding exactly one rule keeps the persisted file minimal and
/// link-agnostic. (`microvm_egress_default`/`_mitm`/`_reset` are likewise
/// thin typed subcommands — none of the desktop edit paths round-trip the
/// effective JSON.)
#[tauri::command]
async fn microvm_egress_rule(
    name: Option<String>,
    action: String,
    host: String,
) -> Result<(), String> {
    // action: "allow" | "deny"
    if action != "allow" && action != "deny" {
        return Err(format!("rule action must be allow|deny, got '{action}'"));
    }
    let name = vm_name(name);
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let (ok, _o, stderr) =
        run_status_command(&[&bin, "egress", &action, &host, "--name", &name]).await?;
    if !ok {
        return Err(format!("add {action} rule failed: {}", stderr.trim()));
    }
    Ok(())
}

/// Incrementally remove ONE operator allow/deny rule for an exact host —
/// the per-rule counterpart of `microvm_egress_reset` (which nukes every
/// rule). Drives the engine's typed `egress remove <host>` (load → drop
/// the host from both lists → save). Like `microvm_egress_rule` it must
/// stay incremental: never a `get-effective → modify → set` round-trip,
/// which would bake `default=Deny` + the baked allowlist into the file.
#[tauri::command]
async fn microvm_egress_remove(name: Option<String>, host: String) -> Result<(), String> {
    let name = vm_name(name);
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let (ok, _o, stderr) =
        run_status_command(&[&bin, "egress", "remove", &host, "--name", &name]).await?;
    if !ok {
        return Err(format!("remove rule failed: {}", stderr.trim()));
    }
    Ok(())
}

#[tauri::command]
async fn microvm_egress_mitm(name: Option<String>, enabled: bool) -> Result<(), String> {
    let name = vm_name(name);
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let state = if enabled { "on" } else { "off" };
    let (ok, _o, stderr) =
        run_status_command(&[&bin, "egress", "mitm", state, "--name", &name]).await?;
    if !ok {
        return Err(format!("set mitm failed: {}", stderr.trim()));
    }
    Ok(())
}

#[tauri::command]
async fn microvm_egress_reset(name: Option<String>) -> Result<(), String> {
    let name = vm_name(name);
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let (ok, _o, stderr) = run_status_command(&[&bin, "egress", "reset", &name]).await?;
    if !ok {
        return Err(format!("reset egress failed: {}", stderr.trim()));
    }
    Ok(())
}

/// One recorded egress request — mirrors TrafficEvent in
/// packages/vm/src/traffic.rs.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct EgressEvent {
    ts: u64,
    host: String,
    port: u16,
    method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    decision: String,
}

#[tauri::command]
async fn microvm_egress_log(
    name: Option<String>,
    tail: Option<u32>,
) -> Result<Vec<EgressEvent>, String> {
    let name = vm_name(name);
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let tail = tail.unwrap_or(200).to_string();
    let (ok, stdout, stderr) =
        run_status_command(&[&bin, "egress", "log", &name, "--tail", &tail]).await?;
    if !ok {
        return Err(format!("read egress log failed: {}", stderr.trim()));
    }
    serde_json::from_str(stdout.trim()).map_err(|e| e.to_string())
}

#[tauri::command]
async fn microvm_egress_clear_log(name: Option<String>) -> Result<(), String> {
    let name = vm_name(name);
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let (ok, _o, stderr) = run_status_command(&[&bin, "egress", "log", &name, "--clear"]).await?;
    if !ok {
        return Err(format!("clear egress log failed: {}", stderr.trim()));
    }
    Ok(())
}

// --- credential capture/injection (apiKeyHelper) --------------------
//
// Per-host rules + a host-side secret store, driven through the same
// `appliance-vm creds` surface the CLI uses.

#[derive(Serialize, Deserialize, Clone)]
#[serde(untagged)]
enum CredentialHelper {
    Argv(Vec<String>),
    LegacyShell(String),
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct CredentialRule {
    host: String,
    #[serde(default)]
    capture: bool,
    #[serde(default)]
    inject: bool,
    #[serde(default)]
    header: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    helper: Option<CredentialHelper>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct StoredSecret {
    host: String,
    header: String,
    masked: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct CredentialsState {
    #[serde(default)]
    rules: Vec<CredentialRule>,
    #[serde(default)]
    secrets: Vec<StoredSecret>,
}

#[tauri::command]
async fn microvm_creds_list(name: Option<String>) -> Result<CredentialsState, String> {
    let name = vm_name(name);
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let (ok, stdout, stderr) = run_status_command(&[&bin, "creds", "list", &name]).await?;
    if !ok {
        return Err(format!("read creds failed: {}", stderr.trim()));
    }
    serde_json::from_str(stdout.trim()).map_err(|e| e.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CredsAddInput {
    host: String,
    capture: bool,
    inject: bool,
    #[serde(default)]
    header: Option<String>,
    #[serde(default)]
    helper: Option<CredentialHelper>,
}

/// Encode the helper for appliance-vm's one-argument `--helper` transport.
/// The VM parses argv JSON and persists the array itself; legacy strings pass
/// through unchanged for Unix compatibility.
fn credential_helper_cli_arg(helper: CredentialHelper) -> Result<Option<String>, String> {
    match helper {
        CredentialHelper::Argv(argv) => {
            if argv.is_empty() || argv.iter().any(String::is_empty) {
                return Err("credential helper argv must contain a non-empty executable and arguments".into());
            }
            serde_json::to_string(&argv).map(Some).map_err(|e| e.to_string())
        }
        CredentialHelper::LegacyShell(command) => {
            let command = command.trim().to_string();
            Ok((!command.is_empty()).then_some(command))
        }
    }
}

#[tauri::command]
async fn microvm_creds_add(name: Option<String>, input: CredsAddInput) -> Result<(), String> {
    let name = vm_name(name);
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let mut args: Vec<String> = vec![
        bin.clone(),
        "creds".into(),
        "add".into(),
        input.host.clone(),
        "--name".into(),
        name,
    ];
    if input.capture {
        args.push("--capture".into());
    }
    if input.inject {
        args.push("--inject".into());
    }
    if let Some(h) = input.header.filter(|h| !h.trim().is_empty()) {
        args.push("--header".into());
        args.push(h);
    }
    if let Some(c) = input.helper.map(credential_helper_cli_arg).transpose()?.flatten() {
        args.push("--helper".into());
        args.push(c);
    }
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let (ok, _o, stderr) = run_status_command(&argv).await?;
    if !ok {
        return Err(format!("add credential rule failed: {}", stderr.trim()));
    }
    Ok(())
}

#[tauri::command]
async fn microvm_creds_remove(name: Option<String>, host: String) -> Result<(), String> {
    let name = vm_name(name);
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let (ok, _o, stderr) =
        run_status_command(&[&bin, "creds", "rm", &host, "--name", &name]).await?;
    if !ok {
        return Err(format!("remove credential rule failed: {}", stderr.trim()));
    }
    Ok(())
}

#[tauri::command]
async fn microvm_creds_set(
    name: Option<String>,
    host: String,
    value: String,
    header: Option<String>,
) -> Result<(), String> {
    let name = vm_name(name);
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let mut args: Vec<String> = vec![
        bin.clone(),
        "creds".into(),
        "set".into(),
        host,
        value,
        "--name".into(),
        name,
    ];
    if let Some(h) = header.filter(|h| !h.trim().is_empty()) {
        args.push("--header".into());
        args.push(h);
    }
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let (ok, _o, stderr) = run_status_command(&argv).await?;
    if !ok {
        return Err(format!("store secret failed: {}", stderr.trim()));
    }
    Ok(())
}

#[tauri::command]
async fn microvm_creds_forget(name: Option<String>) -> Result<(), String> {
    let name = vm_name(name);
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let (ok, _o, stderr) = run_status_command(&[&bin, "creds", "forget", &name]).await?;
    if !ok {
        return Err(format!("forget secrets failed: {}", stderr.trim()));
    }
    Ok(())
}

// --- kubectl target selection (terminals/PTY) -----------------------
//
// Workloads + pod logs used to shell out to `kubectl` here; the console
// now reads them through the in-VM api-server (control-plane.md §4), so
// only the interactive PTY paths below still resolve a kube target.

/// kubectl target-selection args for the microVM engine: the
/// kubeconfig appliance-vm fetched out of the guest. The microVM is
/// the only local engine, so a missing/other engine is an error rather
/// than a fallback to a host context.
fn kube_target_args(engine: Option<&str>, cluster_name: &str) -> Result<Vec<String>, String> {
    if engine != Some("microvm") {
        return Err("a local engine is required — pass engine=\"microvm\"".into());
    }
    // `cluster_name` carries the VM name (the frontend passes it). The
    // default sentinel means "unset" — fall back to the canonical VM.
    let vm = if cluster_name.is_empty() || cluster_name == DEFAULT_LOCAL_CLUSTER_NAME {
        MICROVM_NAME
    } else {
        cluster_name
    };
    let home = home_dir().ok_or("cannot resolve the home directory")?;
    let kubeconfig = home
        .join(SHARED_PROFILES_DIR)
        .join("vm")
        .join(vm)
        .join("kubeconfig.yaml");
    if !kubeconfig.is_file() {
        return Err("the microVM kubeconfig is not available — is the engine up?".into());
    }
    Ok(vec![
        "--kubeconfig".to_string(),
        kubeconfig.to_string_lossy().into_owned(),
    ])
}

// --- interactive terminals (PTY) ------------------------------------
//
// xterm.js in the desktop drives a real PTY (see terminal.rs) so
// `kubectl exec -it` into a workload behaves like a native shell.
// microVM target selection (the VM's fetched kubeconfig) is resolved
// here, next to the other kube wiring; terminal.rs only moves bytes.

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TerminalOpenInput {
    /// kubectl target — a pod name, or any exec-able ref like
    /// `deploy/my-app`.
    target: String,
    #[serde(default)]
    namespace: Option<String>,
    #[serde(default)]
    cluster_name: Option<String>,
    /// "microvm" routes through the microVM's kubeconfig.
    #[serde(default)]
    engine: Option<String>,
    /// Shell target. Absent → `kubectl exec` into the pod named by
    /// `target` (the default). "dev" → a shell in the microVM's dev
    /// workspace; "host" → a raw root shell on the microVM host. Both
    /// ride `kubectl debug node/` + chroot (microVM engine only).
    #[serde(default)]
    mode: Option<String>,
    /// Command to run; defaults to an interactive `/bin/sh`.
    #[serde(default)]
    command: Option<Vec<String>>,
    #[serde(default)]
    container: Option<String>,
    cols: u16,
    rows: u16,
    /// Reattachable guest tmux session id (E3.4). When present, the vsock
    /// host/dev argv gains `--session <id>` so the PTY attaches to (or
    /// creates) the named guest tmux session `appliance-<id>` — surviving a
    /// client disconnect / desktop restart. Ignored on the kubectl-exec and
    /// kubectl-debug fallback paths (no tmux behind them).
    #[serde(default)]
    session_id: Option<String>,
}

/// Interactive login for the dev workspace — mirrors DEV_SHELL_LOGIN in
/// the CLI: a stable HOME on the persistent disk, cd into the
/// workspace, and bash once the toolchain has installed it (sh until
/// then).
const DEV_SHELL_LOGIN: &str =
    "export HOME=/persist/workspace; cd /persist/workspace 2>/dev/null || true; \
     if command -v bash >/dev/null 2>&1; then exec bash -l; else exec sh -l; fi";

/// Build the argv for a shell into the microVM host itself, riding
/// `kubectl debug node/<node>` + chroot (the same mechanism as
/// `appliance vm shell`). `dev` lands in the persistent workspace with
/// the provisioned toolchain; otherwise a raw root shell at /. Resolves
/// the VM's single node name first (async kubectl), so this lives
/// outside the sync `terminal_exec_argv`.
async fn microvm_host_shell_argv(
    input: &TerminalOpenInput,
    dev: bool,
) -> Result<Vec<String>, String> {
    // Prefer the fast vsock shell when the relay socket is up: it needs
    // no k3s and leaves no debugger pod behind. Falls through to
    // kubectl-debug for older VMs or before the guest agent is ready.
    let cluster = input.cluster_name.as_deref().unwrap_or("");
    let vm = if cluster.is_empty() || cluster == DEFAULT_LOCAL_CLUSTER_NAME {
        MICROVM_NAME
    } else {
        cluster
    };
    if let (Some(bin), Some(home)) = (vm_binary(), home_dir()) {
        let sock = home
            .join(SHARED_PROFILES_DIR)
            .join("vm")
            .join(vm)
            .join("shell.sock");
        // The relay socket is a unix-only artifact (vsock backend). On
        // Windows the WSL backend's `appliance-vm shell` drives wsl.exe
        // directly — no socket ever exists, so gate on the engine binary
        // alone there (it reports "is it running?" itself when the VM is
        // down, which beats falling through to a kubectl the host may
        // not have).
        if cfg!(windows) || sock.exists() {
            let mut argv = vec![
                bin.to_string_lossy().into_owned(),
                "shell".to_string(),
                vm.to_string(),
            ];
            // Reattachable: attach to (or create) the named guest tmux
            // session so this shell survives a disconnect / desktop restart.
            // Only the vsock path is reattachable — the kubectl-debug
            // fallback below has no tmux behind it.
            if let Some(id) = input.session_id.as_deref().filter(|s| !s.is_empty()) {
                argv.push("--session".to_string());
                argv.push(id.to_string());
            }
            return Ok(argv);
        }
    }

    let target = kube_target_args(
        input.engine.as_deref(),
        input.cluster_name.as_deref().unwrap_or(""),
    )?;
    // target is ["--kubeconfig", <path>]; reuse the path for the node lookup.
    let mut node_args: Vec<&str> = vec!["kubectl"];
    node_args.extend(target.iter().map(String::as_str));
    node_args.extend(["get", "nodes", "-o", "jsonpath={.items[0].metadata.name}"]);
    let (ok, stdout, stderr) = run_status_command(&node_args).await?;
    let node = stdout.trim();
    if !ok || node.is_empty() {
        return Err(format!(
            "could not resolve the VM node — is the engine up?{}",
            if stderr.trim().is_empty() {
                String::new()
            } else {
                format!(" ({})", stderr.trim())
            }
        ));
    }
    let entry = if dev {
        DEV_SHELL_LOGIN
    } else {
        "exec /bin/sh -l"
    };
    let mut argv = vec!["kubectl".to_string()];
    argv.extend(target);
    argv.extend(
        [
            "debug",
            &format!("node/{node}"),
            "-it",
            "--image=busybox:1.36",
            "--profile=sysadmin",
            "--",
            "chroot",
            "/host",
            "/bin/sh",
            "-c",
            entry,
        ]
        .into_iter()
        .map(String::from),
    );
    Ok(argv)
}

/// Build the `kubectl exec -it` argv for an interactive terminal.
fn terminal_exec_argv(app: &AppHandle, input: &TerminalOpenInput) -> Result<Vec<String>, String> {
    let runtime_input = LocalRuntimeInput {
        cluster_name: input.cluster_name.clone(),
        namespace: input.namespace.clone(),
        ..Default::default()
    };
    let cfg = resolve_runtime_config(app, &runtime_input)?;
    let mut argv = vec!["kubectl".to_string()];
    argv.extend(kube_target_args(
        input.engine.as_deref(),
        &cfg.cluster_name,
    )?);
    argv.push("-n".to_string());
    argv.push(cfg.namespace.clone());
    argv.push("exec".to_string());
    argv.push("-it".to_string());
    if let Some(c) = input.container.as_deref() {
        argv.push("-c".to_string());
        argv.push(c.to_string());
    }
    argv.push(input.target.clone());
    argv.push("--".to_string());
    match input.command.as_deref() {
        Some(cmd) if !cmd.is_empty() => argv.extend(cmd.iter().cloned()),
        _ => argv.push("/bin/sh".to_string()),
    }
    Ok(argv)
}

#[tauri::command]
async fn terminal_open(
    app: AppHandle,
    input: TerminalOpenInput,
    on_event: Channel<terminal::TermEvent>,
) -> Result<String, String> {
    // "dev"/"host" open a shell into the microVM host (kubectl debug +
    // chroot); anything else is a `kubectl exec` into the pod.
    let argv = match input.mode.as_deref() {
        Some("dev") => microvm_host_shell_argv(&input, true).await?,
        Some("host") => microvm_host_shell_argv(&input, false).await?,
        _ => terminal_exec_argv(&app, &input)?,
    };
    let id = uuid::Uuid::new_v4().to_string();
    terminal::open(id.clone(), argv, input.cols, input.rows, on_event)?;
    Ok(id)
}

#[tauri::command]
async fn terminal_write(id: String, data: String) -> Result<(), String> {
    terminal::write(&id, &data)
}

#[tauri::command]
async fn terminal_resize(id: String, cols: u16, rows: u16) -> Result<(), String> {
    terminal::resize(&id, cols, rows)
}

#[tauri::command]
async fn terminal_close(id: String) -> Result<(), String> {
    terminal::close(&id)
}

/// One reattachable guest tmux session, surfaced to the store so it can
/// rehydrate a dock tab on launch (E3.4). Parses the CLI's `sessions list`
/// JSON (snake_case `last_activity`, via the alias) and re-emits camelCase
/// for the frontend.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalSessionInfo {
    id: String,
    #[serde(
        default,
        alias = "last_activity",
        skip_serializing_if = "Option::is_none"
    )]
    last_activity: Option<i64>,
}

/// List a VM's live reattachable shell sessions (the non-root `appliance`
/// tmux socket, where the desktop's host/dev shells land). Shells out to
/// `appliance-vm sessions list <vm>` and parses its JSON. On launch the
/// store calls this to reconnect each still-running shell.
#[tauri::command]
async fn terminal_sessions(name: Option<String>) -> Result<Vec<TerminalSessionInfo>, String> {
    let vm = vm_name(name);
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let (ok, stdout, stderr) = run_status_command(&[&bin, "sessions", "list", &vm]).await?;
    if !ok {
        return Err(format!(
            "appliance-vm sessions list failed: {}",
            stderr.trim()
        ));
    }
    serde_json::from_str(&stdout).map_err(|e| format!("could not parse session list: {e}"))
}

/// Destroy a guest tmux session by id — the explicit tab-close path.
/// Closing the PTY only detaches; this runs `appliance-vm sessions kill`
/// to actually tear the in-guest session (and its processes) down. `name`
/// names the VM (the CLI takes it as `--name`).
#[tauri::command]
async fn terminal_kill_session(name: Option<String>, id: String) -> Result<(), String> {
    let vm = vm_name(name);
    let bin = vm_binary().ok_or("appliance-vm is not installed")?;
    let bin = bin.to_string_lossy().to_string();
    let (ok, _stdout, stderr) =
        run_status_command(&[&bin, "sessions", "kill", &id, "--name", &vm]).await?;
    if !ok {
        return Err(format!(
            "appliance-vm sessions kill failed: {}",
            stderr.trim()
        ));
    }
    Ok(())
}

/// Sweep the `node-debugger-*` pods that `kubectl debug node/` leaves
/// behind, so repeated dev/host shells don't accumulate Completed pods.
/// The frontend calls this when a dev-shell terminal closes. Best-
/// effort and cosmetic — mirrors cleanupNodeDebuggerPods in the CLI.
#[tauri::command]
async fn microvm_dev_cleanup(name: Option<String>) -> Result<(), String> {
    let name = vm_name(name);
    let home = home_dir().ok_or("cannot resolve the home directory")?;
    let kubeconfig = home
        .join(SHARED_PROFILES_DIR)
        .join("vm")
        .join(&name)
        .join("kubeconfig.yaml");
    if !kubeconfig.is_file() {
        return Ok(()); // VM gone — nothing to sweep.
    }
    let kc = kubeconfig.to_string_lossy().to_string();
    let (ok, stdout, _) = run_status_command(&[
        "kubectl",
        "--kubeconfig",
        &kc,
        "get",
        "pods",
        "-o",
        "jsonpath={.items[*].metadata.name}",
    ])
    .await?;
    if !ok {
        return Ok(());
    }
    let debuggers: Vec<&str> = stdout
        .split_whitespace()
        .filter(|n| n.starts_with("node-debugger-"))
        .collect();
    if debuggers.is_empty() {
        return Ok(());
    }
    let mut args: Vec<&str> = vec![
        "kubectl",
        "--kubeconfig",
        &kc,
        "delete",
        "pod",
        "--wait=false",
    ];
    args.extend(debuggers);
    let _ = run_status_command(&args).await;
    Ok(())
}

// ============================================================
// Coding agents (Phase 5, A5) — launch + observe.
//
// A "Launch agent" affordance shells the bundled `appliance` CLI's
// `agent start … --no-attach` (A3) to spawn a Claude Code agent in a
// detached `agent-<id>` tmux session inside the VM, broker-wired so the
// Anthropic key is injected host-side and never enters the VM
// (docs/agent-sandbox.md §3). The desktop then attaches that session as
// an agent-typed terminal tab (the E3 reattachable-session machinery) to
// observe/steer it. `agent list` surfaces the per-project registry so the
// rehydrated tab can be labelled + status-dotted.
// ============================================================

/// The host workspace a VM has mounted at `/persist/workspace`
/// (`devMount` in its `vm.json`), when it is a dev VM. An agent launch +
/// its `.appliance/agents.json` registry are scoped to this dir, so
/// `appliance agent start` reuses the running VM as-is instead of
/// restarting it to remount a different workspace (ensureSandboxVm).
fn vm_dev_mount(name: &str) -> Option<String> {
    let spec = home_dir()?
        .join(SHARED_PROFILES_DIR)
        .join("vm")
        .join(name)
        .join("vm.json");
    let raw = std::fs::read_to_string(spec).ok()?;
    let parsed: serde_json::Value = serde_json::from_str(&raw).ok()?;
    parsed
        .get("devMount")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

fn default_agent_type() -> String {
    "claude-code".to_string()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentStartInput {
    /// VM to launch in; null → the canonical `appliance` VM.
    #[serde(default)]
    name: Option<String>,
    /// Adapter key — `claude-code` / `copilot` / `codex`. Passed straight to
    /// `agent start --type`; the CLI resolves + validates it.
    #[serde(rename = "type", default = "default_agent_type")]
    agent_type: String,
    /// Optional task prompt (interactive label / autonomous prompt).
    #[serde(default)]
    task: Option<String>,
    /// The pre-minted `agent-<uuid>` session id the observe tab attaches
    /// to. Pre-minting lets the desktop open the tab against a known id
    /// the moment the launch returns (the tmux session already exists).
    session_id: String,
}

/// Launch a coding agent in the VM by shelling the bundled `appliance`
/// CLI: `agent start --vm <vm> --type <t> --session <id> --no-attach
/// [--task <t>] [--dir <devMount>]`. `--no-attach` records the agent +
/// spawns its detached `agent-<id>` tmux session WITHOUT the CLI's
/// interactive attach — the desktop attaches it itself as an agent tab.
/// Surfaces the CLI's stderr (e.g. "No Anthropic key configured") on
/// failure so the launcher can show it.
#[tauri::command]
async fn microvm_agent_start(app: AppHandle, input: AgentStartInput) -> Result<(), String> {
    let _work = switch::Work::SandboxStart.begin();
    let vm = vm_name(input.name);
    let session_id = input.session_id.trim().to_string();
    if session_id.is_empty() {
        return Err("a session id is required to launch an agent".to_string());
    }
    // Require a shared host workspace: the agent runs in /persist/workspace
    // and writes its `.appliance/agents.json` registry there. Pinning
    // `--dir` to the VM's existing mount also stops the CLI's
    // ensureSandboxVm from restarting the running VM to remount.
    let Some(dir) = vm_dev_mount(&vm) else {
        return Err(format!(
            "VM '{vm}' has no shared workspace folder — start it as a dev environment with a shared \
             folder before launching an agent."
        ));
    };
    let mut args: Vec<String> = vec![
        "agent".into(),
        "start".into(),
        "--vm".into(),
        vm.clone(),
        "--type".into(),
        input.agent_type,
        "--session".into(),
        session_id,
        "--no-attach".into(),
        "--dir".into(),
        dir,
    ];
    if let Some(task) = input
        .task
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        args.push("--task".into());
        args.push(task.to_string());
    }
    let mut sidecar = app
        .shell()
        .sidecar("appliance")
        .map_err(|e| format!("Bundled appliance CLI is unavailable: {e}"))?
        .args(args);
    // `agent start` can boot the VM itself (ensureSandboxVm) and stage
    // guest artifacts — same repo-built preference as run_microvm_up.
    if let Some(bin) = bundled_api_server_binary(&app) {
        sidecar = sidecar.env(
            "APPLIANCE_API_SERVER_BINARY",
            bin.to_string_lossy().to_string(),
        );
    }
    let (mut rx, _child) = sidecar
        .spawn()
        .map_err(|e| format!("failed to spawn appliance CLI: {e}"))?;
    let mut stderr_buf = String::new();
    let mut exit_code: Option<i32> = None;
    let mut spawn_error: Option<String> = None;
    while let Some(event) = rx.recv().await {
        match event {
            CommandEvent::Stderr(bytes) => {
                stderr_buf.push_str(&String::from_utf8_lossy(&bytes));
            }
            CommandEvent::Error(msg) => {
                spawn_error = Some(msg);
            }
            CommandEvent::Terminated(payload) => {
                exit_code = payload.code;
            }
            _ => {}
        }
    }
    if let Some(msg) = spawn_error {
        return Err(format!("appliance agent start error: {msg}"));
    }
    if exit_code != Some(0) {
        let tail = stderr_buf.trim();
        return Err(if tail.is_empty() {
            format!("appliance agent start exited with code {exit_code:?}")
        } else {
            tail.to_string()
        });
    }
    Ok(())
}

/// One agent as reported by `appliance agent list --json` — the registry
/// record plus a reconciled `live` flag. Re-emitted to the frontend so a
/// rehydrated agent tab can show its type/task/status.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentInfo {
    id: String,
    #[serde(rename = "type")]
    agent_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    task: Option<String>,
    status: String,
    session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    live: Option<bool>,
}

/// List the agents recorded for a VM's mounted project
/// (`.appliance/agents.json`), reconciled against live tmux sessions.
/// Shells `appliance agent list --json` with the CWD set to the VM's
/// mounted workspace (where the registry lives). Best-effort: an absent
/// registry / non-dev VM / parse hiccup yields an empty list rather than
/// an error, so rehydrate degrades to labelling agent tabs by their
/// `agent-` id alone.
#[tauri::command]
async fn microvm_agent_list(
    app: AppHandle,
    name: Option<String>,
) -> Result<Vec<AgentInfo>, String> {
    let vm = vm_name(name);
    let Some(dir) = vm_dev_mount(&vm) else {
        return Ok(Vec::new()); // no mounted project → no per-project registry
    };
    let sidecar = app
        .shell()
        .sidecar("appliance")
        .map_err(|e| format!("Bundled appliance CLI is unavailable: {e}"))?
        .current_dir(dir)
        .args([
            "agent".to_string(),
            "list".to_string(),
            "--json".to_string(),
        ]);
    let (mut rx, _child) = sidecar
        .spawn()
        .map_err(|e| format!("failed to spawn appliance CLI: {e}"))?;
    let mut stdout_buf = String::new();
    let mut exit_code: Option<i32> = None;
    while let Some(event) = rx.recv().await {
        match event {
            CommandEvent::Stdout(bytes) => stdout_buf.push_str(&String::from_utf8_lossy(&bytes)),
            CommandEvent::Terminated(payload) => exit_code = payload.code,
            _ => {}
        }
    }
    if exit_code != Some(0) {
        return Ok(Vec::new()); // tolerate a missing/empty registry
    }
    // `agent list --json` prints a (pretty) JSON array and nothing else;
    // parse from the first '[' and swallow any parse hiccup so a malformed
    // registry never breaks tab rehydrate.
    match stdout_buf.find('[') {
        Some(i) => Ok(serde_json::from_str(stdout_buf[i..].trim_end()).unwrap_or_default()),
        None => Ok(Vec::new()),
    }
}

/// Tear down a guest tmux session by id DIRECTLY, bypassing the agent
/// registry: `appliance-vm sessions kill <id> --name <vm>`. The agent's
/// session id IS the tmux session key (`agent-<uuid>`), so this reaches the
/// same session `appliance agent stop` would — without depending on the
/// `.appliance/agents.json` registry being readable / the row resolving.
/// Best-effort: killing an already-dead session is a harmless no-op.
async fn kill_guest_session(vm: &str, id: &str) {
    let Some(bin) = vm_binary() else { return };
    let bin = bin.to_string_lossy().to_string();
    let _ = run_status_command(&[&bin, "sessions", "kill", id, "--name", vm]).await;
}

/// Stop an agent by shelling `appliance agent stop <id>` with the CWD set
/// to the VM's mounted workspace (where the `.appliance/agents.json`
/// registry lives). The CLI kills the agent's tmux session and flips its
/// registry row to `exited`, so closing an agent tab leaves no stale
/// `running` record. Called as the agent-tab close path; best-effort, so
/// a non-dev VM / already-dead session yields Ok rather than surfacing an
/// error on tab close.
///
/// The guest tmux teardown MUST NOT depend on registry resolution (Quinn):
/// `appliance agent stop` only kills the session when it can read the
/// project registry AND `findAgent` locates the row — if the VM has no
/// shared workspace (no registry) or the row can't be resolved, the CLI
/// exits without killing and the session would leak. So we fall back to a
/// direct `sessions kill` whenever there's no mount, or the CLI stop exits
/// non-zero (which covers both "row not found, never killed" and "session
/// already gone" — the direct kill is idempotent either way).
#[tauri::command]
async fn microvm_agent_stop(
    app: AppHandle,
    name: Option<String>,
    id: String,
) -> Result<(), String> {
    let id = id.trim().to_string();
    if id.is_empty() {
        return Err("an agent id is required to stop an agent".to_string());
    }
    let vm = vm_name(name);
    let Some(dir) = vm_dev_mount(&vm) else {
        // No mounted project → the CLI can't resolve the registry row, so it
        // would never kill the session. Tear it down directly so it can't leak.
        kill_guest_session(&vm, &id).await;
        return Ok(());
    };
    let sidecar = app
        .shell()
        .sidecar("appliance")
        .map_err(|e| format!("Bundled appliance CLI is unavailable: {e}"))?
        .current_dir(dir)
        .args(["agent".to_string(), "stop".to_string(), id.clone()]);
    let (mut rx, _child) = sidecar
        .spawn()
        .map_err(|e| format!("failed to spawn appliance CLI: {e}"))?;
    // Drain to completion (so the kill + registry write finish). Capture the
    // exit code: `agent stop` exits non-zero both when the tmux session was
    // already gone (registry still flipped to `exited` — fine) AND when it
    // couldn't find the registry row at all (NO kill happened — leak). We
    // can't tell those apart from the code, so on ANY non-zero exit run the
    // direct kill as a belt-and-suspenders teardown.
    let mut exit_code: Option<i32> = None;
    while let Some(event) = rx.recv().await {
        if let CommandEvent::Terminated(payload) = event {
            exit_code = payload.code;
        }
    }
    if exit_code != Some(0) {
        kill_guest_session(&vm, &id).await;
    }
    Ok(())
}

// ============================================================
// Agent credential login (Phase 5, L3 / multi-agent G3 —
// docs/agent-login.md §4, docs/multi-agent-adapters.md §4).
//
// Lets a DESKTOP-only user authenticate a coding agent — claude-code (API key
// OR subscription OAuth "Sign in with Claude"), copilot (fine-grained GitHub
// PAT), codex (OpenAI API key) — without a terminal. Each agent's credential is
// stored host-side ONLY, in its OWN PER-PROVIDER store (so three agents never
// collide), and is NEVER sent to the VM: the egress broker injects it host-side
// on the outbound request (the VM holds at most an inert placeholder). This
// mirrors the CLI's host store (`packages/cli/src/utils/agent.ts`
// writeAgentKey(provider, value, kind) / parseStoredCred / readAgentKey): the
// SAME typed store item (`sh.appliance.agent`, account = the encoded provider)
// and the SAME kind-tagged JSON envelope
// `{"kind":"…","value":"…"}`, so the broker's `print-key --type <agent>` (run
// at inject time) reads it back unchanged.
//
// IMPORTANT: the envelope format + per-provider store keys MUST stay in sync
// with utils/agent.ts — a drift fails the broker CLOSED.
// ============================================================

/// Map an agent `--type` to its per-provider host cred-store key, mirroring the
/// CLI registry (utils/agent.ts adapters): claude-code→anthropic,
/// copilot→github-copilot, codex→openai. The provider is the Keychain account
/// in the host credential store. None for an unknown type (the caller errors
/// actionably).
fn provider_for_agent_type(agent_type: &str) -> Option<&'static str> {
    match agent_type {
        "claude-code" => Some("anthropic"),
        "copilot" => Some("github-copilot"),
        "codex" => Some("openai"),
        _ => None,
    }
}

/// Which credential kinds a provider's agent accepts — mirrors the CLI
/// adapters' `authModes`: anthropic = api-key|oauth, github-copilot = pat,
/// openai = api-key. The stored kind selects the broker auth mode per agent.
fn provider_accepts_kind(provider: &str, kind: &str) -> bool {
    match provider {
        "anthropic" => kind == "api-key" || kind == "oauth",
        "github-copilot" => kind == "pat",
        "openai" => kind == "api-key",
        _ => false,
    }
}

fn agent_store_key(provider: &str) -> Result<StoreKey, String> {
    StoreKey::agent(encode_identifier(provider)).map_err(|error| error.to_string())
}

/// Whether a host credential is stored, and (best-effort) its kind. Never
/// carries the secret value. Serialized to the frontend's `AgentAuthStatus`.
#[derive(Serialize)]
struct AgentAuthStatus {
    configured: bool,
    /// `api-key` | `oauth` | `pat` when the typed envelope is valid; null when
    /// nothing is stored. A malformed envelope is fail-closed as unconfigured.
    kind: Option<String>,
}

#[derive(Serialize)]
struct AgentCredentialEnvelope<'a> {
    kind: &'a str,
    value: &'a str,
}

fn store_agent_cred_envelope(provider: &str, envelope: &str) -> Result<(), String> {
    desktop_credential_store()
        .put(&agent_store_key(provider)?, envelope.as_bytes())
        .map_err(|error| error.to_string())
}

/// Store an agent credential host-side under `agent_type`'s provider store,
/// tagged by `kind` (L3 + multi-agent). Builds the SAME `{"kind","value"}`
/// envelope the CLI's writeAgentKey writes, so the broker's `print-key` reads it
/// back. The credential is written ONLY to the host store — NEVER sent to the
/// VM. NEVER logs the value.
#[tauri::command]
async fn microvm_agent_login(
    agent_type: String,
    kind: String,
    value: String,
) -> Result<(), String> {
    let agent_type = agent_type.trim();
    let Some(provider) = provider_for_agent_type(agent_type) else {
        return Err(format!("unknown agent type '{agent_type}'"));
    };
    let kind = kind.trim();
    if !provider_accepts_kind(provider, kind) {
        return Err(format!(
            "credential kind '{kind}' is not valid for agent '{agent_type}'"
        ));
    }
    let value = value.trim();
    if value.is_empty() {
        return Err(format!("refusing to store an empty {provider} credential"));
    }
    // Copilot PAT hard guard (defense-in-depth, mirrors the CLI's
    // validateCopilotPat — docs/multi-agent-adapters.md §4/§7): a host-keyed PAT
    // is injected on ALL guest→api.github.com traffic, so it MUST be a
    // fine-grained `github_pat_` token (scoped to Copilot Requests), never a
    // classic `ghp_` token that carries the user's full account scope.
    if kind == "pat" {
        if value.starts_with("ghp_") {
            return Err(
                "classic ghp_ PAT rejected — use a fine-grained github_pat_ token scoped to Copilot Requests only."
                    .to_string(),
            );
        }
        if !value.starts_with("github_pat_") {
            return Err(
                "expected a fine-grained GitHub PAT starting with github_pat_.".to_string(),
            );
        }
    }
    // A struct fixes field order (`kind`, then `value`) so the bytes match the
    // shared TS/Rust golden vectors exactly.
    let envelope = serde_json::to_string(&AgentCredentialEnvelope { kind, value })
        .map_err(|error| format!("could not encode the agent credential: {error}"))?;
    store_agent_cred_envelope(provider, &envelope)
}

/// Parse ONLY the kind out of a stored envelope, mirroring parseStoredCred: a
/// legacy bare string is `api-key`; an
/// unparseable/truncated/empty-value envelope is `None` (→ not configured).
/// NEVER returns the secret value.
fn parse_cred_kind(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if s.starts_with('{') {
        let v: serde_json::Value = serde_json::from_str(s).ok()?;
        let kind = v.get("kind").and_then(|k| k.as_str())?;
        let value_ok = v
            .get("value")
            .and_then(|x| x.as_str())
            .is_some_and(|x| !x.trim().is_empty());
        if (kind == "api-key" || kind == "oauth" || kind == "pat") && value_ok {
            return Some(kind.to_string());
        }
        return None;
    }
    Some("api-key".to_string()) // legacy bare string → api-key
}

fn read_agent_cred_status(provider: &str) -> Result<AgentAuthStatus, String> {
    let raw = desktop_credential_store()
        .get(&agent_store_key(provider)?)
        .map_err(|error| error.to_string())?;
    let kind = raw
        .as_deref()
        .and_then(|raw| std::str::from_utf8(raw).ok())
        .and_then(parse_cred_kind);
    Ok(AgentAuthStatus {
        configured: kind.is_some(),
        kind,
    })
}

/// Report whether `agent_type`'s host credential is stored (+ best-effort
/// kind), for the desktop's per-agent "signed in" indicator. Never exposes the
/// secret.
#[tauri::command]
async fn microvm_agent_login_status(agent_type: String) -> Result<AgentAuthStatus, String> {
    let agent_type = agent_type.trim();
    let Some(provider) = provider_for_agent_type(agent_type) else {
        return Err(format!("unknown agent type '{agent_type}'"));
    };
    read_agent_cred_status(provider)
}

fn forget_agent_cred(provider: &str) -> Result<(), String> {
    desktop_credential_store()
        .delete(&agent_store_key(provider)?)
        .map_err(|error| error.to_string())
}

/// Forget `agent_type`'s stored host credential (the desktop "sign out").
#[tauri::command]
async fn microvm_agent_logout(agent_type: String) -> Result<(), String> {
    let agent_type = agent_type.trim();
    let Some(provider) = provider_for_agent_type(agent_type) else {
        return Err(format!("unknown agent type '{agent_type}'"));
    };
    forget_agent_cred(provider)
}

/// Is `claude` present + runnable on this HOST? "Sign in with Claude" runs
/// `claude setup-token` host-side (mirrors the CLI's hostHasClaude). The
/// launch PATH is pre-augmented with the user's bin dirs at startup
/// (ensure_user_paths_on_path), so a Homebrew / `~/.local/bin` `claude`
/// resolves the same as in the user's shell.
fn claude_probe_argv(platform: &str) -> Vec<&'static str> {
    if platform == "windows" {
        vec!["cmd.exe", "/C", "claude", "--version"]
    } else {
        vec!["claude", "--version"]
    }
}

#[tauri::command]
async fn microvm_agent_has_host_claude() -> bool {
    let argv = claude_probe_argv(host_platform());
    matches!(run_status_command(&argv).await, Ok((true, _, _)))
}

/// Best-effort: open Terminal.app running `claude setup-token` (macOS) so the
/// user can complete the browser sign-in and copy the one-year token to paste
/// back into the desktop. We do NOT capture the token here — `setup-token` is
/// a full-screen TUI that reveals it on-screen only (docs/agent-login.md §7).
#[cfg(target_os = "macos")]
async fn open_setup_token_terminal() -> Result<bool, String> {
    let (ok, _out, err) = run_status_command(&[
        "/usr/bin/osascript",
        "-e",
        "tell application \"Terminal\" to do script \"claude setup-token\"",
        "-e",
        "tell application \"Terminal\" to activate",
    ])
    .await?;
    if !ok {
        return Err(format!(
            "could not open Terminal to run `claude setup-token`: {}",
            err.trim()
        ));
    }
    Ok(true)
}

#[cfg(any(target_os = "windows", test))]
fn windows_setup_token_launcher(wt_available: bool) -> Vec<String> {
    let argv: &[&str] = if wt_available {
        // Owner runbook: verify this `wt.exe -- cmd /K ...` form on real
        // Windows hardware; CI only covers argv selection.
        &[
            "cmd.exe",
            "/C",
            "start",
            "",
            "wt.exe",
            "--",
            "cmd",
            "/K",
            "claude",
            "setup-token",
        ]
    } else {
        &[
            "cmd.exe",
            "/C",
            "start",
            "",
            "cmd",
            "/K",
            "claude",
            "setup-token",
        ]
    };
    argv.iter().map(|arg| (*arg).to_string()).collect()
}

/// Best-effort: prefer Windows Terminal, then fall back to a visible Command
/// Prompt that stays open after `claude setup-token` exits.
#[cfg(target_os = "windows")]
async fn open_setup_token_terminal() -> Result<bool, String> {
    let wt_available = matches!(
        run_status_command(&["cmd.exe", "/C", "where", "wt.exe"]).await,
        Ok((true, _, _))
    );
    let argv = windows_setup_token_launcher(wt_available);
    let refs: Vec<&str> = argv.iter().map(String::as_str).collect();
    let (ok, _, stderr) = run_status_command(&refs).await?;
    if ok {
        Ok(true)
    } else {
        Err(format!(
            "could not open a terminal to run `claude setup-token`: {}",
            stderr.trim()
        ))
    }
}

/// Linux keeps the manual command fallback until a desktop-terminal contract
/// is available across the supported window managers.
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
async fn open_setup_token_terminal() -> Result<bool, String> {
    Ok(false)
}

/// Launch `claude setup-token` in a visible host terminal (best-effort).
/// Resolves `false` where no auto-launch exists (the UI shows the manual
/// command). The token is captured via the desktop paste field, not here.
#[tauri::command]
async fn microvm_agent_run_setup_token() -> Result<bool, String> {
    open_setup_token_terminal().await
}

// ============================================================
// Build + deploy from a local source folder.
//
// Driven by the desktop's deploy wizard: pick a folder containing an
// appliance.json manifest, optionally override env/runtime params,
// then build the image with docker + push to the local cluster's
// registry. The actual api-server build + deploy calls run from the
// frontend using the existing SDK (it already holds the cluster's
// signed credentials, so we don't reimplement that in Rust).
// ============================================================

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ApplianceManifestInfo {
    /// Manifest type / format. Mirrors the JSON manifest's `manifest`
    /// field; informational only.
    #[serde(skip_serializing_if = "Option::is_none")]
    manifest: Option<String>,
    name: String,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    appliance_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    platform: Option<String>,
    /// Default env values from the manifest, surfaced so the wizard
    /// can prefill the env-var editor.
    #[serde(skip_serializing_if = "Option::is_none")]
    env: Option<serde_json::Value>,
    /// Path to the resolved manifest file (`<dir>/appliance.json`).
    manifest_path: String,
}

/// Probe a folder for an appliance manifest and return its parsed
/// contents. `appliance.json` is read directly. Programmatic .ts/.js
/// manifests are evaluated by spawning the bundled CLI sidecar with
/// `appliance manifest read --json`, which runs the manifest in its
/// QuickJS sandbox (see packages/cli/src/sandbox) and prints the
/// resolved object as a single JSON line on stdout. The CLI binary
/// is the same one shipped to end users, so the desktop and CLI
/// always see the manifest through the same sandbox.
#[tauri::command]
async fn read_appliance_manifest(
    app: AppHandle,
    path: String,
) -> Result<ApplianceManifestInfo, String> {
    let dir = PathBuf::from(&path);
    if !dir.is_dir() {
        return Err(format!("not a directory: {}", dir.display()));
    }

    let json_path = dir.join("appliance.json");
    if json_path.exists() {
        let raw = fs::read_to_string(&json_path).map_err(|e| format!("read manifest: {e}"))?;
        let value: serde_json::Value =
            serde_json::from_str(&raw).map_err(|e| format!("parse manifest: {e}"))?;
        return manifest_info_from_value(&value, &json_path);
    }

    // Probe for a programmatic manifest. First hit wins, matching the
    // CLI's resolution order so both surfaces pick the same file.
    let code_manifest = [
        "appliance.ts",
        "appliance.mts",
        "appliance.cts",
        "appliance.js",
        "appliance.mjs",
        "appliance.cjs",
    ]
    .iter()
    .map(|n| dir.join(n))
    .find(|p| p.exists());

    let Some(code_path) = code_manifest else {
        return Err(format!(
            "No appliance manifest found in {} (looked for appliance.json plus .ts/.mts/.cts/.js/.mjs/.cjs)",
            dir.display()
        ));
    };

    let value = evaluate_manifest_via_sidecar(&app, &code_path).await?;
    manifest_info_from_value(&value, &code_path)
}

/// Shape one manifest field-set into the wizard-facing struct. Shared
/// between the JSON fast path and the sandbox-evaluated path.
fn manifest_info_from_value(
    value: &serde_json::Value,
    file_path: &std::path::Path,
) -> Result<ApplianceManifestInfo, String> {
    let name = value
        .get("name")
        .and_then(|n| n.as_str())
        .ok_or_else(|| "manifest is missing 'name'".to_string())?
        .to_string();
    Ok(ApplianceManifestInfo {
        manifest: value
            .get("manifest")
            .and_then(|m| m.as_str())
            .map(String::from),
        name,
        appliance_type: value.get("type").and_then(|t| t.as_str()).map(String::from),
        port: value
            .get("port")
            .and_then(|p| p.as_u64())
            .and_then(|p| u16::try_from(p).ok()),
        platform: value
            .get("platform")
            .and_then(|p| p.as_str())
            .map(String::from),
        env: value.get("env").cloned(),
        manifest_path: file_path.to_string_lossy().to_string(),
    })
}

/// Spawn the bundled `appliance` CLI sidecar with the `manifest read`
/// subcommand. The CLI emits exactly one JSON line on stdout:
///
/// ```text
/// {ok: true, path, manifest}                       (success)
/// {ok: false, kind: 'runtime' | 'validation', error, path?}  (failure)
/// ```
///
/// We surface the failure as a plain string so the wizard can display
/// it next to the folder picker without any further unwrapping.
async fn evaluate_manifest_via_sidecar(
    app: &AppHandle,
    manifest_path: &std::path::Path,
) -> Result<serde_json::Value, String> {
    let sidecar = app
        .shell()
        .sidecar("appliance")
        .map_err(|e| format!(
            "Bundled appliance CLI is unavailable: {e}. Rebuild with `pnpm --filter @appliance.sh/desktop build` so the CLI binary lands in src-tauri/binaries/."
        ))?
        .args([
            "manifest".to_string(),
            "read".to_string(),
            manifest_path.to_string_lossy().to_string(),
        ]);

    let (mut rx, _child) = sidecar
        .spawn()
        .map_err(|e| format!("failed to spawn appliance CLI: {e}"))?;

    let mut stdout_buf = String::new();
    let mut stderr_buf = String::new();
    let mut exit_code: Option<i32> = None;
    let mut spawn_error: Option<String> = None;

    while let Some(event) = rx.recv().await {
        match event {
            CommandEvent::Stdout(bytes) => {
                stdout_buf.push_str(&String::from_utf8_lossy(&bytes));
            }
            CommandEvent::Stderr(bytes) => {
                stderr_buf.push_str(&String::from_utf8_lossy(&bytes));
            }
            CommandEvent::Error(msg) => {
                spawn_error = Some(msg);
            }
            CommandEvent::Terminated(payload) => {
                exit_code = payload.code;
            }
            _ => {}
        }
    }

    if let Some(msg) = spawn_error {
        return Err(format!("appliance CLI error: {msg}"));
    }

    // The CLI prints exactly one JSON object. Take the last non-empty
    // line so any incidental warnings on stdout don't break parsing.
    let last_json_line = stdout_buf
        .lines()
        .map(str::trim)
        .rfind(|l| !l.is_empty())
        .ok_or_else(|| {
            let stderr_tail = stderr_buf.trim();
            if stderr_tail.is_empty() {
                format!(
                    "appliance CLI produced no output (exit code {:?})",
                    exit_code
                )
            } else {
                format!("appliance CLI produced no output (stderr: {stderr_tail})")
            }
        })?;

    let parsed: serde_json::Value = serde_json::from_str(last_json_line)
        .map_err(|e| format!("appliance CLI output was not JSON: {e}: {last_json_line}"))?;

    let ok = parsed.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    if !ok {
        let err = parsed
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown error in manifest sandbox")
            .to_string();
        return Err(err);
    }

    parsed
        .get("manifest")
        .cloned()
        .ok_or_else(|| "appliance CLI did not return a manifest object".to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PackageAndUploadInput {
    /// Absolute path of the app folder (manifest + source — the same
    /// folder the wizard's folder picker returned).
    path: String,
    /// One-time upload URL minted by the api-server's `POST
    /// /api/v1/builds` (presigned S3 on cloud bases, token self-URL on
    /// Kubernetes bases). Authorization travels in the URL, so this
    /// command needs no api-server credentials of its own.
    upload_url: String,
    /// Skip Lambda zip-runtime prep for framework apps. The wizard
    /// passes true when the target base builds container images from
    /// source (mirrors the `lambdaPrep` decision in the CLI's
    /// deploy-core).
    #[serde(default)]
    no_lambda_prep: bool,
}

/// Package the picked app folder as a source zip and upload it to the
/// api-server, by driving the bundled `appliance` CLI sidecar
/// (`appliance build --json --upload-url …`). The CLI owns packaging
/// (resolved manifest + project tree, .dockerignore honored), so the
/// wizard ships byte-identical artifacts to a terminal `appliance
/// deploy`; the upload itself is a raw PUT because the URL carries a
/// one-time token / S3 presignature. NDJSON progress is forwarded to
/// the frontend channel; the final `result` line resolves the call.
///
/// APPLIANCE_TRUST_MANIFEST=1: programmatic (.ts/.js) manifests
/// normally require an interactive trust prompt. In the wizard the
/// user explicitly picked this folder in a native dialog and clicked
/// Deploy after reviewing the evaluated manifest — that is the trust
/// gesture, and the sidecar has no TTY to re-ask on.
#[tauri::command]
async fn package_and_upload_build(
    app: AppHandle,
    input: PackageAndUploadInput,
    on_event: Channel<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let _work = switch::Work::Deploy.begin();
    let dir = PathBuf::from(&input.path);
    if !dir.is_dir() {
        return Err(format!("not a directory: {}", dir.display()));
    }

    let mut args: Vec<String> = vec![
        "build".into(),
        "--json".into(),
        "--upload-url".into(),
        input.upload_url.clone(),
    ];
    if input.no_lambda_prep {
        args.push("--no-lambda-prep".into());
    }

    let sidecar = app
        .shell()
        .sidecar("appliance")
        .map_err(|e| {
            format!(
                "Bundled appliance CLI is unavailable: {e}. Rebuild with `pnpm --filter @appliance.sh/desktop build` so the CLI binary lands in src-tauri/binaries/."
            )
        })?
        .args(&args)
        .current_dir(dir)
        .env("APPLIANCE_TRUST_MANIFEST", "1");

    let (mut rx, _child) = sidecar
        .spawn()
        .map_err(|e| format!("failed to spawn appliance CLI: {e}"))?;

    let mut final_result: Option<serde_json::Value> = None;
    let mut error: Option<String> = None;
    let mut exit_code: Option<i32> = None;

    while let Some(event) = rx.recv().await {
        match event {
            CommandEvent::Stdout(bytes) => {
                let line = String::from_utf8_lossy(&bytes);
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                match serde_json::from_str::<serde_json::Value>(trimmed) {
                    Ok(parsed) => match parsed.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                        "result" => final_result = parsed.get("result").cloned(),
                        "error" => {
                            error = parsed
                                .get("error")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string());
                        }
                        _ => {
                            let _ = on_event.send(parsed);
                        }
                    },
                    // A user `scripts.build` runs with inherited stdio,
                    // so its output isn't NDJSON — forward it as a log
                    // line instead of dropping it.
                    Err(_) => {
                        let _ = on_event.send(serde_json::json!({
                            "type": "log",
                            "stream": "stdout",
                            "message": trimmed,
                        }));
                    }
                }
            }
            CommandEvent::Stderr(bytes) => {
                let line = String::from_utf8_lossy(&bytes).trim().to_string();
                if !line.is_empty() {
                    let _ = on_event.send(serde_json::json!({
                        "type": "log",
                        "stream": "stderr",
                        "message": line,
                    }));
                }
            }
            CommandEvent::Error(msg) => error = Some(msg),
            CommandEvent::Terminated(payload) => exit_code = payload.code,
            _ => {}
        }
    }

    if let Some(msg) = error {
        return Err(msg);
    }
    match final_result {
        Some(result) => Ok(result),
        None => Err(format!(
            "appliance build exited with code {} before reporting a result",
            exit_code.map_or_else(|| "?".to_string(), |c| c.to_string())
        )),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeployToCloudInput {
    /// Project folder — the CLI's working directory. It holds the manifest
    /// the CLI builds the deployed zip from.
    path: String,
    /// CLI profile to authenticate with == the selected cluster's id. The
    /// desktop already mirrors every cluster into ~/.appliance/profiles.json
    /// keyed by id (secret Keychain-first on macOS), so `--profile <id>`
    /// resolves the same cloud + creds the app selected — no interactive login.
    profile: String,
    /// Target project name (first positional arg to `appliance deploy`).
    project: String,
    /// Target environment name (second positional arg).
    environment: String,
}

/// Drive a BYO **AWS / bundle** cloud deploy by shelling the bundled
/// `appliance` CLI — the SAME `app.shell().sidecar("appliance")` path
/// `local_helper_install` / `microvm_agent_start` use. An AWS base deploys
/// an uploaded manifest zip (not a container image), which the desktop can't
/// build itself; `appliance deploy` auto-builds `appliance.zip` from the
/// manifest and uploads it via the SDK's base-URL-agnostic presigned PUT, so
/// we delegate to it rather than re-authoring the build/upload host-side.
///
/// Runs headless: `deploy <project> <env> --profile <clusterId> --yes` with
/// the CWD set to the project folder, so there are no prompts and no prior
/// `appliance setup` needed. Auth is the mirrored profile — nothing sensitive
/// is passed on argv. The CLI's stdout/stderr stream back line-by-line as
/// `{type:"log", stream, message}` LocalLogEvents so the wizard renders a
/// live log pane; a non-zero exit resolves to Err with the stderr tail.
#[tauri::command]
async fn deploy_to_cloud(
    app: AppHandle,
    input: DeployToCloudInput,
    on_event: Channel<serde_json::Value>,
) -> Result<(), String> {
    let _work = switch::Work::Deploy.begin();
    let path = input.path.trim();
    let profile = input.profile.trim();
    let project = input.project.trim();
    let environment = input.environment.trim();
    if path.is_empty() {
        return Err("a project folder is required to deploy".to_string());
    }
    if profile.is_empty() {
        return Err("no cluster profile to deploy with — select a cloud cluster first".to_string());
    }
    if project.is_empty() || environment.is_empty() {
        return Err("both a project and an environment name are required to deploy".to_string());
    }

    let args: Vec<String> = vec![
        "deploy".into(),
        project.to_string(),
        environment.to_string(),
        "--profile".into(),
        profile.to_string(),
        "--yes".into(),
    ];

    // Echo the command (minus nothing sensitive — the profile is just an id)
    // so the log pane reads like a terminal.
    let _ = on_event.send(serde_json::json!({
        "type": "log",
        "stream": "meta",
        "message": format!("$ appliance deploy {project} {environment} --profile {profile} --yes"),
    }));

    let sidecar = app
        .shell()
        .sidecar("appliance")
        .map_err(|e| {
            format!(
                "Bundled appliance CLI is unavailable: {e}. Rebuild with `pnpm --filter @appliance.sh/desktop build` so the CLI binary lands in src-tauri/binaries/."
            )
        })?
        .current_dir(path)
        .args(&args);

    let (mut rx, _child) = sidecar
        .spawn()
        .map_err(|e| format!("failed to spawn appliance CLI: {e}"))?;

    // Keep a bounded tail of stderr so a non-zero exit surfaces an
    // actionable message rather than a bare code.
    let mut stderr_tail = String::new();
    let mut exit_code: Option<i32> = None;
    let mut spawn_error: Option<String> = None;

    while let Some(event) = rx.recv().await {
        match event {
            CommandEvent::Stdout(bytes) => forward_cli_output(&bytes, "stdout", &on_event),
            CommandEvent::Stderr(bytes) => {
                let text = String::from_utf8_lossy(&bytes);
                stderr_tail.push_str(&text);
                if stderr_tail.len() > 4096 {
                    let cut = stderr_tail.len() - 4096;
                    stderr_tail.drain(..cut);
                }
                forward_cli_output(&bytes, "stderr", &on_event);
            }
            CommandEvent::Error(msg) => spawn_error = Some(msg),
            CommandEvent::Terminated(payload) => exit_code = payload.code,
            _ => {}
        }
    }

    if let Some(msg) = spawn_error {
        return Err(format!("appliance deploy error: {msg}"));
    }
    if exit_code != Some(0) {
        let tail = stderr_tail.trim();
        return Err(if tail.is_empty() {
            format!("appliance deploy exited with code {exit_code:?}")
        } else {
            tail.to_string()
        });
    }
    Ok(())
}

/// Split a chunk of CLI output into lines and forward each non-empty one as a
/// `{type:"log", stream, message}` LocalLogEvent. The CLI's human-readable
/// output isn't NDJSON, and sidecar reads don't align to line boundaries, so
/// we split on '\n' (dropping a trailing CR) rather than parsing.
fn forward_cli_output(bytes: &[u8], stream: &str, on_event: &Channel<serde_json::Value>) {
    let text = String::from_utf8_lossy(bytes);
    for line in text.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.trim().is_empty() {
            continue;
        }
        let _ = on_event.send(serde_json::json!({
            "type": "log",
            "stream": stream,
            "message": line,
        }));
    }
}

fn join_platform_path(base: &str, suffix: &str, platform: &str) -> String {
    let separator = if platform == "windows" { '\\' } else { '/' };
    format!(
        "{}{}{}",
        base.trim_end_matches(['/', '\\']),
        separator,
        suffix
    )
}

/// Resolve both managed bin directories. They coincide on POSIX; on Windows
/// helper-installed tools use LOCALAPPDATA while the VM engine shared with the
/// CLI remains under HOME (falling back to USERPROFILE via `home_dir`).
fn managed_bin_dirs_for(
    platform: &str,
    home: Option<&str>,
    local_app_data: Option<&str>,
) -> Vec<String> {
    let mut dirs = Vec::new();
    if platform == "windows" {
        if let Some(local) = local_app_data {
            dirs.push(join_platform_path(local, r"Appliance\bin", platform));
        }
    }
    if let Some(home) = home {
        let suffix = if platform == "windows" {
            r".appliance\bin"
        } else {
            ".appliance/bin"
        };
        dirs.push(join_platform_path(home, suffix, platform));
    }
    dirs
}

fn ensure_managed_bins_on_path() {
    let home = home_dir().and_then(|path| path.into_os_string().into_string().ok());
    let local_app_data = std::env::var("LOCALAPPDATA").ok();
    let dirs = managed_bin_dirs_for(host_platform(), home.as_deref(), local_app_data.as_deref());
    prepend_to_path(&dirs);
}

fn windows_user_path_candidates(
    local_app_data: Option<&str>,
    app_data: Option<&str>,
    user_profile: Option<&str>,
    program_files: Option<&str>,
) -> Vec<String> {
    [
        local_app_data.map(|base| join_platform_path(base, r"Microsoft\WinGet\Links", "windows")),
        app_data.map(|base| join_platform_path(base, "npm", "windows")),
        user_profile.map(|base| join_platform_path(base, r"scoop\shims", "windows")),
        program_files
            .map(|base| join_platform_path(base, r"Docker\Docker\resources\bin", "windows")),
    ]
    .into_iter()
    .flatten()
    .collect()
}

fn existing_path_candidates(candidates: Vec<String>, is_dir: impl Fn(&str) -> bool) -> Vec<String> {
    candidates
        .into_iter()
        .filter(|candidate| is_dir(candidate))
        .collect()
}

/// macOS GUI apps (anything launched from Finder, the Dock, or
/// Spotlight) inherit a stripped-down PATH like
/// `/usr/bin:/bin:/usr/sbin:/sbin`. Tools the user installed via
/// Homebrew (`/opt/homebrew/bin` on Apple Silicon, `/usr/local/bin`
/// on Intel) or pip/cargo's `~/.local/bin` are nowhere to be found,
/// so `Command::new("docker")` returns ENOENT even when `which docker`
/// works fine in Terminal. The user's shell rc files (.zshrc /
/// .bashrc) are NOT sourced for GUI launches.
///
/// We pre-populate PATH with the canonical user-bin dirs so
/// downstream spawns of docker / kubectl / git / etc. resolve
/// the same binaries the user runs from their shell. Existence
/// filtering avoids littering PATH with non-existent entries.
fn ensure_user_paths_on_path() {
    let mut candidates: Vec<String> = Vec::new();

    if cfg!(target_os = "macos") {
        candidates.extend([
            // Homebrew on Apple Silicon.
            "/opt/homebrew/bin".to_string(),
            "/opt/homebrew/sbin".to_string(),
            // Homebrew on Intel + common manual installs.
            "/usr/local/bin".to_string(),
            "/usr/local/sbin".to_string(),
            // MacPorts.
            "/opt/local/bin".to_string(),
            "/opt/local/sbin".to_string(),
        ]);
    } else if cfg!(target_os = "linux") {
        candidates.extend([
            "/usr/local/bin".to_string(),
            "/usr/local/sbin".to_string(),
            "/snap/bin".to_string(),
            "/var/lib/flatpak/exports/bin".to_string(),
        ]);
    } else {
        candidates.extend(windows_user_path_candidates(
            std::env::var("LOCALAPPDATA").ok().as_deref(),
            std::env::var("APPDATA").ok().as_deref(),
            std::env::var("USERPROFILE").ok().as_deref(),
            std::env::var("ProgramFiles").ok().as_deref(),
        ));
    }

    if !cfg!(target_os = "windows") {
        if let Ok(home) = std::env::var("HOME") {
            candidates.push(join_platform_path(&home, ".local/bin", host_platform()));
            // cargo, mise, asdf shims; cheap to include since
            // prepend_to_path filters missing entries.
            candidates.push(join_platform_path(&home, ".cargo/bin", host_platform()));
            candidates.push(join_platform_path(
                &home,
                ".local/share/mise/shims",
                host_platform(),
            ));
            candidates.push(join_platform_path(&home, ".asdf/shims", host_platform()));
        }
    }

    let existing = existing_path_candidates(candidates, |candidate| {
        std::path::Path::new(candidate).is_dir()
    });
    prepend_to_path(&existing);
}

fn composed_path(current: &str, dirs: &[String], sep: char) -> String {
    let windows = sep == ';';
    let normalize = |entry: &str| {
        let entry = if windows {
            entry.trim_end_matches(['/', '\\'])
        } else {
            entry
        };
        if windows {
            entry.to_ascii_lowercase()
        } else {
            entry.to_string()
        }
    };
    let mut seen: std::collections::HashSet<String> = current.split(sep).map(&normalize).collect();

    let mut prefix = String::new();
    for dir in dirs {
        let normalized = normalize(dir);
        if dir.is_empty() || seen.contains(&normalized) {
            continue;
        }
        seen.insert(normalized);
        if !prefix.is_empty() {
            prefix.push(sep);
        }
        prefix.push_str(dir);
    }
    if prefix.is_empty() {
        return current.to_string();
    }
    if current.is_empty() {
        prefix
    } else {
        format!("{prefix}{sep}{current}")
    }
}

/// Prepend any dirs not already on PATH, preserving order. Idempotent.
fn prepend_to_path(dirs: &[String]) {
    if dirs.is_empty() {
        return;
    }
    let sep = if cfg!(target_os = "windows") {
        ';'
    } else {
        ':'
    };
    let current = std::env::var("PATH").unwrap_or_default();
    let next = composed_path(&current, dirs, sep);
    if next == current {
        return;
    }
    // Safety: set_var is unsafe in newer Rust because env mutation
    // races other threads. We call it once at startup before any
    // tokio runtime is up.
    unsafe { std::env::set_var("PATH", next) };
}

/// Optional identity only; raw tokens remain inside the shared native module.
#[tauri::command]
async fn able_account(action: String, switch_account: bool) -> Result<appliance_credhelper::able::Status, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // A sign-in waits for the browser. Only looking at the status is no work.
        let _work = (action != "status").then(|| switch::Work::SignIn.begin());
        use appliance_credhelper::able::{Account, Port};
        let account = Account::host().map_err(str::to_owned)?;
        match action.as_str() {
            "sign-in" => account.sign_in(Port::Desktop, switch_account),
            "status" => account.status(),
            "refresh" => account.refresh(),
            "sign-out" => account.sign_out(),
            _ => Err("Unknown account action"),
        }.map_err(str::to_owned)
    }).await.map_err(|_| "Account operation failed".to_string())?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // First of all: one desktop app at a time.
    #[cfg(target_os = "macos")]
    start::check();
    // Order matters: user paths are added first, then managed bins are
    // prepended so helpers win on PATH. `vm_binary()` independently prefers
    // its HOME-managed engine before consulting PATH.
    ensure_user_paths_on_path();
    ensure_managed_bins_on_path();
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init());

    // Self-update is a desktop-only capability: the updater plugin pulls
    // a signed bundle from the feed in tauri.conf.json and swaps the app
    // in place, and `process::relaunch` restarts into the new version.
    // Mobile targets have no equivalent (app-store managed), so gate
    // both plugins behind `#[cfg(desktop)]` to keep the mobile build
    // compiling. A build without the feature `updater` has neither.
    #[cfg(all(desktop, feature = "updater"))]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());

    #[allow(unused_mut)]
    let mut context = tauri::generate_context!();
    // For the menu and the window. The name in Info.plist is in Info.inside.plist.
    #[cfg(feature = "inside")]
    {
        context.package_info_mut().name = SHOWN_NAME.into();
        for window in &mut context.config_mut().app.windows {
            window.title = SHOWN_NAME.into();
        }
    }

    builder
        .setup(|app| {
            // It has no updater, so it only says that there is a newer version.
            #[cfg(all(target_os = "macos", feature = "inside"))]
            newer::look_each_day(app.package_info().version.to_string());
            // A private loopback rendezvous lets `appliance runtime open`
            // hand an already-resolved descriptor to this running process.
            // A stale registration is harmless: the CLI's bounded connect
            // fails and it opens the loopback URL in the browser instead.
            if let Err(error) = start_desktop_ipc(app.handle().clone()) {
                eprintln!("warn: desktop Runtime-open IPC unavailable: {error}");
            }
            // Adopt CLI-registered microVM clusters at launch —
            // `appliance vm up` may have run (for any VM) while the
            // desktop was closed, and the cluster switcher should
            // reflect each one without a visit to the Runtimes page.
            // Off the main thread: keychain + file IO, and launch
            // shouldn't block.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                // Reconcile legacy credentials with the platform's canonical
                // store before anything else reads shared profiles. On
                // Windows this imports, verifies, and scrubs under the
                // user-global migration lock.
                if let Err(e) = seed_desktop_profiles(&handle) {
                    eprintln!("warn: credential seed at launch failed: {e}");
                }
                let names = match microvm_list().await {
                    Ok(vms) => vms.into_iter().map(|v| v.name).collect::<Vec<_>>(),
                    Err(_) => vec![MICROVM_NAME.to_string()],
                };
                for name in names {
                    if let Err(e) = sync_microvm_cluster(&handle, &name) {
                        eprintln!("warn: microvm cluster sync at launch failed for '{name}': {e}");
                    }
                }
                // Registry is lifecycle truth after a desktop restart. `ps`
                // reconciles exited/missing supervisors, but deliberately
                // does not recreate app windows; only a user Open does that.
                let _ =
                    run_appliance_json(&handle, &["runtime".into(), "ps".into(), "--json".into()])
                        .await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(all(target_os = "macos", feature = "inside"))]
            switch::desktop_switch_state,
            #[cfg(all(target_os = "macos", feature = "inside"))]
            switch::desktop_switch_ask,
            #[cfg(all(target_os = "macos", feature = "inside"))]
            newer::newer_version,
            #[cfg(all(target_os = "macos", feature = "inside"))]
            newer::look_for_newer,
            #[cfg(all(target_os = "macos", feature = "inside"))]
            newer::open_download_page,
            #[cfg(unix)]
            local_names::local_name_request,
            #[cfg(unix)]
            local_names::local_name_stop,
            // ---- Workbench Package (W2) ----
            workbench_package::workbench_package,
            workbench_forget,
            workbench_list,
            workbench_open,
            workbench_read,
            workbench_create,
            workbench_update,
            // Inspection — read-only host snapshot commands (W3).
            inspection::inspection_refresh,
            inspection::inspection_read,
            able_account,
            host_platform,
            get_config,
            get_app_mode,
            set_app_mode,
            get_catalogue_cache,
            set_catalogue_cache,
            runtime_installed_list,
            runtime_install_bundle,
            runtime_entitlements_list,
            runtime_entitlements_suggestions,
            runtime_entitlements_revoke,
            runtime_uninstall_bundle,
            runtime_run_installed,
            runtime_stop_installed,
            runtime_open_descriptor,
            runtime_open_window,
            runtime_record_app_metric,
            add_cluster,
            check_can_add_cluster,
            select_cluster,
            remove_cluster,
            set_cluster_state_backend,
            list_aws_profiles,
            run_bootstrap,
            promote_state,
            demote_state,
            update_api_server,
            update_baseline,
            latest_api_server_version,
            teardown_cluster,
            local_helper_install,
            local_preflight,
            start_container_runtime,
            read_appliance_manifest,
            package_and_upload_build,
            deploy_to_cloud,
            bootstrap_in_cluster_api_server,
            microvm_list,
            microvm_status,
            microvm_heal_credentials,
            microvm_install,
            microvm_up,
            microvm_dev_up,
            microvm_cluster_up,
            microvm_update,
            microvm_dev_cleanup,
            microvm_agent_start,
            microvm_agent_list,
            microvm_agent_stop,
            microvm_agent_login,
            microvm_agent_login_status,
            microvm_agent_logout,
            microvm_agent_has_host_claude,
            microvm_agent_run_setup_token,
            microvm_stop,
            microvm_delete,
            microvm_egress_get,
            microvm_egress_wsl_mode,
            microvm_egress_default,
            microvm_egress_rule,
            microvm_egress_remove,
            microvm_egress_mitm,
            microvm_egress_reset,
            microvm_egress_log,
            microvm_egress_clear_log,
            microvm_creds_list,
            microvm_creds_add,
            microvm_creds_remove,
            microvm_creds_set,
            microvm_creds_forget,
            terminal_open,
            terminal_write,
            terminal_resize,
            terminal_close,
            terminal_sessions,
            terminal_kill_session
        ])
        .run(context)
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vm_login_examples() -> serde_json::Value {
        let raw = include_str!("../../../vm/testdata/vm-logins.json");
        serde_json::from_str(raw).unwrap()
    }

    #[test]
    fn a_vm_credential_belongs_to_the_vm_that_the_shared_examples_say() {
        let examples = vm_login_examples();
        let ports = examples["ports"].as_object().unwrap().iter();
        let ports: Vec<(String, u16)> = ports
            .map(|(name, port)| (name.clone(), port.as_u64().unwrap() as u16))
            .collect();
        let names = examples["names"].as_array().unwrap();
        for login in examples["logins"].as_array().unwrap() {
            let url = login["apiUrl"].as_str().unwrap();
            let owners = names
                .iter()
                .filter(|name| is_own_login(url, name.as_str().unwrap(), &ports))
                .cloned()
                .collect();
            assert_eq!(serde_json::Value::Array(owners), login["of"], "{url}");
        }
    }

    #[test]
    fn only_an_engine_with_the_same_bytes_is_left_alone() {
        let dir = std::env::temp_dir().join(format!("appliance-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let (ours, there) = (dir.join("ours"), dir.join("there"));
        let can = |path: &std::path::Path, mode: u32| {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
            }
            #[cfg(not(unix))]
            let _ = (path, mode);
        };
        let write = |path: &std::path::Path, text: &str| {
            std::fs::write(path, text).unwrap();
            can(path, 0o755);
        };
        write(&ours, "engine 2");
        assert!(!is_installed(&ours, &there), "none is there");
        assert!(!is_installed(&there, &there));
        for other in ["engine 1", "engine 20", ""] {
            write(&there, other);
            assert!(!is_installed(&ours, &there), "{other}");
        }
        write(&there, "engine 2");
        assert!(is_installed(&ours, &there));
        assert!(!is_installed(&dir, &dir), "folders");
        #[cfg(unix)]
        {
            can(&there, 0o644);
            assert!(!is_installed(&ours, &there), "nobody can run it");
            // What can't be read is not taken for the same.
            write(&there, "engine 1");
            can(&ours, 0o100);
            can(&there, 0o100);
            assert!(!is_installed(&ours, &there), "neither can be read");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// An engine from before a VM could have two systems. It writes down what
    /// it is asked, and deletes when asked in a way that it knows.
    #[cfg(unix)]
    #[test]
    fn an_older_engine_does_not_delete_what_the_question_left_out() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("appliance-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let bin = dir.join("appliance-vm");
        std::fs::write(
            &bin,
            r#"#!/bin/sh
echo "$*" >> "$0.log"
case "$3" in --*) echo "error: unexpected argument '${3%%=*}' found" >&2; exit 2 ;; esac
"#,
        )
        .unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let bin = bin.to_str().unwrap();
        let asked = || std::fs::read_to_string(dir.join("appliance-vm.log")).unwrap_or_default();

        let told = tauri::async_runtime::block_on(engine_can_tell(bin, "dev"));
        assert_eq!(told, Err(TOO_OLD_TO_TELL.to_string()));
        let two = tauri::async_runtime::block_on(delete_told(bin, "dev", "", true));
        assert_eq!(two, Err(TOO_OLD_TO_TELL.to_string()));
        assert_eq!(asked(), "delete dev --what\ndelete dev --told=\n");

        let one = tauri::async_runtime::block_on(delete_told(bin, "dev", "", false));
        assert_eq!(one, Ok(()));
        assert!(asked().ends_with("\ndelete dev\n"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A credential store that can refuse to read one key, or to write one.
    #[derive(Default)]
    struct TestStore {
        keys: std::cell::RefCell<BTreeMap<String, Vec<u8>>>,
        unreadable: std::cell::RefCell<Option<String>>,
        unwritable: Option<String>,
        /// Gives nothing back, but has it.
        forgets: bool,
        /// Has what was put, but says that it failed.
        fails_after_put: bool,
    }

    impl TestStore {
        fn with(keys: &[(&str, &str)]) -> Self {
            let store = Self::default();
            for (id, secret) in keys {
                let raw = serde_json::to_vec(&key("k", secret)).unwrap();
                store
                    .keys
                    .borrow_mut()
                    .insert(cluster_keychain_account(id), raw);
            }
            store
        }

        fn secrets(&self) -> BTreeMap<String, String> {
            let secret = |raw: &Vec<u8>| serde_json::from_slice::<ApiKey>(raw).unwrap().secret;
            self.keys
                .borrow()
                .iter()
                .map(|(name, raw)| (name.clone(), secret(raw)))
                .collect()
        }
    }

    impl CredentialStore for TestStore {
        fn get(&self, key: &StoreKey) -> Result<Option<Vec<u8>>, StoreError> {
            let name = key.canonical_name();
            if self.unreadable.borrow().as_ref() == Some(&name) {
                return Err(StoreError::Denied("no".into()));
            }
            if self.forgets {
                return Ok(None);
            }
            Ok(self.keys.borrow().get(&name).cloned())
        }

        fn put(&self, key: &StoreKey, value: &[u8]) -> Result<(), StoreError> {
            if self.unwritable == Some(key.canonical_name()) {
                return Err(StoreError::Denied("no".into()));
            }
            self.keys
                .borrow_mut()
                .insert(key.canonical_name(), value.to_vec());
            if self.fails_after_put {
                return Err(StoreError::Internal("no".into()));
            }
            Ok(())
        }

        fn delete(&self, key: &StoreKey) -> Result<(), StoreError> {
            self.keys.borrow_mut().remove(&key.canonical_name());
            Ok(())
        }
    }

    const VM: &str = "http://api.appliance.localhost:8081";
    const REMOTE: &str = "https://api.example.com";

    fn vm_key(key: &ApiKey, seen: serde_json::Value) -> NewVmKey<'_> {
        NewVmKey {
            api_url: VM,
            key,
            seen,
        }
    }

    /// What is saved for the default VM before a key is made. Null when that
    /// can't be read: no key is made then.
    fn seen_vm_logins(
        store: &TestStore,
        path: &std::path::Path,
        config: &PersistedConfig,
    ) -> serde_json::Value {
        let read = || {
            let shared = read_shared_profiles_from(path)?;
            let keys = keys_to_replace(store, config, &shared, MICROVM_NAME, &two_vms())?;
            saved_vm_logins(&shared, MICROVM_NAME, &keys)
        };
        read().unwrap_or_default()
    }

    fn two_vms() -> Vec<(String, u16)> {
        vec![("appliance".to_string(), 8081), ("dev".to_string(), 8082)]
    }

    fn config(records: &[(&str, &str)]) -> PersistedConfig {
        let clusters = records.iter().map(|(id, url)| Cluster {
            api_server_url: url.to_string(),
            ..test_cluster(id)
        });
        PersistedConfig {
            clusters: clusters.collect(),
            ..Default::default()
        }
    }

    fn shared(profiles: &[(&str, &str, Option<&str>)]) -> SharedProfilesFile {
        let entries = profiles.iter().map(|(id, url, managed)| {
            let entry = SharedProfileEntry {
                api_url: url.to_string(),
                key_id: "k".into(),
                secret: "s".into(),
                managed: managed.map(String::from),
                ..Default::default()
            };
            (id.to_string(), entry)
        });
        SharedProfilesFile {
            profiles: entries.collect(),
            ..Default::default()
        }
    }

    fn ids<'a>(keys: impl IntoIterator<Item = &'a String>) -> Vec<&'a str> {
        keys.into_iter().map(String::as_str).collect()
    }

    #[test]
    fn a_stored_credential_is_replaced_only_when_it_is_known_whose_it_is() {
        let store = TestStore::with(&[("microvm", "old")]);
        let (account, new) = ("cluster:microvm", key("n", "new"));
        assert!(matches!(
            put_key(&store, account, &new, false),
            Err(HostError::KeyOfNoLogin(_))
        ));
        put_key(&store, account, &key("k", "old"), false).unwrap();
        assert_eq!(store.secrets()[account], "old");
        put_key(&store, account, &new, true).unwrap();
        assert_eq!(store.secrets()[account], "new");
        put_key(&store, "cluster:first", &new, false).unwrap();

        // One that can't be read is neither replaced nor removed.
        *store.unreadable.borrow_mut() = Some(account.into());
        assert!(put_key(&store, account, &key("o", "other"), true).is_err());
        assert!(remove_key(&store, account).is_err());
        *store.unreadable.borrow_mut() = None;
        assert_eq!(store.secrets()[account], "new");
        store
            .keys
            .borrow_mut()
            .insert(account.into(), br#""sk_hidden""#.to_vec());
        for damaged in [
            put_key(&store, account, &new, true),
            remove_key(&store, account),
        ] {
            let error = damaged.err().unwrap().to_string();
            assert!(
                error.contains("damaged") && !error.contains("sk_hidden"),
                "{error}"
            );
        }
        assert_eq!(store.keys.borrow()[account], br#""sk_hidden""#);
    }

    #[test]
    fn a_deleted_vm_takes_only_its_own_credential_along() {
        let remove = |records: &[(&str, &str)], profiles: &[(&str, &str, Option<&str>)]| {
            let store = TestStore::with(&[("microvm", "a"), ("local", "b")]);
            let (mut config, mut shared) = (config(records), shared(profiles));
            let before: Vec<_> = vm_profile_ids(MICROVM_NAME)
                .iter()
                .filter_map(|id| {
                    vm_login_to_remove(&store, &config, &shared, MICROVM_NAME, id, &two_vms())
                })
                .collect();
            // The engine removes the profiles that are the VM's own.
            shared.profiles.retain(|_, entry| entry.api_url != VM);
            let removed = remove_vm_logins(&store, &mut config, &mut shared, before);
            let keys = store.secrets().into_keys().collect::<Vec<_>>();
            assert_eq!(
                config.clusters.len(),
                records.len() - removed.len().min(records.len())
            );
            (removed, keys)
        };
        let desktop = Some("desktop");
        let both = ["cluster:local".to_string(), "cluster:microvm".to_string()];
        assert_eq!(
            remove(&[("microvm", VM)], &[]),
            (vec!["microvm".into()], both[..1].to_vec())
        );
        let (removed, _) = remove(&[("microvm", VM)], &[("microvm", VM, None)]);
        assert_eq!(removed, ["microvm"]);
        for (record, profile) in [(VM, REMOTE), (REMOTE, VM), (REMOTE, REMOTE)] {
            let kept = remove(&[("microvm", record)], &[("microvm", profile, desktop)]);
            assert_eq!(kept, (vec![], both.to_vec()), "{record} {profile}");
        }
        // The other VM's, and a key that is of no login here.
        assert_eq!(
            remove(&[("microvm", &vm_api_url(8082))], &[]),
            (vec![], both.to_vec())
        );
        assert_eq!(remove(&[], &[]), (vec![], both.to_vec()));
    }

    #[test]
    fn a_credential_that_was_changed_or_cannot_be_read_stays() {
        let start = || {
            (
                TestStore::with(&[("microvm", "a")]),
                config(&[("microvm", VM)]),
            )
        };
        let find = |store: &TestStore, config: &PersistedConfig| {
            vm_login_to_remove(
                store,
                config,
                &shared(&[]),
                MICROVM_NAME,
                "microvm",
                &two_vms(),
            )
        };
        let (store, config) = start();
        *store.unreadable.borrow_mut() = Some("cluster:microvm".into());
        assert!(find(&store, &config).is_none());

        type Change = dyn Fn(&TestStore, &mut PersistedConfig, &mut SharedProfilesFile);
        let changes: [&Change; 4] = [
            &|store, _, _| put_key(store, "cluster:microvm", &key("n", "new"), true).unwrap(),
            &|store, _, _| *store.unreadable.borrow_mut() = Some("cluster:microvm".into()),
            &|_, config, _| config.clusters[0].api_server_url = REMOTE.into(),
            &|_, _, file| *file = shared(&[("microvm", REMOTE, None)]),
        ];
        for change in changes {
            let (store, mut config) = start();
            let login = find(&store, &config).unwrap();
            let mut file = shared(&[]);
            change(&store, &mut config, &mut file);
            let before = store.keys.borrow().clone();
            assert!(remove_vm_logins(&store, &mut config, &mut file, vec![login]).is_empty());
            assert_eq!(*store.keys.borrow(), before);
            assert_eq!(config.clusters.len(), 1);
        }
    }

    #[test]
    fn the_logins_of_a_gone_vm_are_removed_and_a_damaged_file_is_not_written() {
        let home = std::env::temp_dir().join(format!("appliance-{}", uuid::Uuid::new_v4()));
        let path = home.join(SHARED_PROFILES_DIR).join(SHARED_PROFILES_FILE);
        fs::create_dir_all(home.join(SHARED_PROFILES_DIR).join("vm")).unwrap();
        let login = |url: &str| serde_json::json!({ "apiUrl": url, "keyId": "k", "secret": "s" });
        let clean = |other: serde_json::Value| {
            let store = TestStore::with(&[("microvm", "a")]);
            let mut config = config(&[("microvm", VM)]);
            let file = serde_json::json!({
                "profiles": { "work": login(REMOTE), "microvm": login(VM), "other": other },
            });
            fs::write(&path, file.to_string()).unwrap();
            let before = fs::read(&path).unwrap();
            let removed = remove_logins_of_gone_vms(&store, &home, &mut config, &[]);
            let is_kept = fs::read(&path).unwrap() == before;
            let keys = store.keys.borrow().len();
            (removed.map(|r| r.0), is_kept, config.clusters.len(), keys)
        };

        let (removed, is_kept, records, keys) = clean(login(REMOTE));
        assert_eq!(removed.unwrap(), ["microvm"]);
        assert_eq!((is_kept, records, keys), (false, 0, 0));
        let file = read_shared_profiles_from(&path).unwrap();
        assert_eq!(ids(file.profiles.keys()), ["other", "work"]);

        let (removed, is_kept, records, keys) =
            clean(serde_json::json!({ "apiUrl": REMOTE, "keyId": "k" }));
        assert!(removed.is_err());
        assert_eq!((is_kept, records, keys), (true, 1, 1));
        fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn a_damaged_config_is_kept_and_the_shared_profiles_are_used() {
        let dir = std::env::temp_dir().join(format!("appliance-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(CONFIG_FILE);
        let mut profiles = shared(&[("work", REMOTE, None)]);
        profiles.active_profile = Some("work".into());
        let store = TestStore::with(&[]);
        let read = |file: Result<SharedProfilesFile, HostError>| {
            read_persisted_config_from(&store, &path, || file)
        };

        // Cut off, not text, and another type.
        let damaged: [&[u8]; 3] = [b"{\"clusters\": [", b"\xff\xfe", b"{\"clusters\": 1}"];
        for (index, raw) in damaged.iter().enumerate() {
            fs::write(&path, raw).unwrap();
            let config = read(Ok(profiles.clone())).unwrap();
            assert_eq!(config.selected_cluster_id.as_deref(), Some("work"));
            // The CLI's active profile stays.
            let mut file = profiles.clone();
            mirror_into(&mut file, &config, &[], |_| None);
            assert_eq!(file.active_profile.as_deref(), Some("work"));
            for (number, raw) in damaged.iter().enumerate().take(index + 1) {
                let kept = dir.join(format!("config.damaged-{}.json", number + 1));
                assert_eq!(fs::read(kept).unwrap(), *raw);
            }
        }
        let notice = config_notice().unwrap();
        assert!(notice.contains(&path.display().to_string()), "{notice}");
        assert!(notice.contains("config.damaged-3.json"), "{notice}");
        assert_eq!(read(Ok(shared(&[]))).unwrap().clusters.len(), 1);

        // Damaged profiles are not empty ones.
        fs::write(&path, "{}").unwrap();
        let error = read(Err(HostError::DamagedFile("p".into()))).err().unwrap();
        assert!(matches!(error, HostError::DamagedFile(_)));
        assert_eq!(fs::read(&path).unwrap(), b"{}");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Two processes find the same damaged config, and the other is first.
    #[test]
    fn a_config_that_another_process_repaired_is_not_set_aside() {
        let dir = std::env::temp_dir().join(format!("appliance-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(CONFIG_FILE);
        fs::write(&path, "{").unwrap();
        let other = lock_config_file(&path).unwrap();
        let reader = {
            let path = path.clone();
            std::thread::spawn(move || read_config_from(&path))
        };
        std::thread::sleep(Duration::from_millis(200));
        assert!(!reader.is_finished());
        set_aside(&path).unwrap();
        fs::write(
            &path,
            serde_json::to_vec(&config(&[("work", REMOTE)])).unwrap(),
        )
        .unwrap();
        drop(other);

        let read = reader.join().unwrap().unwrap();
        assert_eq!(read.clusters.len(), 1);
        assert_eq!(read_config_from(&path).unwrap().clusters.len(), 1);
        assert!(!dir.join("config.damaged-2.json").exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_config_is_not_written_through_a_link() {
        let dir = std::env::temp_dir().join(format!("appliance-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(CONFIG_FILE);
        // The temporary name that this file used to have.
        let guessed = path.with_extension("json.tmp");
        for link in [std::os::unix::fs::symlink, |from, to| {
            fs::hard_link(from, to)
        }] as [fn(PathBuf, PathBuf) -> std::io::Result<()>; 2]
        {
            let other = dir.join("other");
            fs::write(&other, "other").unwrap();
            link(other.clone(), guessed.clone()).unwrap();
            write_config_file(&path, &config(&[("work", REMOTE)])).unwrap();
            assert_eq!(fs::read_to_string(&other).unwrap(), "other");
            assert_eq!(read_config_from(&path).unwrap().clusters.len(), 1);
            fs::remove_file(&guessed).unwrap();
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn configs_of_many_writers_do_not_mix() {
        let dir = std::env::temp_dir().join(format!("appliance-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(CONFIG_FILE);
        std::thread::scope(|scope| {
            for writer in 1..=4 {
                let path = &path;
                scope.spawn(move || {
                    let ids: Vec<_> = (0..writer * 20).map(|n| n.to_string()).collect();
                    let clusters: Vec<_> = ids.iter().map(|id| (id.as_str(), REMOTE)).collect();
                    for _ in 0..10 {
                        write_config_file(path, &config(&clusters)).unwrap();
                        assert!(parse_config(path).unwrap().is_some());
                    }
                });
            }
        });
        let left = fs::read_dir(&dir).unwrap().count();
        assert_eq!(left, 2, "only the config and its lock");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_key_is_asked_for_only_when_it_can_be_saved() {
        let dir = std::env::temp_dir().join(format!("appliance-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(CONFIG_FILE);
        fs::write(&path, "{}").unwrap();
        let check = |store: &TestStore, path: &std::path::Path| {
            let checked = new_key::check_it_can_be_saved(store, &[path]);
            let left = store.keys.borrow().len();
            assert_eq!(fs::read_dir(&dir).unwrap().count(), 1, "only the config");
            (checked.is_ok(), left)
        };
        assert_eq!(check(&TestStore::with(&[("work", "a")]), &path), (true, 1));
        let forgets = TestStore {
            forgets: true,
            ..TestStore::default()
        };
        assert_eq!(check(&forgets, &path), (false, 0));
        let fails = TestStore {
            fails_after_put: true,
            ..TestStore::default()
        };
        assert_eq!(check(&fails, &path), (false, 0));
        assert_eq!(
            check(&TestStore::with(&[]), &dir.join("missing/a")),
            (false, 0)
        );
        assert_eq!(fs::read(&path).unwrap(), b"{}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_damaged_config_that_cannot_be_set_aside_is_an_error() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("appliance-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(CONFIG_FILE);
        fs::write(&path, "{").unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o500)).unwrap();
        let read = read_config_from(&path);
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(matches!(read, Err(HostError::DamagedFile(_))));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        assert_eq!(fs::read(&path).unwrap(), b"{");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_reason_names_the_damaged_files_and_no_secret() {
        let path = std::env::temp_dir().join(format!("profiles-{}.json", uuid::Uuid::new_v4()));
        fs::write(&path, r#"{"profiles":{"a":"s3cret"}}"#).unwrap();
        let read = read_shared_profiles_from(&path);
        fs::remove_file(&path).unwrap();
        let error = with_config_notice(Err(read.err().unwrap()), Some("Config kept".into()));
        let text = error.err().unwrap().to_string();
        assert!(text.contains(&path.display().to_string()), "{text}");
        assert!(text.ends_with(". Config kept"), "{text}");
        assert!(!text.contains("s3cret"), "{text}");
    }

    #[test]
    fn a_config_without_the_removed_vm_is_not_written() {
        let changed = |mut config: PersistedConfig| {
            let store = TestStore::with(&[]);
            let mut file = shared(&[("microvm", VM, None), ("work", REMOTE, None)]);
            let login = VmLogin {
                id: "microvm".into(),
                record: config.clusters.first().cloned(),
                profile: file.profiles.get("microvm").cloned(),
                key: None,
            };
            let changed = unregister_vm_logins(&store, &mut config, &mut file, vec![login]);
            assert_eq!(ids(file.profiles.keys()), ["work"]);
            (changed.profiles, changed.config)
        };
        assert_eq!(changed(PersistedConfig::default()), (true, false));
        assert_eq!(changed(config(&[("microvm", VM)])), (true, true));
    }

    #[test]
    fn only_a_credential_of_a_vm_is_removed_when_the_vm_is_gone() {
        let records = config(&[("microvm-gone", VM), ("microvm-far", REMOTE), ("uuid", VM)]);
        let file = shared(&[
            ("local", REMOTE, None),
            ("microvm", VM, None),
            ("microvm-far", VM, None),
        ]);
        let vms = vm_logins(&records, &file, &[]);
        assert_eq!(ids(vms.keys()), ["microvm", "microvm-gone"]);
        assert_eq!(ids(vms.values()), ["appliance", "gone"]);
        // Another VM has that port now.
        assert!(vm_logins(&config(&[("microvm-gone", VM)]), &shared(&[]), &two_vms()).is_empty());
    }

    #[test]
    fn mirroring_never_takes_a_credential_from_the_shared_profiles() {
        let mirror = |mut file: SharedProfilesFile, stored: Option<ApiKey>, removed: &[Cluster]| {
            let cfg = config(&[("a", REMOTE)]);
            mirror_into(&mut file, &cfg, removed, |_| stored.clone());
            file
        };
        let desktop = Some("desktop");
        // An entry of no cluster here stays, and so does one to another server.
        let file = mirror(
            shared(&[("a", VM, desktop), ("local", VM, desktop)]),
            Some(key("n", "new")),
            &[],
        );
        assert_eq!(ids(file.profiles.keys()), ["a", "local"]);
        assert_eq!(
            (&*file.profiles["a"].api_url, &*file.profiles["a"].secret),
            (VM, "s")
        );
        // The secret in the file stays when the store has none, or another one.
        for stored in [None, Some(key("n", "new"))] {
            let file = mirror(shared(&[("a", REMOTE, desktop)]), stored, &[]);
            assert_eq!(
                (&*file.profiles["a"].key_id, &*file.profiles["a"].secret),
                ("k", "s")
            );
        }
        let file = mirror(shared(&[]), Some(key("n", "new")), &[]);
        assert_eq!(file.profiles["a"].key_id, "n");

        // A removed cluster takes its copy along, and only that.
        let gone = |url: &str| Cluster {
            api_server_url: url.into(),
            ..test_cluster("b")
        };
        let left = |entry: (&str, &str, Option<&str>), url: &str| {
            mirror(shared(&[entry]), None, &[gone(url)])
                .profiles
                .contains_key("b")
        };
        assert!(!left(("b", REMOTE, desktop), REMOTE));
        assert!(left(("b", VM, desktop), REMOTE));
        assert!(left(("b", REMOTE, Some("cli")), REMOTE));
    }

    #[test]
    fn a_vm_gets_no_credential_while_another_one_has_its_port() {
        let twins = [("appliance".to_string(), 8081), ("twin".to_string(), 8081)];
        let error = check_vm_port("twin", 8081, &twins)
            .err()
            .unwrap()
            .to_string();
        assert!(
            error.starts_with("the VMs 'appliance' and 'twin' have the same port 8081"),
            "{error}"
        );
        check_vm_port("appliance", 8081, &two_vms()).unwrap();
        let own = (config(&[("microvm", VM)]), shared(&[("microvm", VM, None)]));
        check_vm_login(&own.0, &own.1, MICROVM_NAME, "microvm", &two_vms()).unwrap();
        let shared_port = check_vm_login(&own.0, &own.1, MICROVM_NAME, "microvm", &twins);
        assert!(matches!(shared_port, Err(HostError::SharedPort { .. })));
        // Either place can have a login to another server.
        for (record, profile) in [(VM, REMOTE), (REMOTE, VM)] {
            let (config, file) = (
                config(&[("microvm", record)]),
                shared(&[("microvm", profile, None)]),
            );
            let other = check_vm_login(&config, &file, MICROVM_NAME, "microvm", &two_vms());
            assert!(
                matches!(other, Err(HostError::OtherLogin(_))),
                "{record} {profile}"
            );
        }
    }

    #[test]
    fn the_first_start_token_goes_only_to_a_vm_that_is_running_and_ready() {
        let port = |running, ready| {
            port_of_ready_vm(
                &serde_json::json!({ "hostPort": 8081, "running": running, "clusterReady": ready }),
            )
        };
        assert_eq!(port(true, true), Some(8081));
        assert_eq!(port(true, false), None);
        assert_eq!(port(false, true), None);
        assert_eq!(
            port_of_ready_vm(&serde_json::json!({ "hostPort": 8081, "running": true })),
            None
        );
    }

    #[test]
    fn an_answer_without_a_credential_is_not_shown() {
        use std::io::{Read, Write};
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let mut request = listener.accept().unwrap().0;
            let _ = request.read(&mut [0; 4096]).unwrap();
            let answer = "HTTP/1.1 201 Created\r\nContent-Length: 11\r\nConnection: close\r\n\r\n\"sk_hidden\"";
            request.write_all(answer.as_bytes()).unwrap();
        });
        let error = tauri::async_runtime::block_on(mint_api_key_url(&url, "t", "Dev"))
            .err()
            .unwrap();
        server.join().unwrap();
        assert!(
            error.contains("no key") && !error.contains("sk_hidden"),
            "{error}"
        );
    }

    #[test]
    fn curl_sends_the_first_start_token() {
        use std::io::{BufRead, BufReader, Read, Write};
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let mut request = BufReader::new(listener.accept().unwrap().0);
            let mut head = Vec::new();
            loop {
                let mut line = String::new();
                request.read_line(&mut line).unwrap();
                if line.trim().is_empty() {
                    break;
                }
                head.push(line.trim().to_ascii_lowercase());
            }
            let mut body = vec![0; r#"{"name":"Dev"}"#.len()];
            request.read_exact(&mut body).unwrap();
            let key = r#"{"id":"k1","secret":"s1"}"#;
            let answer = format!(
                "HTTP/1.1 201 Created\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{key}",
                key.len()
            );
            request.get_mut().write_all(answer.as_bytes()).unwrap();
            (head, String::from_utf8(body).unwrap())
        });
        let key = tauri::async_runtime::block_on(mint_api_key_url(&url, "the-token", "Dev"));
        assert_eq!(
            key.map(|key| (key.id, key.secret)),
            Ok(("k1".into(), "s1".into()))
        );
        let (head, body) = server.join().unwrap();
        assert_eq!(head[0], "post /bootstrap/create-key http/1.1");
        assert!(
            head.contains(&"x-bootstrap-token: the-token".to_string()),
            "{head:?}"
        );
        assert!(
            head.contains(&"content-type: application/json".to_string()),
            "{head:?}"
        );
        assert_eq!(body, r#"{"name":"Dev"}"#);
    }

    #[cfg(unix)]
    #[test]
    fn the_first_start_token_is_not_an_argument_of_curl() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("appliance-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let curl = root.join("curl");
        let script = "#!/bin/sh\necho \"$@\" > \"$0.args\"\ntee \"$0.input\" >&2\nexit 22\n";
        fs::write(&curl, script).unwrap();
        fs::set_permissions(&curl, fs::Permissions::from_mode(0o755)).unwrap();
        let curl = curl.to_string_lossy();
        let made = mint_api_key_with(&curl, "http://vm", "the-token", "Dev");
        let error = tauri::async_runtime::block_on(made).err().unwrap();
        assert_eq!(error, "mint api key failed: the server refused the request");
        let args = fs::read_to_string(root.join("curl.args")).unwrap();
        // Only as the first argument does -q keep curl from reading a .curlrc.
        assert!(args.starts_with("-q "), "{args}");
        assert!(args.contains("http://vm/bootstrap/create-key"), "{args}");
        assert!(!args.contains("the-token"), "{args}");
        let input = fs::read_to_string(root.join("curl.input")).unwrap();
        assert_eq!(input, "X-Bootstrap-Token: the-token\n");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_vm_credential_is_saved_only_over_the_vms_own_login() {
        let root = std::env::temp_dir().join(format!("appliance-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("profiles.json");
        let new = key("new", "new-secret");
        let save = |store: &TestStore, config: &PersistedConfig| {
            let seen = seen_vm_logins(store, &path, config);
            save_vm_logins_to(
                store,
                &path,
                config,
                &two_vms(),
                MICROVM_NAME,
                &vm_key(&new, seen),
            )
        };
        let login = |url: &str| serde_json::json!({ "apiUrl": url, "keyId": "k", "secret": "s", "awsRegion": "r" });
        let remote = login(REMOTE);
        let none = config(&[]);

        for kept in [
            serde_json::json!({ "profiles": { "local": remote } }).to_string(),
            serde_json::json!({ "profiles": { "microvm": remote } }).to_string(),
            // A login to the other VM.
            serde_json::json!({ "profiles": { "local": login(&vm_api_url(8082)) } }).to_string(),
            r#"{ "profiles": { "prod": "#.to_string(),
        ] {
            fs::write(&path, &kept).unwrap();
            let store = TestStore::default();
            assert!(save(&store, &none).is_err(), "{kept}");
            assert_eq!(fs::read_to_string(&path).unwrap(), kept);
            assert!(store.keys.borrow().is_empty());
        }

        // The VM's own, with the port that it had before.
        let own = serde_json::json!({
            "profiles": { "local": login(&vm_api_url(9999)), "prod": remote },
        });
        fs::write(&path, own.to_string()).unwrap();
        // The desktop's record of it goes to another server.
        assert!(save(&TestStore::default(), &config(&[("microvm", REMOTE)])).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), own.to_string());
        save(&TestStore::default(), &config(&[("microvm", VM)])).unwrap();
        let file = read_shared_profiles_from(&path).unwrap();
        for id in ["local", "microvm"] {
            assert_eq!(file.profiles[id].api_url, VM);
            assert_eq!(file.profiles[id].key_id, "new");
        }
        assert_eq!(file.profiles["local"].aws_region.as_deref(), Some("r"));
        assert_eq!(file.profiles["prod"].api_url, REMOTE);

        // Another program saves a key for the VM while this one is made.
        let store = TestStore::default();
        let seen = seen_vm_logins(&store, &path, &none);
        let mut theirs = own.clone();
        theirs["profiles"]["local"]["keyId"] = "theirs".into();
        fs::write(&path, theirs.to_string()).unwrap();
        let late = save_vm_logins_to(
            &store,
            &path,
            &none,
            &two_vms(),
            MICROVM_NAME,
            &vm_key(&new, seen),
        );
        assert!(matches!(late, Err(HostError::ChangedLogin(_))));
        assert_eq!(fs::read_to_string(&path).unwrap(), theirs.to_string());
        fs::remove_dir_all(root).unwrap();
    }

    /// Where a login of the desktop has its key in the store of the OS.
    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn a_vm_credential_is_saved_to_all_places_or_to_none() {
        let root = std::env::temp_dir().join(format!("appliance-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("profiles.json");
        let desktop = Some("desktop");
        let own = shared(&[("local", VM, desktop), ("microvm", VM, desktop)]);
        write_shared_profiles_to(&path, &own).unwrap();
        let before = fs::read_to_string(&path).unwrap();
        let save = |store: &TestStore, path: &std::path::Path| {
            save_vm_logins_to(
                store,
                path,
                &config(&[]),
                &two_vms(),
                MICROVM_NAME,
                &vm_key(&key("n", "new"), seen_vm_logins(store, path, &config(&[]))),
            )
        };
        let both = [("local", "old"), ("microvm", "older")];

        // The second place can't be written, or not even read.
        let mut store = TestStore::with(&both);
        store.unwritable = Some("cluster:microvm".into());
        assert!(save(&store, &path).is_err());
        assert_eq!(store.secrets(), TestStore::with(&both).secrets());
        let store = TestStore::with(&both);
        *store.unreadable.borrow_mut() = Some("cluster:microvm".into());
        assert!(save(&store, &path).is_err());
        assert_eq!(store.secrets(), TestStore::with(&both).secrets());
        assert_eq!(fs::read_to_string(&path).unwrap(), before);

        // Nor can the shared profiles: a file is no folder.
        let store = TestStore::with(&[]);
        assert!(save(&store, &path.join("profiles.json")).is_err());
        assert!(store.keys.borrow().is_empty());

        // A stored key that no login here has.
        let one = shared(&[("local", VM, desktop)]);
        write_shared_profiles_to(&path, &one).unwrap();
        let store = TestStore::with(&both);
        assert!(
            matches!(save(&store, &path), Err(HostError::KeyOfNoLogin(id)) if id == "cluster:microvm")
        );
        assert_eq!(store.secrets(), TestStore::with(&both).secrets());

        write_shared_profiles_to(&path, &own).unwrap();
        save(&store, &path).unwrap();
        assert_eq!(
            store.secrets().into_values().collect::<Vec<_>>(),
            ["new", "new"]
        );
        let file = read_shared_profiles_from(&path).unwrap();
        assert!(file
            .profiles
            .values()
            .all(|p| p.secret.is_empty() && p.key_id == "n"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_saved_login_is_read_back_with_all_that_it_has() {
        let file = |url: &str, id: &str, secret: &str| -> SharedProfilesFile {
            let login = serde_json::json!({ "apiUrl": url, "keyId": id, "secret": secret });
            serde_json::from_value(serde_json::json!({ "profiles": { "local": login } })).unwrap()
        };
        let ids = ["local".to_string()];
        let saved = file(VM, "new", "s");
        assert!(has_same_logins(&file(VM, "new", "s"), &saved, &ids));
        for other in [
            file(REMOTE, "new", "s"),
            file(VM, "old", "s"),
            file(VM, "new", ""),
            SharedProfilesFile::default(),
        ] {
            assert!(!has_same_logins(&other, &saved, &ids));
        }
    }

    /// "credential" in the name: the Windows CI job runs only those tests.
    #[test]
    fn shared_profile_credentials_never_reach_a_file_others_have_open() {
        use std::io::Read as _;

        let root = std::env::temp_dir().join(format!("appliance-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("profiles.json");
        let file: SharedProfilesFile = serde_json::from_value(serde_json::json!({
            "version": 1,
            "activeProfile": "a",
            "profiles": { "a": { "apiUrl": "https://example.com", "keyId": "id", "secret": "top-secret" } },
        }))
        .unwrap();

        // The temporary name that this file used to have is easy to guess.
        let guessed = root.join("profiles.json.tmp");
        fs::write(&guessed, "").unwrap();
        let mut watcher = fs::File::open(&guessed).unwrap();
        write_shared_profiles_to(&path, &file).unwrap();
        let mut seen = String::new();
        watcher.read_to_string(&mut seen).unwrap();
        assert_eq!(seen, "");
        assert!(fs::read_to_string(&path).unwrap().contains("top-secret"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        drop(watcher);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn microvm_update_events_expose_phases_only() {
        assert_eq!(
            microvm_update_phase("  » shipping artifacts  "),
            Some("» shipping artifacts")
        );
        assert_eq!(microvm_update_phase("WARNING: dev trust override"), None);
        assert_eq!(microvm_update_phase("control plane updated: v1 → v2"), None);
    }

    fn wsl_output_fixture_bytes(name: &str) -> &'static [u8] {
        match name {
            "utf16le-bom.bin" => {
                include_bytes!("../../../vm/tests/fixtures/wsl-output/utf16le-bom.bin")
            }
            "utf16le-no-bom.bin" => {
                include_bytes!("../../../vm/tests/fixtures/wsl-output/utf16le-no-bom.bin")
            }
            "utf8.bin" => include_bytes!("../../../vm/tests/fixtures/wsl-output/utf8.bin"),
            "mixed-utf16le-utf8.bin" => {
                include_bytes!("../../../vm/tests/fixtures/wsl-output/mixed-utf16le-utf8.bin")
            }
            other => panic!("unknown WSL output fixture: {other}"),
        }
    }

    #[test]
    fn home_resolution_keeps_home_before_userprofile() {
        assert_eq!(
            home_dir_from_env(
                Some(r"C:\git-bash-home".into()),
                Some(r"C:\Users\Blake".into())
            ),
            Some(PathBuf::from(r"C:\git-bash-home"))
        );
    }

    #[test]
    fn windows_path_composition_uses_both_managed_bins_and_existing_user_bins() {
        let user_candidates = windows_user_path_candidates(
            Some(r"C:\Users\Blake\AppData\Local"),
            Some(r"C:\Users\Blake\AppData\Roaming"),
            Some(r"C:\Users\Blake"),
            Some(r"C:\Program Files"),
        );
        let existing = std::collections::HashSet::from([
            r"C:\Users\Blake\AppData\Local\Microsoft\WinGet\Links",
            r"C:\Users\Blake\AppData\Roaming\npm",
            r"C:\Users\Blake\scoop\shims",
            r"C:\Program Files\Docker\Docker\resources\bin",
        ]);
        let user_dirs =
            existing_path_candidates(user_candidates, |candidate| existing.contains(candidate));
        let with_user_dirs = composed_path(r"C:\Windows\System32", &user_dirs, ';');
        let managed_dirs = managed_bin_dirs_for(
            "windows",
            Some(r"C:\git-bash-home"),
            Some(r"C:\Users\Blake\AppData\Local"),
        );

        assert_eq!(
            composed_path(&with_user_dirs, &managed_dirs, ';'),
            concat!(
                r"C:\Users\Blake\AppData\Local\Appliance\bin;",
                r"C:\git-bash-home\.appliance\bin;",
                r"C:\Users\Blake\AppData\Local\Microsoft\WinGet\Links;",
                r"C:\Users\Blake\AppData\Roaming\npm;",
                r"C:\Users\Blake\scoop\shims;",
                r"C:\Program Files\Docker\Docker\resources\bin;",
                r"C:\Windows\System32"
            )
        );
    }

    #[test]
    fn claude_probe_uses_cmd_on_windows_for_pathext_resolution() {
        assert_eq!(
            claude_probe_argv("windows"),
            vec!["cmd.exe", "/C", "claude", "--version"]
        );
        assert_eq!(claude_probe_argv("linux"), vec!["claude", "--version"]);
    }

    #[test]
    fn windows_setup_token_launcher_depends_on_wt_probe() {
        assert_eq!(
            windows_setup_token_launcher(true),
            vec![
                "cmd.exe",
                "/C",
                "start",
                "",
                "wt.exe",
                "--",
                "cmd",
                "/K",
                "claude",
                "setup-token"
            ]
        );
        assert_eq!(
            windows_setup_token_launcher(false),
            vec![
                "cmd.exe",
                "/C",
                "start",
                "",
                "cmd",
                "/K",
                "claude",
                "setup-token"
            ]
        );
    }

    #[test]
    fn windows_path_dedupe_ignores_case_and_trailing_slashes() {
        assert_eq!(
            composed_path(
                r"C:\Tools\;C:\Windows\System32",
                &[r"c:\tools".into(), r"C:\TOOLS\\".into()],
                ';'
            ),
            r"C:\Tools\;C:\Windows\System32"
        );
    }

    #[test]
    fn wslconfig_reader_detects_shared_utf8_and_utf16le_fixtures() {
        for fixture in [
            include_bytes!("../../../vm/tests/fixtures/wslconfig-mirrored.ini").as_slice(),
            include_bytes!("../../../vm/tests/fixtures/wslconfig-mirrored-utf16le.ini").as_slice(),
        ] {
            assert!(wslconfig_uses_mirrored_networking(&decode_wslconfig(
                fixture
            )));
        }
    }

    #[test]
    fn decodes_every_shared_wsl_output_fixture() {
        let manifest: serde_json::Value = serde_json::from_str(include_str!(
            "../../../vm/tests/fixtures/wsl-output/expected.json"
        ))
        .expect("valid WSL output fixture manifest");
        for fixture in manifest["fixtures"].as_array().unwrap() {
            let bytes = wsl_output_fixture_bytes(fixture["file"].as_str().unwrap());
            assert_eq!(decode_wsl_text(bytes), fixture["decoded"]);
            assert_eq!(decode_wslconfig(bytes), fixture["decoded"]);
        }
    }

    #[test]
    fn credential_helper_argv_stays_an_array_across_desktop_vm_boundary() {
        let argv = vec![
            r"C:\Program Files\Appliance\appliance.exe".to_string(),
            "agent".to_string(),
            "print-key".to_string(),
            "--type".to_string(),
            "claude-code".to_string(),
        ];
        let transport = credential_helper_cli_arg(CredentialHelper::Argv(argv.clone()))
            .unwrap()
            .unwrap();
        assert_eq!(serde_json::from_str::<Vec<String>>(&transport).unwrap(), argv);

        let rule = CredentialRule {
            host: "api.anthropic.com".into(),
            capture: false,
            inject: true,
            header: "x-api-key".into(),
            helper: Some(CredentialHelper::Argv(argv.clone())),
        };
        let json = serde_json::to_value(rule).unwrap();
        assert_eq!(json["helper"], serde_json::json!(argv));
    }

    fn open_input(answer: serde_json::Value) -> RuntimeRunInstalledInput {
        serde_json::from_value(
            serde_json::json!({ "app": "journal", "target": "local", "answer": answer }),
        )
        .unwrap()
    }

    fn ended(exit_code: i32, stdout: &str, stderr: &str) -> CliOutput {
        CliOutput {
            exit_code: Some(exit_code),
            stdout: stdout.into(),
            stderr: stderr.into(),
        }
    }

    const QUESTION: &str = concat!(
        r#"{"question":"unknown-publisher","subject":{"target":"local","appId":"journal","#,
        r#""name":"Café \u0001\n\"/","version":"1.0.0","digest":"sha256:1","publisher":"Someone","#,
        r#""publisherKeyId":null,"signature":"unsigned","running":"sha256:0"},"#,
        r#""shown":{"license":"MIT","source":"file"}}"#,
        "\n"
    );

    #[test]
    fn opening_an_app_always_goes_through_the_checks_of_the_cli() {
        let (args, input) = runtime_open_command(&open_input(serde_json::Value::Null)).unwrap();
        assert_eq!(
            args,
            [
                "runtime",
                "open",
                "journal",
                "--target",
                "local",
                "--print",
                "--json-question"
            ]
        );
        assert_eq!(input, None);
    }

    #[test]
    fn an_answer_repeats_the_question_exactly_as_the_cli_wrote_it() {
        let shown = runtime_open_outcome("journal", &ended(2, QUESTION, "refused")).unwrap();
        assert_eq!(shown["question"]["shown"]["license"], "MIT");
        // The fields come back from the window in any order.
        let answer = serde_json::json!({ "remember": true, "subject": shown["question"]["subject"] });
        let (args, input) = runtime_open_command(&open_input(answer)).unwrap();
        assert_eq!(args.last().unwrap(), "--answer-stdin");
        let subject = QUESTION
            .strip_prefix(r#"{"question":"unknown-publisher","subject":"#)
            .and_then(|rest| rest.split_once(r#","shown""#))
            .unwrap()
            .0;
        assert_eq!(
            input.unwrap(),
            format!(r#"{{"subject":{subject},"remember":true}}"#)
        );
    }

    #[test]
    fn only_standard_output_alone_can_ask() {
        // An app can have any name, and an error quotes it.
        let refusal = format!("'x\n{QUESTION}' is blocked");
        for output in [
            ended(2, "", &refusal),
            ended(2, &format!("starting\n{QUESTION}"), &refusal),
            ended(2, &QUESTION.replace("unknown-publisher", "other"), &refusal),
        ] {
            assert_eq!(runtime_open_outcome("journal", &output), Err(refusal.clone()));
        }
        assert_eq!(
            runtime_open_outcome("journal", &ended(3, "", " ")),
            Err("appliance CLI exited with code 3".into())
        );
    }

    #[test]
    fn an_app_that_was_opened_has_a_local_page() {
        assert_eq!(
            runtime_open_outcome(
                "journal",
                &ended(0, "starting\nhttp://127.0.0.1:20421/notes\n", "a warning")
            ),
            Ok(serde_json::json!({ "appId": "journal", "urls": ["http://127.0.0.1:20421/notes"] }))
        );
        for stdout in [
            "",
            QUESTION,
            "https://example.org/",
            "http://127.0.0.1.example.org:80/",
        ] {
            assert!(runtime_open_outcome("journal", &ended(0, stdout, "")).is_err());
        }
    }

    #[test]
    fn app_window_identity_matches_the_desktop_contract() {
        assert_eq!(
            runtime_app_window_label("journal").unwrap(),
            "app-journal-c1875f78"
        );
        assert_eq!(
            runtime_app_window_label("Notes.Sync").unwrap(),
            "app-notes-sync-cdcfbd0f"
        );
        assert_ne!(
            runtime_app_window_label("a.b").unwrap(),
            runtime_app_window_label("a-b").unwrap()
        );
        #[cfg(not(feature = "inside"))]
        assert_eq!(runtime_app_window_title("Journal"), "Journal — Appliance");
        #[cfg(feature = "inside")]
        assert_eq!(
            runtime_app_window_title("Journal"),
            "Journal — Appliance Classic"
        );
    }

    fn app_window_descriptor(url: &str, host_port: u16) -> RuntimeAppWindowDescriptor {
        RuntimeAppWindowDescriptor {
            app_id: "journal".into(),
            target: "local".into(),
            name: "Journal".into(),
            version: "1.2.0".into(),
            license: "MIT".into(),
            ui: RuntimeAppWindowUi {
                kind: "web".into(),
                port: Some("web".into()),
                path: Some("/".into()),
            },
            state: "running".into(),
            exit_code: None,
            url: Some(url.into()),
            host_port: Some(host_port),
            egress_host_count: 2,
            open_metric: None,
        }
    }

    #[test]
    fn app_window_validation_rejects_non_loopback_urls() {
        assert!(validate_runtime_app_window(&app_window_descriptor(
            "http://localhost:20421/",
            20421
        ))
        .is_err());
    }

    #[test]
    fn app_window_validation_rejects_port_mismatch() {
        assert!(validate_runtime_app_window(&app_window_descriptor(
            "http://127.0.0.1:20422/",
            20421
        ))
        .is_err());
    }

    #[test]
    fn app_window_validation_rejects_credentials() {
        assert!(validate_runtime_app_window(&app_window_descriptor(
            "http://user:secret@127.0.0.1:20421/",
            20421
        ))
        .is_err());
    }

    #[test]
    fn app_window_navigation_is_limited_to_wrapper_and_published_origin() {
        assert!(runtime_app_navigation_allowed(
            &"tauri://localhost/index.html".parse().unwrap(),
            20421
        ));
        assert!(runtime_app_navigation_allowed(
            &"http://127.0.0.1:20421/next".parse().unwrap(),
            20421
        ));
        assert!(!runtime_app_navigation_allowed(
            &"http://127.0.0.1:20422/".parse().unwrap(),
            20421
        ));
        assert!(!runtime_app_navigation_allowed(
            &"https://example.com/".parse().unwrap(),
            20421
        ));
    }

    fn catalogue_cache_input(generation: u64, verified_at: &str) -> SetCatalogueCacheInput {
        SetCatalogueCacheInput {
            index_json: format!("index-{generation}"),
            signature_json: format!("signature-{generation}"),
            fetched_at: verified_at.to_string(),
            generation,
            verified_at: verified_at.to_string(),
        }
    }

    #[test]
    fn catalogue_cache_floors_are_write_monotonic() {
        let first = next_catalogue_cache(None, catalogue_cache_input(7, "2026-08-27T00:02:00Z"))
            .expect("first cache write");
        let later_generation_with_earlier_clock = next_catalogue_cache(
            Some(&first),
            catalogue_cache_input(8, "2026-08-27T00:01:00Z"),
        )
        .expect("later cache write");
        assert_eq!(later_generation_with_earlier_clock.highest_generation, 8);
        assert_eq!(
            later_generation_with_earlier_clock.max_seen_wall_clock,
            "2026-08-27T00:02:00Z"
        );
        assert!(next_catalogue_cache(
            Some(&later_generation_with_earlier_clock),
            catalogue_cache_input(7, "2026-08-27T00:03:00Z")
        )
        .is_err());
    }

    #[test]
    fn app_mode_round_trips_through_persisted_config() {
        let config = PersistedConfig {
            app_mode: Some(AppMode::User),
            ..Default::default()
        };
        let json = serde_json::to_string(&config).expect("serialize persisted config");
        assert!(json.contains("\"appMode\":\"user\""));
        let decoded: PersistedConfig =
            serde_json::from_str(&json).expect("deserialize persisted config");
        assert_eq!(decoded.app_mode, Some(AppMode::User));
    }

    #[test]
    fn existing_config_defaults_to_developer_but_fresh_install_prompts() {
        let configured = PersistedConfig {
            clusters: vec![test_cluster("existing")],
            ..Default::default()
        };
        assert_eq!(effective_app_mode(&configured), Some(AppMode::Developer));
        assert_eq!(effective_app_mode(&PersistedConfig::default()), None);
    }

    #[test]
    fn ingesting_shared_profiles_preserves_app_mode() {
        let mut shared = SharedProfilesFile {
            active_profile: Some("existing".to_string()),
            ..Default::default()
        };
        shared.profiles.insert(
            "existing".to_string(),
            SharedProfileEntry {
                api_url: "https://api.example.com".to_string(),
                key_id: "key-1".to_string(),
                ..Default::default()
            },
        );

        let ingested = build_ingested_config(&shared, Some(AppMode::User));
        assert_eq!(ingested.app_mode, Some(AppMode::User));
        assert_eq!(ingested.selected_cluster_id.as_deref(), Some("existing"));
        assert_eq!(ingested.clusters.len(), 1);
    }

    #[test]
    fn shared_profiles_preserve_the_non_secret_credential_store_hint() {
        let raw = r#"{
            "version": 1,
            "activeProfile": null,
            "profiles": {},
            "credentialStore": {
                "schema": "appliance.credential-store/v1",
                "profiles": {"dev profile": "conflict"}
            }
        }"#;
        let parsed: SharedProfilesFile = serde_json::from_str(raw).unwrap();
        let encoded = serde_json::to_value(parsed).unwrap();
        assert_eq!(
            encoded["credentialStore"]["profiles"]["dev profile"],
            "conflict"
        );
    }

    #[test]
    fn desktop_store_boundaries_encode_free_form_identifiers() {
        assert_eq!(
            cluster_store_key("cluster:dev profile")
                .unwrap()
                .canonical_name(),
            "cluster:dev%20profile"
        );
        assert_eq!(
            agent_store_key("provider/name").unwrap().canonical_name(),
            "agent:provider%2Fname"
        );
    }

    // ---- stage-1 credential seed (decide_seed) -------------------

    fn test_cluster(id: &str) -> Cluster {
        Cluster {
            id: id.to_string(),
            name: "Prod".to_string(),
            api_server_url: "https://api.example.com".to_string(),
            created_at: "2024-01-01T00:00:00Z".to_string(),
            state_backend_url: None,
            last_bootstrap_input: None,
            install_generation: None,
            cloud_formation_stack_name: None,
            aws_account_id: None,
            aws_region: None,
            synced_key_id: None,
        }
    }

    fn key(id: &str, secret: &str) -> ApiKey {
        ApiKey {
            id: id.to_string(),
            secret: secret.to_string(),
        }
    }

    #[test]
    fn seeds_keychain_only_secret_into_profiles() {
        // The core case: secret lives only in the keychain, no shared
        // entry yet. It must be folded into profiles.json with the
        // cluster's metadata and a "desktop" surface marker.
        let cluster = test_cluster("prod");
        let k = key("key-1", "s3cr3t");
        match decide_seed(&cluster, Some(&k), None) {
            SeedDecision::Seed { cluster_id, entry } => {
                assert_eq!(cluster_id, "prod");
                assert_eq!(entry.key_id, "key-1");
                assert_eq!(entry.secret, "s3cr3t");
                assert_eq!(entry.api_url, "https://api.example.com");
                assert_eq!(entry.managed.as_deref(), Some("desktop"));
                assert_eq!(entry.name.as_deref(), Some("Prod"));
                assert_eq!(entry.created_at.as_deref(), Some("2024-01-01T00:00:00Z"));
            }
            other => panic!("expected Seed, got {other:?}"),
        }
    }

    #[test]
    fn does_not_overwrite_existing_authoritative_secret() {
        // profiles.json already holds a non-empty secret — it is the
        // source of truth and must NOT be clobbered by the keychain
        // (which may be a stale derived copy after a CLI re-key).
        let cluster = test_cluster("prod");
        let keychain = key("old-key", "stale");
        let existing = SharedProfileEntry {
            api_url: "https://api.example.com".to_string(),
            key_id: "new-key".to_string(),
            secret: "fresh".to_string(),
            managed: Some("cli".to_string()),
            ..Default::default()
        };
        assert_eq!(
            decide_seed(&cluster, Some(&keychain), Some(&existing)),
            SeedDecision::AlreadySeeded
        );
    }

    #[test]
    fn is_idempotent_on_already_seeded_entry() {
        // Re-running after a successful seed (keychain and shared agree)
        // is a no-op — guards against repeated writes on every launch.
        let cluster = test_cluster("prod");
        let k = key("key-1", "s3cr3t");
        let existing = SharedProfileEntry {
            api_url: "https://api.example.com".to_string(),
            key_id: "key-1".to_string(),
            secret: "s3cr3t".to_string(),
            managed: Some("desktop".to_string()),
            ..Default::default()
        };
        assert_eq!(
            decide_seed(&cluster, Some(&k), Some(&existing)),
            SeedDecision::AlreadySeeded
        );
    }

    #[test]
    fn seeds_when_shared_entry_has_empty_secret() {
        // mirror_to_shared_profiles' placeholder path could write an
        // entry with metadata but an empty secret. That is NOT
        // authoritative, so a keychain secret should still seed it —
        // and preserve the placeholder's metadata.
        let cluster = test_cluster("prod");
        let k = key("key-1", "s3cr3t");
        let existing = SharedProfileEntry {
            api_url: "https://api.example.com".to_string(),
            key_id: String::new(),
            secret: String::new(),
            name: Some("Renamed Prod".to_string()),
            managed: Some("desktop".to_string()),
            ..Default::default()
        };
        match decide_seed(&cluster, Some(&k), Some(&existing)) {
            SeedDecision::Seed { entry, .. } => {
                assert_eq!(entry.secret, "s3cr3t");
                assert_eq!(entry.key_id, "key-1");
                // Existing metadata wins over the cluster's copy.
                assert_eq!(entry.name.as_deref(), Some("Renamed Prod"));
            }
            other => panic!("expected Seed, got {other:?}"),
        }
    }

    #[test]
    fn a_credential_is_not_seeded_into_a_login_to_another_server() {
        // One without an address can be to any server.
        for api_url in ["https://other.example.com", ""] {
            let existing = SharedProfileEntry {
                api_url: api_url.to_string(),
                ..Default::default()
            };
            assert_eq!(
                decide_seed(
                    &test_cluster("prod"),
                    Some(&key("key-1", "s3cr3t")),
                    Some(&existing)
                ),
                SeedDecision::NothingToSeed
            );
        }
        let cluster = Cluster {
            api_server_url: String::new(),
            ..test_cluster("prod")
        };
        assert_eq!(
            decide_seed(&cluster, Some(&key("key-1", "s3cr3t")), None),
            SeedDecision::NothingToSeed
        );
    }

    #[test]
    fn a_secret_without_a_key_id_is_not_replaced() {
        let existing = SharedProfileEntry {
            api_url: "https://api.example.com".to_string(),
            secret: "only-copy".to_string(),
            ..Default::default()
        };
        assert_eq!(
            decide_seed(
                &test_cluster("prod"),
                Some(&key("key-1", "s3cr3t")),
                Some(&existing)
            ),
            SeedDecision::AlreadySeeded
        );
    }

    #[test]
    fn nothing_to_seed_without_keychain_secret() {
        // No keychain entry and no shared secret: don't fabricate an
        // empty profile. Leave the (meta-only or absent) state alone.
        let cluster = test_cluster("prod");
        assert_eq!(
            decide_seed(&cluster, None, None),
            SeedDecision::NothingToSeed
        );
    }

    // ---- Keychain-first secret placement (E4.4) ------------------

    #[test]
    fn macos_keeps_the_secret_out_of_the_shared_file() {
        // macOS: the Keychain is canonical, so the mirror writes an
        // empty secret into profiles.json (the CLI reads it back from
        // the Keychain). Never duplicate the secret to cleartext.
        assert_eq!(shared_secret_for_platform("s3cr3t".to_string(), true), "");
    }

    #[test]
    fn linux_writes_the_secret_through_to_the_file() {
        // Linux/cloud/CI keeps the owner-only file backend.
        assert_eq!(
            shared_secret_for_platform("s3cr3t".to_string(), false),
            "s3cr3t"
        );
    }

    #[test]
    fn windows_keeps_the_secret_out_of_the_shared_file() {
        assert_eq!(shared_secret_for_platform("s3cr3t".to_string(), true), "");
    }

    #[test]
    fn credential_vm_profiles_only_use_the_platform_store_when_the_cli_can_read_it() {
        assert_eq!(
            vm_profile_uses_os_store(Some("cli")),
            cfg!(windows),
            "macOS CLI-managed profiles stay file-backed"
        );
        assert_eq!(
            vm_profile_uses_os_store(Some("desktop")),
            cfg!(any(windows, target_os = "macos"))
        );
    }

    #[test]
    fn credential_profile_store_uses_the_effective_managed_value_for_first_mint() {
        let fresh_managed = effective_vm_profile_managed(None);
        assert_eq!(fresh_managed, "desktop");
        let fresh_uses_os_store = vm_profile_uses_os_store(Some(&fresh_managed));
        assert_eq!(
            fresh_uses_os_store,
            cfg!(any(windows, target_os = "macos")),
            "a fresh desktop-stamped profile uses the platform store where the CLI can read it"
        );
        assert_eq!(
            shared_secret_for_platform("s3cr3t".to_string(), fresh_uses_os_store),
            if cfg!(any(windows, target_os = "macos")) {
                ""
            } else {
                "s3cr3t"
            }
        );

        let cli_managed = effective_vm_profile_managed(Some("cli".to_string()));
        assert_eq!(cli_managed, "cli");
        assert_eq!(vm_profile_uses_os_store(Some(&cli_managed)), cfg!(windows));
    }

    #[test]
    fn desktop_agent_envelopes_match_the_shared_golden_vectors() {
        #[derive(Deserialize)]
        struct Vector {
            kind: String,
            value: String,
            encoded: String,
        }
        let vectors: Vec<Vector> = serde_json::from_str(include_str!(
            "../../../credential-store/testdata/envelope-vectors.json"
        ))
        .unwrap();
        for vector in vectors {
            assert_eq!(
                serde_json::to_string(&AgentCredentialEnvelope {
                    kind: &vector.kind,
                    value: &vector.value,
                })
                .unwrap()
                .as_bytes(),
                vector.encoded.as_bytes()
            );
        }
    }

    #[test]
    fn nothing_to_seed_on_blank_keychain_secret() {
        // A malformed/blank keychain payload must not produce an empty
        // authoritative secret — that's worse than leaving it unset.
        let cluster = test_cluster("prod");
        let blank = key("", "");
        assert_eq!(
            decide_seed(&cluster, Some(&blank), None),
            SeedDecision::NothingToSeed
        );
        let no_id = key("", "secret");
        assert_eq!(
            decide_seed(&cluster, Some(&no_id), None),
            SeedDecision::NothingToSeed
        );
    }

    // ---- microVM credential self-heal (decide_heal) --------------

    use std::time::Instant;

    #[test]
    fn heal_proceeds_on_first_failure() {
        // The core case: a dead key (matches the stored one), no prior
        // attempt — mint.
        let record = HealRecord::default();
        assert_eq!(
            decide_heal(
                &record,
                Instant::now(),
                Some("key-dead"),
                Some("key-dead"),
                None
            ),
            HealDecision::Proceed
        );
    }

    #[test]
    fn heal_proceeds_without_a_stored_key() {
        // Empty/absent profile entry (the VM-recreate case) — nothing
        // to compare, mint.
        let record = HealRecord::default();
        assert_eq!(
            decide_heal(&record, Instant::now(), Some("key-dead"), None, None),
            HealDecision::Proceed
        );
    }

    #[test]
    fn heal_adopts_an_existing_rekey_instead_of_minting() {
        // The CLI already re-minted (stored ≠ failed): sync, don't
        // mint — even while the cooldown from our own last mint is
        // still running.
        let record = HealRecord {
            in_flight: false,
            last_attempt: Some(Instant::now()),
            last_minted_key: Some("key-new".into()),
            last_clock_sync: None,
        };
        assert_eq!(
            decide_heal(
                &record,
                Instant::now(),
                Some("key-old"),
                Some("key-new"),
                None
            ),
            HealDecision::AlreadyRekeyed
        );
    }

    #[test]
    fn heal_skips_while_in_flight() {
        let record = HealRecord {
            in_flight: true,
            ..Default::default()
        };
        assert_eq!(
            decide_heal(&record, Instant::now(), Some("k"), Some("k"), None),
            HealDecision::Skip("heal already in flight")
        );
    }

    #[test]
    fn heal_skips_during_cooldown() {
        let record = HealRecord {
            in_flight: false,
            last_attempt: Some(Instant::now()),
            last_minted_key: None,
            last_clock_sync: None,
        };
        assert_eq!(
            decide_heal(&record, Instant::now(), Some("k"), Some("k"), None),
            HealDecision::Skip("cooldown")
        );
    }

    #[test]
    fn heal_refuses_when_its_own_minted_key_is_rejected() {
        // We minted key-new and the server rejected key-new: the 401
        // isn't credential-shaped (clock skew, digest, server bug) —
        // don't feed the key store.
        let now = Instant::now();
        let record = HealRecord {
            in_flight: false,
            // Past the 60s cooldown but inside the 10min re-mint guard.
            last_attempt: Some(now - Duration::from_secs(120)),
            last_minted_key: Some("key-new".into()),
            last_clock_sync: None,
        };
        assert_eq!(
            decide_heal(&record, now, Some("key-new"), Some("key-new"), None),
            HealDecision::Skip("freshly minted key still rejected — not credential-shaped")
        );
    }

    #[test]
    fn heal_proceeds_again_after_cooldown() {
        // A later, different dead key after the windows expire (e.g.
        // the VM was recreated twice) heals again.
        let now = Instant::now();
        let record = HealRecord {
            in_flight: false,
            last_attempt: Some(now - HEAL_REMINT_GUARD),
            last_minted_key: Some("key-a".into()),
            last_clock_sync: None,
        };
        assert_eq!(
            decide_heal(&record, now, Some("key-a"), Some("key-a"), None),
            HealDecision::Proceed
        );
    }

    // ---- cause-carrying servers (V3 distinguishable 401s) ---------

    #[test]
    fn heal_syncs_clock_on_clock_skew() {
        // The server said the timestamp is out of window: push the host
        // clock instead of minting a key that would fail the same way.
        let record = HealRecord::default();
        assert_eq!(
            decide_heal(
                &record,
                Instant::now(),
                Some("k"),
                Some("k"),
                Some("clock_skew")
            ),
            HealDecision::SyncClock
        );
    }

    #[test]
    fn clock_skew_banners_when_it_recurs_within_the_guard() {
        // First clock_skew → sync. A second one while the guard window
        // is still open means the sync didn't fix it (persistent skew or
        // a broken sync path) — banner, never an infinite sync loop.
        let now = Instant::now();
        let first = HealRecord::default();
        assert_eq!(
            decide_heal(&first, now, Some("k"), Some("k"), Some("clock_skew")),
            HealDecision::SyncClock
        );
        let synced = HealRecord {
            last_clock_sync: Some(now - Duration::from_secs(30)),
            ..Default::default()
        };
        assert_eq!(
            decide_heal(&synced, now, Some("k"), Some("k"), Some("clock_skew")),
            HealDecision::Skip("clock already synced recently — skew persists")
        );
    }

    #[test]
    fn clock_skew_syncs_again_after_the_guard_expires() {
        // A genuinely new skew episode (guest paused/slept again long
        // after the last fix) heals again once the window has passed.
        let now = Instant::now();
        let record = HealRecord {
            last_clock_sync: Some(now - HEAL_REMINT_GUARD),
            ..Default::default()
        };
        assert_eq!(
            decide_heal(&record, now, Some("k"), Some("k"), Some("clock_skew")),
            HealDecision::SyncClock
        );
    }

    #[test]
    fn a_prior_clock_sync_does_not_block_credential_heals() {
        // The clock guard is cause-scoped: a mint for a dead key must
        // proceed even seconds after a clock fix (and vice versa — the
        // SyncClock path never sets the mint cooldown).
        let now = Instant::now();
        let record = HealRecord {
            last_clock_sync: Some(now - Duration::from_secs(5)),
            ..Default::default()
        };
        assert_eq!(
            decide_heal(
                &record,
                now,
                Some("key-dead"),
                Some("key-dead"),
                Some("unknown_key")
            ),
            HealDecision::Proceed
        );
    }

    #[test]
    fn heal_refuses_non_credential_causes() {
        let record = HealRecord::default();
        for cause in ["digest_mismatch", "malformed_signature"] {
            assert_eq!(
                decide_heal(&record, Instant::now(), Some("k"), Some("k"), Some(cause)),
                HealDecision::Skip("server says the failure is not credential-shaped")
            );
        }
    }

    #[test]
    fn heal_mints_on_credential_shaped_causes() {
        let record = HealRecord::default();
        for cause in ["unknown_key", "signature_mismatch"] {
            assert_eq!(
                decide_heal(&record, Instant::now(), Some("k"), Some("k"), Some(cause)),
                HealDecision::Proceed
            );
        }
    }

    #[test]
    fn credential_shaped_cause_supersedes_the_remint_guard() {
        // A cause-carrying server rejected OUR freshly minted key as
        // unknown (e.g. the VM was recreated again right away): the
        // explicit cause replaces the blunt "same key ⇒ not
        // credential-shaped" heuristic, so we mint (cooldown permitting).
        let now = Instant::now();
        let record = HealRecord {
            in_flight: false,
            // Past the 60s cooldown but inside the 10min re-mint guard.
            last_attempt: Some(now - Duration::from_secs(120)),
            last_minted_key: Some("key-new".into()),
            last_clock_sync: None,
        };
        assert_eq!(
            decide_heal(
                &record,
                now,
                Some("key-new"),
                Some("key-new"),
                Some("unknown_key")
            ),
            HealDecision::Proceed
        );
        // …while a cause-less 401 on the same state keeps the guard.
        assert_eq!(
            decide_heal(&record, now, Some("key-new"), Some("key-new"), None),
            HealDecision::Skip("freshly minted key still rejected — not credential-shaped")
        );
    }

    #[test]
    fn unrecognized_causes_fall_back_to_cause_less_heuristics() {
        // Future cause values must not break old desktops: treat them
        // exactly like a cause-less server (guard + cooldown apply).
        let now = Instant::now();
        let record = HealRecord {
            in_flight: false,
            last_attempt: Some(now - Duration::from_secs(120)),
            last_minted_key: Some("key-new".into()),
            last_clock_sync: None,
        };
        assert_eq!(
            decide_heal(
                &record,
                now,
                Some("key-new"),
                Some("key-new"),
                Some("some_future_cause")
            ),
            HealDecision::Skip("freshly minted key still rejected — not credential-shaped")
        );
    }

    #[test]
    fn clock_skew_still_defers_to_an_in_flight_heal() {
        let record = HealRecord {
            in_flight: true,
            ..Default::default()
        };
        assert_eq!(
            decide_heal(
                &record,
                Instant::now(),
                Some("k"),
                Some("k"),
                Some("clock_skew")
            ),
            HealDecision::Skip("heal already in flight")
        );
    }
}
