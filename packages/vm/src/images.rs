use crate::alpine::Release;
use anyhow::{bail, Context, Result};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

/// Pinned guest image sets. An image set is a (kernel, initramfs) pair
/// booted directly — no firmware, no bootloader, no disk image to
/// download. Pinning by exact version keeps guest behavior reproducible;
/// bumping the pin is a deliberate code change, not a moving `latest`.
///
/// Phase 1 boots the stock Alpine `virt` netboot artifacts, which is
/// enough to prove the VMM end-to-end (kernel boot → init → console).
/// Phase 2 replaces the initramfs with our own (busybox + appliance
/// init: DHCP, mount data disk, exec k3s, vsock agent).
pub const DEFAULT_IMAGE: &str = "alpine-3.23.8";
/// Runtime pool image-set identity. It currently reuses the same pinned
/// Alpine kernel/initramfs bytes, but has a distinct name so Runtime
/// release pins can move independently from dev/cluster boot artifacts.
pub const RUNTIME_IMAGE: &str = "appliance-runtime-alpine-3.23.8";

/// The binaries whose dependencies `validate_runtime_dependency_closure`
/// follows again before media is built.
const RUNTIME_CLOSURE_ROOTS: &[&str] = &["socat", "containerd", "containerd-ctr", "runc"];

/// What a Runtime VM installs, without a network of its own. The Runtime boots
/// behind the fail-closed Netstack boundary, and Alpine's stock netboot apk
/// client does not send a classifiable SNI ClientHello, so its root filesystem
/// must not depend on guest egress. The host copies signed Alpine repositories
/// into the generated FAT media instead. `apk` verifies the indexes/packages
/// with the keys already pinned in the initramfs; the host bounds and sanitizes
/// the copy before embedding it.
#[derive(Debug, Default)]
pub struct RuntimePackages {
    /// For `/etc/apk/world`. On macOS the overlay has it already.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub world: &'static [&'static str],
    pub repositories: Vec<RuntimeApkRepository>,
}

#[derive(Debug)]
pub struct RuntimeApkRepository {
    pub name: String,
    pub index: PathBuf,
    pub packages: Vec<PathBuf>,
}

#[derive(Clone, Debug)]
struct ApkRecord {
    name: String,
    version: String,
    dependencies: Vec<String>,
    provides: Vec<String>,
    install_if: Vec<String>,
    provider_priority: u32,
    repository: usize,
}

struct ImageDef {
    name: &'static str,
    kernel_url_aarch64: &'static str,
    kernel_sha256_aarch64: &'static str,
    initramfs_url_aarch64: &'static str,
    initramfs_sha256_aarch64: &'static str,
    kernel_url_x86_64: &'static str,
    kernel_sha256_x86_64: &'static str,
    initramfs_url_x86_64: &'static str,
    initramfs_sha256_x86_64: &'static str,
}

// Sasha condition #3: the kernel + initramfs are UNAUTHENTICATED root-code
// downloads (they become the guest kernel) — higher privilege than the
// agent image. Alpine publishes these artifacts; the sha256 of each pinned
// netboot file is committed here and verified against the RAW network bytes
// before use, every boot (cache-hit included). Bumping the Alpine pin is a
// deliberate code change: new URLs + new digests, together.
const IMAGES: &[ImageDef] = &[ImageDef {
    name: DEFAULT_IMAGE,
    kernel_url_aarch64:
        "https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/aarch64/netboot-3.23.8/vmlinuz-virt",
    kernel_sha256_aarch64: "4ac63d06e6cf5820905ffa7741292cfbe90fb0cf1edba4c42e871f6daf699437",
    initramfs_url_aarch64:
        "https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/aarch64/netboot-3.23.8/initramfs-virt",
    initramfs_sha256_aarch64: "a497b544282f1e0558e03529ce99d515aabdf3cea06011fbbcc48604f482cacc",
    kernel_url_x86_64:
        "https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/x86_64/netboot-3.23.8/vmlinuz-virt",
    kernel_sha256_x86_64: "0c41150f2c75a1edf0456ffeb54880837fd9cba86cbf3a351c4a1c94b6ab7978",
    initramfs_url_x86_64:
        "https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/x86_64/netboot-3.23.8/initramfs-virt",
    initramfs_sha256_x86_64: "187258620253cac1400bf48cb6b8f8b70c4af59c6f8c637d0a27b5a4e899d369",
}, ImageDef {
    name: RUNTIME_IMAGE,
    kernel_url_aarch64:
        "https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/aarch64/netboot-3.23.8/vmlinuz-virt",
    kernel_sha256_aarch64: "4ac63d06e6cf5820905ffa7741292cfbe90fb0cf1edba4c42e871f6daf699437",
    initramfs_url_aarch64:
        "https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/aarch64/netboot-3.23.8/initramfs-virt",
    initramfs_sha256_aarch64: "a497b544282f1e0558e03529ce99d515aabdf3cea06011fbbcc48604f482cacc",
    kernel_url_x86_64:
        "https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/x86_64/netboot-3.23.8/vmlinuz-virt",
    kernel_sha256_x86_64: "0c41150f2c75a1edf0456ffeb54880837fd9cba86cbf3a351c4a1c94b6ab7978",
    initramfs_url_x86_64:
        "https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/x86_64/netboot-3.23.8/initramfs-virt",
    initramfs_sha256_x86_64: "187258620253cac1400bf48cb6b8f8b70c4af59c6f8c637d0a27b5a4e899d369",
}];

/// Prebuilt agent image (docs/fast-spin-up.md §2): Node ≥22 + the three
/// pinned agent CLIs baked into a read-only squashfs, built + hosted by the
/// project (a GitHub release asset) and attached read-only as the agent-only
/// VM's contractual 3rd virtio-blk (vdc); the control-plane disk is appended
/// after boot/agent/platform media and resolved by label. Mirrors `IMAGES`: a per-arch URL +
/// committed sha256, keyed on one version const. A pin bump is one
/// coordinated commit — this version + the two digests, alongside the
/// adapter `install.version` (CI asserts they match — §2.7).
pub const AGENT_IMAGE_VERSION: &str = "0.1.0";

// OWED-LIVE (owner/CI): the squashfs is produced by the
// `release-agent-image.yml` workflow; the per-arch sha256 below is the
// all-zero sentinel until CI first publishes `agent-image-v0.1.0` and the
// real digest is committed in the version-bump commit. Until then
// `ensure_agent_image()` fails verification, the attach is skipped, and the
// guest self-heals the CLIs via npm (the same path as before this work) —
// so agent-only VMs keep working while the artifact build is owed.
const AGENT_IMAGE_SHA256_AARCH64: &str =
    "0000000000000000000000000000000000000000000000000000000000000000";
const AGENT_IMAGE_SHA256_X86_64: &str =
    "0000000000000000000000000000000000000000000000000000000000000000";

/// The k3s release whose airgap-images tarball is preloaded into k3s VMs
/// so first boot imports its core images (registry:2 aside) locally
/// instead of pulling ~300 MB from docker.io through k3s's containerd.
/// MUST equal `guest::K3S_VERSION` — the tarball only matches the binary
/// it shipped with. A pins-equality test locks the two together so a
/// K3S_VERSION bump forces this version + both digests in one commit.
pub const K3S_AIRGAP_VERSION: &str = "v1.31.4+k3s1";

// Sasha condition #3: like k3s itself, the airgap tarball is an
// UNAUTHENTICATED download whose contents become cluster workloads —
// hash-pinned from the k3s-io release's sha256sum assets and verified
// before use, every boot (cache-hit included).
const K3S_AIRGAP_SHA256_ARM64: &str =
    "02694da4fb6831757f8d198dd5d9f11fcc435bce468426a56109b9d94a025877";
const K3S_AIRGAP_SHA256_AMD64: &str =
    "f7a94dc28b3a8da063a41360f480ace1de3040ffd9c9228283975c8dca74d3b7";

fn k3s_airgap_asset() -> Result<(&'static str, &'static str)> {
    // (release asset name, committed sha256) — k3s names these by the
    // k3s arch suffix (arm64/amd64), not the uname arch.
    match std::env::consts::ARCH {
        "aarch64" => Ok(("k3s-airgap-images-arm64.tar.zst", K3S_AIRGAP_SHA256_ARM64)),
        "x86_64" => Ok(("k3s-airgap-images-amd64.tar.zst", K3S_AIRGAP_SHA256_AMD64)),
        other => bail!("unsupported host architecture: {other}"),
    }
}

/// True when the pinned airgap tarball is already on disk — i.e. the
/// expensive first-run download is done. A cheap presence probe for the
/// boot path to decide whether to ANNOUNCE a download before starting
/// it; `ensure_k3s_airgap_images` still re-verifies the cached bytes.
pub fn k3s_airgap_images_cached() -> bool {
    k3s_airgap_asset()
        .map(|(asset, _)| {
            crate::guest::assets_dir()
                .join(format!("k3s-airgap-{K3S_AIRGAP_VERSION}-{asset}"))
                .is_file()
        })
        .unwrap_or(false)
}

/// Resolve (fetching + verifying on first use, re-verifying on every
/// cache hit) the pinned k3s airgap-images tarball for this arch —
/// `ensure_agent_image`'s pattern, cached under the shared guest-assets
/// dir next to the k3s binary it belongs to. Callers treat an `Err` as
/// "no preload": the guest then pulls from the network exactly as before.
pub fn ensure_k3s_airgap_images() -> Result<PathBuf> {
    let (asset, sha) = k3s_airgap_asset()?;
    let dir = crate::guest::assets_dir();
    fs::create_dir_all(&dir)?;
    // Version-keyed like `k3s-{K3S_VERSION}`: a pin bump fetches fresh
    // instead of failing verification against the old cached bytes.
    let dest = dir.join(format!("k3s-airgap-{K3S_AIRGAP_VERSION}-{asset}"));
    download_and_verify(
        &format!(
            "https://github.com/k3s-io/k3s/releases/download/{}/{asset}",
            K3S_AIRGAP_VERSION.replace('+', "%2B")
        ),
        &dest,
        sha,
    )?;
    Ok(dest)
}

pub struct GuestImage {
    pub kernel: PathBuf,
    pub initramfs: PathBuf,
}

fn cache_dir(image: &str) -> PathBuf {
    crate::store::vm_root().join("images").join(image)
}

/// Resolve (downloading on first use) the kernel + initramfs for an
/// image set. Downloads are atomic: stream to `.partial`, rename into
/// place — a killed download never leaves a truncated file at the
/// canonical name.
pub fn ensure_image(image: &str) -> Result<GuestImage> {
    let image = crate::alpine::image(image);
    let def = IMAGES
        .iter()
        .find(|d| d.name == image)
        .with_context(|| format!("unknown guest image '{image}' (known: {DEFAULT_IMAGE})"))?;

    let (kernel_url, kernel_sha, initramfs_url, initramfs_sha) = match std::env::consts::ARCH {
        "aarch64" => (
            def.kernel_url_aarch64,
            def.kernel_sha256_aarch64,
            def.initramfs_url_aarch64,
            def.initramfs_sha256_aarch64,
        ),
        "x86_64" => (
            def.kernel_url_x86_64,
            def.kernel_sha256_x86_64,
            def.initramfs_url_x86_64,
            def.initramfs_sha256_x86_64,
        ),
        other => bail!("unsupported host architecture: {other}"),
    };

    let dir = cache_dir(image);
    fs::create_dir_all(&dir)?;

    // Sasha #3: verify the RAW network bytes of the kernel against the
    // committed sha256 before use, every boot (cache-hit included). The
    // kernel is then NORMALIZED (zboot/gzip unwrap) into the boot image;
    // because normalization mutates the file, the verified raw download is
    // kept under a distinct name so the per-boot check sees the original
    // network bytes, not our derived output. The normalized `kernel` is a
    // deterministic function of the verified raw, re-derived only when
    // absent (the security-relevant surface is the unauthenticated
    // download, which is checked every boot).
    let kernel_raw = dir.join("kernel.raw");
    download_and_verify(kernel_url, &kernel_raw, kernel_sha)?;
    let kernel = dir.join("kernel");
    if !kernel.exists() {
        fs::copy(&kernel_raw, &kernel)?;
        normalize_kernel(&kernel)?;
    }

    // The initramfs is consumed as-is (never normalized), so the canonical
    // file IS the network artifact — verify it directly, every boot.
    let initramfs = dir.join("initramfs");
    download_and_verify(initramfs_url, &initramfs, initramfs_sha)?;

    Ok(GuestImage { kernel, initramfs })
}

fn runtime_arch() -> Result<&'static str> {
    match std::env::consts::ARCH {
        "aarch64" => Ok("aarch64"),
        "x86_64" => Ok("x86_64"),
        other => bail!("unsupported host architecture: {other}"),
    }
}

fn safe_apk_component(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.' | b'_'))
}

/// Download signed repository material atomically. Integrity is checked by
/// Alpine's `apk` inside the guest against its baked trust keys; the host's
/// job here is availability plus strict size/path bounds, not duplicating
/// apk-tools' signature implementation.
fn download_signed_apk_material(url: &str, dest: &Path, limit: u64) -> Result<()> {
    if dest.is_file() {
        let size = fs::metadata(dest)?.len();
        if size > 0 && size <= limit {
            return Ok(());
        }
        bail!(
            "cached Alpine repository material {} has invalid size {size}",
            dest.display()
        );
    }
    fs::create_dir_all(
        dest.parent()
            .context("Alpine repository destination has no parent")?,
    )?;
    let response = ureq::get(url)
        .call()
        .with_context(|| format!("GET {url}"))?;
    let mut reader = response.into_reader();
    let (partial, mut output) = Partial::create(dest)?;
    let mut buffer = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let read = reader
            .read(&mut buffer)
            .with_context(|| format!("download {url}"))?;
        if read == 0 {
            break;
        }
        total += read as u64;
        if total > limit {
            bail!("Alpine repository material exceeds {} bytes: {url}", limit);
        }
        output.write_all(&buffer[..read])?;
    }
    output.sync_all()?;
    if total == 0 {
        bail!("downloaded 0 bytes from {url}");
    }
    partial.put(output, dest)
}

fn parse_apkindex(index: &Path, repository: usize) -> Result<Vec<ApkRecord>> {
    let file = fs::File::open(index)?;
    // Signed APK indexes are concatenated gzip/tar members: signature,
    // description, then the actual index.
    let decoder = flate2::read::MultiGzDecoder::new(file);
    let mut archive = tar::Archive::new(decoder);
    // apk-tools prepends its signature member as a tiny tar segment. The
    // signed metadata that follows can sit after zero blocks, which tar's
    // default iterator treats as end-of-archive.
    archive.set_ignore_zeros(true);
    let mut body = String::new();
    for entry in archive.entries()? {
        let entry = entry?;
        if entry.path()?.file_name() == Some(std::ffi::OsStr::new("APKINDEX")) {
            entry
                .take(64 * 1024 * 1024 + 1)
                .read_to_string(&mut body)
                .context("read APKINDEX")?;
            break;
        }
    }
    if body.is_empty() || body.len() > 64 * 1024 * 1024 {
        bail!(
            "signed APKINDEX is missing or exceeds 64 MiB: {}",
            index.display()
        );
    }
    parse_apkindex_text(&body, repository)
}

fn parse_apkindex_text(body: &str, repository: usize) -> Result<Vec<ApkRecord>> {
    let mut records = Vec::new();
    for paragraph in body.split("\n\n") {
        let mut name = None;
        let mut version = None;
        let mut dependencies = Vec::new();
        let mut provides = Vec::new();
        let mut install_if = Vec::new();
        let mut provider_priority = 0;
        for line in paragraph.lines() {
            let Some((field, value)) = line.split_once(':') else {
                continue;
            };
            match field {
                "P" => name = Some(value.to_string()),
                "V" => version = Some(value.to_string()),
                "D" => dependencies.extend(value.split_whitespace().map(str::to_string)),
                "p" => provides.extend(value.split_whitespace().map(str::to_string)),
                "i" => install_if.extend(value.split_whitespace().map(str::to_string)),
                "k" => provider_priority = value.parse().context("parse APK provider priority")?,
                _ => {}
            }
        }
        let (Some(name), Some(version)) = (name, version) else {
            continue;
        };
        if !safe_apk_component(&name) || !safe_apk_component(&version) {
            bail!("unsafe package identity in signed APKINDEX: {name}-{version}");
        }
        records.push(ApkRecord {
            name,
            version,
            dependencies,
            provides,
            install_if,
            provider_priority,
            repository,
        });
    }
    Ok(records)
}

/// The packages of a release, by Alpine's own list. Only to tell a person what
/// is missing: `apk` checks the signature when it installs one.
#[cfg(any(windows, test))]
pub struct Packages(Vec<ApkRecord>);

#[cfg(any(windows, test))]
impl Packages {
    pub fn of(release: &Release) -> Result<Self> {
        let folder = crate::store::vm_root().join("images").join("package-lists").join(release.branch);
        let mut all = Vec::new();
        for (repository, name) in REPOSITORIES.iter().enumerate() {
            let list = folder.join(format!("{name}.tar.gz"));
            // Always today's.
            let _ = fs::remove_file(&list);
            let url = format!("https://dl-cdn.alpinelinux.org/alpine/{}/{name}/{}/{APK_INDEX}", release.branch, runtime_arch()?);
            download_signed_apk_material(&url, &list, 16 * 1024 * 1024)?;
            all.extend(parse_apkindex(&list, repository)?);
            let _ = fs::remove_file(&list);
        }
        Ok(Self(all))
    }

    #[cfg(test)]
    pub fn from_text(text: &str) -> Result<Self> {
        Ok(Self(parse_apkindex_text(text, 0)?))
    }

    /// Whether an entry of `/etc/apk/world` can be installed: a name, also one
    /// that another package provides, or a name with exactly this version.
    /// Other conditions are for a person to look at.
    pub fn has(&self, entry: &str) -> bool {
        match entry.split_once('=') {
            Some((name, version)) => self.0.iter().any(|package| package.name == name && package.version == version),
            None => self.0.iter().any(|package| {
                package.name == entry || package.provides.iter().any(|provided| dependency_name(provided) == Some(entry))
            }),
        }
    }
}

fn dependency_name(value: &str) -> Option<&str> {
    let value = value.trim();
    if value.is_empty() || value.starts_with('!') {
        return None;
    }
    let first = value.split('|').next()?;
    let end = first.find(['<', '>', '=', '~']).unwrap_or(first.len());
    Some(&first[..end])
}

fn provided_name(value: &str) -> &str {
    let end = value.find('=').unwrap_or(value.len());
    &value[..end]
}

fn validate_runtime_world_pins(selected: &[ApkRecord], world: &[&str]) -> Result<()> {
    for requirement in world {
        let Some((name, version)) = requirement.split_once(">=").or_else(|| requirement.split_once('=')) else {
            bail!("Runtime world entry has no version: {requirement}");
        };
        let record = selected
            .iter()
            .find(|record| record.name == name)
            .with_context(|| format!("pinned Runtime package is missing: {requirement}"))?;
        // A lowest version is for `apk` to compare.
        if !requirement.contains(">=") && record.version != version {
            bail!(
                "pinned Runtime package {name} requires {version}, signed index provides {}",
                record.version
            );
        }
    }
    Ok(())
}

/// Re-walk the selected package set itself, not the full repository index.
/// This catches a resolver/index mismatch before media is built: every named
/// or virtual dependency reachable from the runtime-critical binaries must
/// have its chosen provider copied onto the offline disk.
fn validate_runtime_dependency_closure(selected: &[ApkRecord], roots: &[&str]) -> Result<()> {
    let mut packages = BTreeMap::<String, usize>::new();
    let mut providers = BTreeMap::<String, usize>::new();
    for (index, record) in selected.iter().enumerate() {
        packages.insert(record.name.clone(), index);
        providers.insert(record.name.clone(), index);
        for provided in &record.provides {
            providers
                .entry(provided_name(provided).to_string())
                .and_modify(|existing| {
                    if record.provider_priority > selected[*existing].provider_priority {
                        *existing = index;
                    }
                })
                .or_insert(index);
        }
    }

    let mut pending = VecDeque::<usize>::new();
    for root in roots {
        pending.push_back(
            packages
                .get(*root)
                .copied()
                .with_context(|| format!("Runtime closure root is missing from pinned set: {root}"))?,
        );
    }
    let mut visited = BTreeSet::<usize>::new();
    while let Some(index) = pending.pop_front() {
        if !visited.insert(index) {
            continue;
        }
        let record = &selected[index];
        for requirement in &record.dependencies {
            let Some(name) = dependency_name(requirement) else {
                continue;
            };
            let provider = packages
                .get(name)
                .or_else(|| providers.get(name))
                .copied()
                .with_context(|| {
                    format!(
                        "pinned Runtime closure misses dependency '{requirement}' required by {}-{}",
                        record.name, record.version
                    )
                })?;
            pending.push_back(provider);
        }
    }
    Ok(())
}

/// The version of Appliance, which every release changes. That of this crate
/// stays the same.
fn appliance_version() -> &'static str {
    let package = include_str!("../../../package.json");
    package
        .lines()
        .find_map(|line| line.trim().strip_prefix("\"version\": \"")?.strip_suffix("\","))
        .expect("the version in package.json")
}

/// Names the downloaded copy. `appliance` brings the fixes of the day with each
/// release, also when nobody raised the list. The packages of a release that is
/// named exactly do not change, so that copy stays.
fn runtime_apk_cache_key(release: &Release, appliance: &str) -> String {
    let mut identity = format!("branch={}\n", release.branch);
    if release.runtime_world.iter().any(|entry| entry.contains(">=")) {
        identity = format!("appliance={appliance}\n{identity}");
    }
    for requirement in release.runtime_world {
        identity.push_str(requirement);
        identity.push('\n');
    }
    content_sha256_hex(identity.as_bytes())
}

fn resolve_runtime_packages(records: &[ApkRecord], world: &[&str]) -> Result<Vec<ApkRecord>> {
    let mut packages = BTreeMap::<String, usize>::new();
    let mut providers = BTreeMap::<String, usize>::new();
    for (index, record) in records.iter().enumerate() {
        packages.entry(record.name.clone()).or_insert(index);
        providers.entry(record.name.clone()).or_insert(index);
        for provided in &record.provides {
            providers
                .entry(provided_name(provided).to_string())
                .and_modify(|existing| {
                    if record.provider_priority > records[*existing].provider_priority {
                        *existing = index;
                    }
                })
                .or_insert(index);
        }
    }

    let mut pending: VecDeque<String> = world.iter().map(|name| (*name).to_string()).collect();
    let mut selected = BTreeSet::<usize>::new();
    loop {
        while let Some(requirement) = pending.pop_front() {
            let Some(name) = dependency_name(&requirement) else {
                continue;
            };
            let index = packages
                .get(name)
                .or_else(|| providers.get(name))
                .copied()
                .with_context(|| {
                    format!("Alpine Runtime repository cannot satisfy dependency '{name}'")
                })?;
            if !selected.insert(index) {
                continue;
            }
            if selected.len() > 512 {
                bail!("Alpine Runtime dependency closure exceeds 512 packages");
            }
            pending.extend(records[index].dependencies.iter().cloned());
        }

        // apk automatically installs packages whose `install_if` clauses
        // become true (notably *-openrc and ifupdown integration). Mirror
        // those too or apk will find them in the signed index but not on
        // the offline media.
        let mut activated = false;
        for (index, record) in records.iter().enumerate() {
            if selected.contains(&index) || record.install_if.is_empty() {
                continue;
            }
            let matches = record.install_if.iter().all(|requirement| {
                dependency_name(requirement)
                    .and_then(|name| packages.get(name).or_else(|| providers.get(name)))
                    .is_some_and(|provider| selected.contains(provider))
            });
            if matches {
                pending.push_back(record.name.clone());
                activated = true;
            }
        }
        if !activated {
            break;
        }
    }
    Ok(selected
        .into_iter()
        .map(|index| records[index].clone())
        .collect())
}

/// Mirror the Runtime world's complete signed dependency closure for the
/// guest's architecture. The resulting directories are copied onto the FAT
/// boot media and discovered by Alpine's `alpine_repo=auto`, avoiding
/// all guest bootstrap egress while preserving apk signature verification.
pub fn ensure_runtime_packages(release: &'static Release) -> Result<RuntimePackages> {
    let root = crate::store::vm_root()
        .join("images")
        .join("runtime-apks")
        .join(release.branch)
        .join(runtime_apk_cache_key(release, appliance_version()))
        .join(runtime_arch()?);
    let base = format!("https://dl-cdn.alpinelinux.org/alpine/{}", release.branch);
    let had_index = REPOSITORIES.iter().any(|name| root.join(name).join(APK_INDEX).is_file());
    let repositories = match mirror_repositories(&root, &base, release) {
        // An index from an earlier try that was cut off may name packages that
        // Alpine has replaced since.
        Err(error) if had_index => {
            eprintln!("starting again with a new Alpine package index: {error:#}");
            for name in REPOSITORIES {
                let index = root.join(name).join(APK_INDEX);
                if index.is_file() {
                    fs::remove_file(&index)?;
                }
            }
            mirror_repositories(&root, &base, release)?
        }
        result => result?,
    };
    Ok(RuntimePackages {
        world: release.runtime_world,
        repositories,
    })
}

const REPOSITORIES: [&str; 2] = ["main", "community"];
const APK_INDEX: &str = "APKINDEX.tar.gz";

fn mirror_repositories(root: &Path, base: &str, release: &Release) -> Result<Vec<RuntimeApkRepository>> {
    let arch = runtime_arch()?;
    let mut indexes = Vec::new();
    let mut records = Vec::new();
    for (repository, name) in REPOSITORIES.iter().enumerate() {
        let index = root.join(name).join(APK_INDEX);
        let url = format!("{base}/{name}/{arch}/{APK_INDEX}");
        download_signed_apk_material(&url, &index, 16 * 1024 * 1024)?;
        records.extend(parse_apkindex(&index, repository)?);
        indexes.push(index);
    }

    let selected = resolve_runtime_packages(&records, release.runtime_world)?;
    validate_runtime_world_pins(&selected, release.runtime_world)?;
    validate_runtime_dependency_closure(&selected, RUNTIME_CLOSURE_ROOTS)?;
    let mut output: Vec<RuntimeApkRepository> = REPOSITORIES
        .iter()
        .zip(indexes)
        .map(|(name, index)| RuntimeApkRepository {
            name: (*name).to_string(),
            index,
            packages: Vec::new(),
        })
        .collect();
    for package in selected {
        let filename = format!("{}-{}.apk", package.name, package.version);
        let repository = REPOSITORIES[package.repository];
        let destination = root.join(repository).join(&filename);
        let url = format!("{base}/{repository}/{arch}/{filename}");
        download_signed_apk_material(&url, &destination, 512 * 1024 * 1024)?;
        output[package.repository].packages.push(destination);
    }
    for repository in &mut output {
        repository.packages.sort();
    }
    Ok(output)
}

fn agent_assets_dir() -> PathBuf {
    crate::store::vm_root().join("images").join("agent-assets")
}

/// The committed sha256 for this host arch's prebuilt agent image.
pub fn agent_image_sha256() -> Result<&'static str> {
    match std::env::consts::ARCH {
        "aarch64" => Ok(AGENT_IMAGE_SHA256_AARCH64),
        "x86_64" => Ok(AGENT_IMAGE_SHA256_X86_64),
        other => bail!("unsupported host architecture: {other}"),
    }
}

fn agent_image_filename() -> Result<String> {
    let arch = match std::env::consts::ARCH {
        "aarch64" => "aarch64",
        "x86_64" => "x86_64",
        other => bail!("unsupported host architecture: {other}"),
    };
    Ok(format!("appliance-agents-{arch}-{AGENT_IMAGE_VERSION}.squashfs"))
}

fn agent_image_url() -> Result<String> {
    Ok(format!(
        "https://github.com/lab255/appliance.sh/releases/download/agent-image-v{AGENT_IMAGE_VERSION}/{}",
        agent_image_filename()?
    ))
}

/// Resolve (fetching + verifying on first use, re-verifying on every cache
/// hit) the prebuilt agent-image squashfs for this arch, returning the
/// verified on-disk path. The returned path is ALWAYS hash-verified against
/// the committed sha256, so a tampered/stale/wrong-hash artifact is never
/// handed back for attach (Quinn gap #3). The caller treats an `Err` as "no
/// image" and lets the guest self-heal the CLIs via npm.
pub fn ensure_agent_image() -> Result<PathBuf> {
    let dir = agent_assets_dir();
    fs::create_dir_all(&dir)?;
    let dest = dir.join(agent_image_filename()?);
    download_and_verify(&agent_image_url()?, &dest, agent_image_sha256()?)?;
    Ok(dest)
}

/// Re-verify an on-disk agent image against the committed sha256. Called
/// immediately before the device is attached (Quinn gap #3): the integrity
/// gate is load-bearing AT ATTACH TIME on the on-disk bytes, every boot —
/// not only right after a fresh download.
pub fn verify_agent_image(path: &Path) -> Result<()> {
    verify_sha256(path, agent_image_sha256()?)
}

/// Lowercase hex of a digest.
fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(s, "{b:02x}");
    }
    s
}

/// Hex sha256 of a small in-memory input (project identities, etc).
pub fn content_sha256_hex(bytes: &[u8]) -> String {
    hex(ring::digest::digest(&ring::digest::SHA256, bytes).as_ref())
}

/// Verify a file on disk matches `expected_hex` (sha256). Streams the file
/// so large artifacts (modloop ~130 MB) never load wholesale. The core of
/// the every-boot, cache-hit integrity check.
pub fn verify_sha256(path: &Path, expected_hex: &str) -> Result<()> {
    let mut file = fs::File::open(path).with_context(|| format!("open {}", path.display()))?;
    let mut ctx = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = std::io::Read::read(&mut file, &mut buf)?;
        if n == 0 {
            break;
        }
        ctx.update(&buf[..n]);
    }
    let got = hex(ctx.finish().as_ref());
    if got.eq_ignore_ascii_case(expected_hex) {
        Ok(())
    } else {
        bail!(
            "sha256 mismatch for {}: expected {expected_hex}, got {got}",
            path.display()
        );
    }
}

/// Download a URL to `dest` and verify its sha256, or — on a cache hit —
/// verify the EXISTING file. The integrity gate covers BOTH paths
/// (Quinn gap #3): a cached file that no longer matches the committed
/// digest is rejected, never silently trusted or used. Atomic on fresh
/// download: stream to `.partial` (hashing inline), verify, then rename
/// into place — a wrong-hash download never lands at the canonical name.
pub fn download_and_verify(url: &str, dest: &Path, expected_hex: &str) -> Result<()> {
    if dest.exists() {
        // Cache hit — verify the on-disk bytes EVERY time. A complete file at
        // the canonical name is never a partial download (the rename below is
        // atomic), so a mismatch here is corruption or tampering: refuse it
        // rather than re-fetch-and-trust. Remove the bad file to re-pull.
        return verify_sha256(dest, expected_hex).with_context(|| {
            format!(
                "cached artifact {} failed its integrity check (corrupt or tampered cache; \
                 remove it to re-fetch)",
                dest.display()
            )
        });
    }
    eprintln!("downloading {url}");
    let response = ureq::get(url).call().with_context(|| format!("GET {url}"))?;
    let mut reader = response.into_reader();
    let (partial, mut file) = Partial::create(dest)?;
    let mut ctx = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buf = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let n = std::io::Read::read(&mut reader, &mut buf).with_context(|| format!("download {url}"))?;
        if n == 0 {
            break;
        }
        ctx.update(&buf[..n]);
        std::io::Write::write_all(&mut file, &buf[..n])?;
        total += n as u64;
    }
    if total == 0 {
        bail!("downloaded 0 bytes from {url}");
    }
    let got = hex(ctx.finish().as_ref());
    if !got.eq_ignore_ascii_case(expected_hex) {
        bail!("sha256 mismatch for {url}: expected {expected_hex}, got {got}");
    }
    partial.put(file, dest)
}

/// A new file next to the one that it becomes when it is complete, so that two
/// programs never fill the same one. Removed when it is not put in place.
pub(crate) struct Partial(PathBuf);

/// A crash leaves such a file behind, and they can be large.
const OLD_PARTIAL: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

impl Partial {
    pub(crate) fn create(dest: &Path) -> Result<(Self, fs::File)> {
        let name = dest.file_name().context("a file to make has no name")?;
        let name = name.to_string_lossy();
        Self::remove_old(dest, &name);
        let mut number = 0;
        loop {
            let partial = format!("{name}.{}-{number}.partial", std::process::id());
            let path = dest.with_file_name(partial);
            let mut options = fs::OpenOptions::new();
            match options.read(true).write(true).create_new(true).open(&path) {
                Ok(file) => return Ok((Self(path), file)),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => number += 1,
                Err(e) => return Err(e).with_context(|| format!("create {}", path.display())),
            }
        }
    }

    pub(crate) fn put(self, file: fs::File, dest: &Path) -> Result<()> {
        drop(file);
        fs::rename(&self.0, dest).with_context(|| format!("write {}", dest.display()))
    }

    fn remove_old(dest: &Path, name: &str) {
        let siblings = dest.parent().and_then(|dir| fs::read_dir(dir).ok());
        for sibling in siblings.into_iter().flatten().flatten() {
            let found = sibling.file_name();
            let found = found.to_string_lossy();
            let age = || sibling.metadata().ok()?.modified().ok()?.elapsed().ok();
            if found.starts_with(&format!("{name}."))
                && found.ends_with(".partial")
                && age().is_some_and(|age| age > OLD_PARTIAL)
            {
                let _ = fs::remove_file(sibling.path());
            }
        }
    }
}

impl Drop for Partial {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// Unwrap distro kernel packaging into the raw image the hypervisor
/// boot loaders expect. Two cases:
///
///   * EFI zboot (arm64, kernel ≥ 6.x distros): a PE stub whose
///     header is `MZ..zimg` with a gzip payload at a header-declared
///     offset. Virtualization.framework's VZLinuxBootLoader (and a
///     direct-boot KVM VMM) need the *decompressed* arm64 `Image`
///     inside.
///   * Plain gzip (`1f 8b`): decompress in place (arm64 direct boot
///     takes uncompressed images; x86 bzImage is not gzip at the file
///     level and passes through untouched).
///
/// Idempotent — a normalized image matches neither signature.
fn normalize_kernel(path: &PathBuf) -> Result<()> {
    let data = fs::read(path)?;

    let gzip_payload: Option<Vec<u8>> = if data.len() > 0x1c && &data[4..8] == b"zimg" {
        let off = u32::from_le_bytes(data[8..12].try_into().unwrap()) as usize;
        let len = u32::from_le_bytes(data[12..16].try_into().unwrap()) as usize;
        if &data[0x18..0x1c] != b"gzip" {
            bail!("zboot kernel uses unsupported compression (only gzip handled)");
        }
        if off + len > data.len() {
            bail!("zboot payload out of bounds (corrupt kernel download?)");
        }
        Some(data[off..off + len].to_vec())
    } else if data.len() > 2 && data[0] == 0x1f && data[1] == 0x8b {
        Some(data)
    } else {
        None
    };

    let Some(compressed) = gzip_payload else {
        return Ok(());
    };

    eprintln!("unwrapping compressed kernel image");
    let mut decoder = flate2::read::GzDecoder::new(&compressed[..]);
    let mut out: Vec<u8> = Vec::new();
    std::io::Read::read_to_end(&mut decoder, &mut out).context("decompress kernel")?;
    let (partial, mut file) = Partial::create(path)?;
    std::io::Write::write_all(&mut file, &out)?;
    partial.put(file, path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn gz(data: &[u8]) -> Vec<u8> {
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(data).unwrap();
        enc.finish().unwrap()
    }

    #[test]
    fn two_downloads_of_one_file_do_not_share_a_partial_one() {
        let dir = std::env::temp_dir().join(format!("appliance-partial-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let dest = dir.join("kernel.img");
        // What a crash has left, long ago and just now.
        let left = |name: &str, age: u64| {
            let path = dir.join(name);
            let time = std::time::SystemTime::now() - std::time::Duration::from_secs(age);
            fs::File::create(&path).unwrap().set_modified(time).unwrap();
            path
        };
        let old = left("kernel.img.1-0.partial", 2 * 24 * 60 * 60);
        let new = left(&format!("kernel.img.{}-0.partial", std::process::id()), 60);

        let (first, mut first_file) = Partial::create(&dest).unwrap();
        let (second, mut second_file) = Partial::create(&dest).unwrap();
        assert!(!old.exists() && new.exists());
        first_file.write_all(b"first").unwrap();
        second_file.write_all(b"not complete").unwrap();
        first.put(first_file, &dest).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), b"first");
        // In this order, as when a download fails.
        drop(second_file);
        drop(second);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_dir_all(&dir).unwrap();
    }

    fn write_temp(name: &str, data: &[u8]) -> PathBuf {
        let path = std::env::temp_dir().join(format!("vmm-kernel-test-{}-{name}", std::process::id()));
        fs::write(&path, data).unwrap();
        path
    }

    #[test]
    fn unwraps_zboot_kernels() {
        // Synthetic zboot: MZ + zimg magic, payload offset/len header,
        // gzip method, padding, then the gzip payload.
        let payload = b"raw arm64 Image bytes".to_vec();
        let compressed = gz(&payload);
        let off: u32 = 0x40;
        let mut file = Vec::new();
        file.extend_from_slice(b"MZ\0\0zimg");
        file.extend_from_slice(&off.to_le_bytes());
        file.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
        file.extend_from_slice(&[0u8; 8]); // reserved
        file.extend_from_slice(b"gzip\0\0\0\0");
        while file.len() < off as usize {
            file.push(0);
        }
        file.extend_from_slice(&compressed);

        let path = write_temp("zboot", &file);
        normalize_kernel(&path).unwrap();
        assert_eq!(fs::read(&path).unwrap(), payload);
        fs::remove_file(&path).ok();
    }

    #[test]
    fn unwraps_plain_gzip_kernels() {
        let payload = b"plain image".to_vec();
        let path = write_temp("gzip", &gz(&payload));
        normalize_kernel(&path).unwrap();
        assert_eq!(fs::read(&path).unwrap(), payload);
        fs::remove_file(&path).ok();
    }

    #[test]
    fn passes_raw_kernels_through() {
        let payload = b"\x4d\x5a__not_zimg_raw_kernel".to_vec();
        let path = write_temp("raw", &payload);
        normalize_kernel(&path).unwrap();
        assert_eq!(fs::read(&path).unwrap(), payload);
        fs::remove_file(&path).ok();
    }

    fn sha256_of(data: &[u8]) -> String {
        content_sha256_hex(data)
    }

    #[test]
    fn content_sha256_is_lowercase_hex_of_the_digest() {
        // sha256("") is the well-known empty digest.
        assert_eq!(
            sha256_of(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn verify_sha256_accepts_matching_and_rejects_wrong() {
        let data = b"prebuilt agent image bytes";
        let good = sha256_of(data);
        let path = write_temp("verify", data);

        verify_sha256(&path, &good).expect("matching digest verifies");
        // Case-insensitive comparison.
        verify_sha256(&path, &good.to_uppercase()).expect("uppercase digest still verifies");

        let wrong = "0000000000000000000000000000000000000000000000000000000000000000";
        assert!(verify_sha256(&path, wrong).is_err(), "wrong digest must reject");
        fs::remove_file(&path).ok();
    }

    #[test]
    fn airgap_pin_matches_the_k3s_version() {
        // The airgap tarball only matches the k3s binary it shipped with:
        // bumping K3S_VERSION MUST bump this pin (and both digests) in the
        // same commit, or the preload would import a different release's
        // images than the binary expects.
        assert_eq!(K3S_AIRGAP_VERSION, crate::guest::K3S_VERSION);
    }

    #[test]
    fn airgap_digests_are_committed_not_sentinels() {
        // Unlike the agent image (whose all-zero sentinel is an explicit
        // OWED-LIVE fallback), the airgap digests come straight off the
        // k3s-io release's sha256sum assets — a zero digest here would
        // silently disable the preload on every boot.
        for sha in [K3S_AIRGAP_SHA256_ARM64, K3S_AIRGAP_SHA256_AMD64] {
            assert_eq!(sha.len(), 64);
            assert!(sha.chars().all(|c| c.is_ascii_hexdigit()));
            assert_ne!(sha, "0000000000000000000000000000000000000000000000000000000000000000");
        }
        assert_ne!(K3S_AIRGAP_SHA256_ARM64, K3S_AIRGAP_SHA256_AMD64);
    }

    #[test]
    fn runtime_apk_resolver_closes_named_and_virtual_dependencies() {
        let main = parse_apkindex_text(
            "P:alpine-base\nV:1-r0\nD:musl so:libcrypto.so.3 ignored>=2 !conflict\n\n\
             P:musl\nV:1-r0\n\n\
             P:lower-libs\nV:1-r0\np:so:libcrypto.so.3=1\n\n\
             P:openssl-libs\nV:3-r0\nk:100\np:so:libcrypto.so.3=3\n\n\
             P:openrc-hook\nV:1-r0\ni:alpine-base=1-r0\n",
            0,
        )
        .unwrap();
        let community = parse_apkindex_text("P:ignored\nV:2-r0\n", 1).unwrap();
        let mut records = main;
        records.extend(community);
        let selected = resolve_runtime_packages(&records, &["alpine-base"]).unwrap();
        let names: BTreeSet<&str> = selected.iter().map(|record| record.name.as_str()).collect();
        assert_eq!(
            names,
            BTreeSet::from([
                "alpine-base",
                "ignored",
                "musl",
                "openrc-hook",
                "openssl-libs"
            ])
        );
    }

    #[test]
    fn the_downloaded_packages_belong_to_one_branch_list_and_version() {
        use crate::alpine::{CURRENT, V3_21};
        // The key 1.70 used, so that what it downloaded is found again.
        assert_eq!(runtime_apk_cache_key(&V3_21, "1.71.0"), "16a17927a59afc3d3aee283c358a69071ed98dfdbf65b9fc8fe6cbbb0bc2ce85");
        let changed = [
            Release { branch: "v3.24", ..CURRENT },
            Release { runtime_world: &CURRENT.runtime_world[1..], ..CURRENT },
        ];
        for other in [V3_21].into_iter().chain(changed) {
            assert_ne!(runtime_apk_cache_key(&CURRENT, "1.71.0"), runtime_apk_cache_key(&other, "1.71.0"));
        }
        assert_ne!(runtime_apk_cache_key(&CURRENT, "1.71.0"), runtime_apk_cache_key(&CURRENT, "1.71.1"));

        let parts: Vec<_> = appliance_version().split('.').collect();
        assert!(parts.len() == 3 && parts[0].parse::<u32>().is_ok(), "{parts:?}");
    }

    #[test]
    fn runtime_apk_validation_rejects_pin_skew_and_incomplete_critical_closure() {
        let selected = parse_apkindex_text(
            "P:socat\nV:1.8.1.3-r0\nD:libssl3 so:libcrypto.so.3\n\n\
             P:libssl3\nV:3.3.7-r0\n\n",
            0,
        )
        .unwrap();
        let pin_error = validate_runtime_world_pins(&selected, &["socat=1.8.0.0-r0"])
            .unwrap_err()
            .to_string();
        assert!(pin_error.contains("requires 1.8.0.0-r0"));
        validate_runtime_world_pins(&selected, &["socat>=1.8.0.0-r0"]).unwrap();
        for wrong in ["socat", "jq>=1.8.2-r0"] {
            assert!(validate_runtime_world_pins(&selected, &[wrong]).is_err());
        }

        let closure_error = validate_runtime_dependency_closure(&selected, &["socat"])
            .unwrap_err()
            .to_string();
        assert!(closure_error.contains("so:libcrypto.so.3"));
    }

    #[test]
    fn runtime_apkindex_rejects_path_components() {
        let err = parse_apkindex_text("P:../../escape\nV:1-r0\n", 0).unwrap_err();
        assert!(err.to_string().contains("unsafe package identity"));
    }

    #[test]
    fn download_and_verify_rejects_a_wrong_hash_cached_file() {
        // Quinn gap #3 — the attach-time / cache-hit path: a file already on
        // disk whose contents do NOT match the committed digest must be
        // REJECTED, never silently trusted (the early-return-on-exists bug
        // this closes). No network is touched: the cache-hit branch verifies
        // and refuses.
        let dest = write_temp("cached-bad", b"tampered cached squashfs");
        let expected = sha256_of(b"the real, expected squashfs bytes");
        let err = download_and_verify("https://unused.invalid/agents.squashfs", &dest, &expected);
        assert!(err.is_err(), "a wrong-hash cached file must be rejected");
        // The file is left in place (the operator removes it to re-fetch); we
        // never attach it because the Err propagates to skip the attach.
        fs::remove_file(&dest).ok();
    }

    #[test]
    fn download_and_verify_accepts_a_correct_cached_file_without_network() {
        // A cache hit whose digest matches returns Ok and never dials out
        // (the URL is unreachable on purpose).
        let data = b"correct cached agent image";
        let dest = write_temp("cached-good", data);
        download_and_verify("https://unused.invalid/agents.squashfs", &dest, &sha256_of(data))
            .expect("a matching cached file verifies offline");
        fs::remove_file(&dest).ok();
    }
}
