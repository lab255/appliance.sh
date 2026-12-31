//! Moves a VM on Windows to a newer Alpine: what is said before, and the
//! scripts that run in its two systems. Running them is in `backend/wsl`.
//!
//! The system that the VM has is only read. A new one is made beside it and
//! gets a copy of the data, and the VM changes to it when it has started once.

use crate::alpine::Release;
use crate::images::Packages;
use crate::spec::{VmPaths, VmSpec};
use crate::store::{hold, Held, Hold};
use anyhow::{bail, Context, Result};
use std::collections::BTreeMap;
use std::path::Path;

/// The folder of an app server's releases, beside `/persist`.
pub const SERVER: &str = "/var/lib/appliance-control-plane";

/// `/etc/apk/world` of Alpine's root filesystems 3.21.3, 3.21.10 and 3.23.8.
const ROOT: &[&str] = &[
    "alpine-baselayout", "alpine-keys", "alpine-release", "apk-tools", "busybox", "libc-utils", "musl-utils",
];

/// What the start script installs in a VM, by the settings of that VM. They
/// have to be exactly the names in the script: see the test.
const BASE: &[&str] = &["ca-certificates", "busybox-extras", "sudo", "tmux", "libstdc++", "libgcc", "unzip"];
const DEVELOPMENT: &[&str] = &[
    "bash", "bash-completion", "git", "git-lfs", "curl", "wget", "vim", "nano", "less", "htop", "jq", "ripgrep",
    "tar", "gzip", "coreutils", "findutils", "grep", "sed", "gawk", "procps", "openssh-client", "ca-certificates",
    "build-base", "linux-headers", "pkgconf", "xz", "python3", "py3-pip", "nodejs", "npm",
];
const DOCKER: &[&str] = &["docker", "docker-cli-compose"];
/// Only on another processor than that.
const DOCKER_ON_ARM: &str = "qemu-x86_64";
const CLUSTER: &[&str] = &["buildkit", "buildctl", "runc", "socat"];

/// Versions that earlier Appliances named for a VM for apps. Such a VM has them
/// until a newer one has started it.
const RUNTIME_BEFORE: &[&str] = &[
    "alpine-base=3.21.7-r0", "busybox-extras=1.37.0-r14", "ca-certificates=20260413-r0", "jq=1.7.1-r0",
    "openssl=3.3.7-r0", "libssl3=3.3.7-r0", "libcrypto3=3.3.7-r0",
    // From 3.23.
    "musl>=1.2.5-r24",
];

/// The entries that Appliance itself has put into a VM with these settings,
/// and that its next start puts there again.
fn ours(spec: &VmSpec, release: &Release) -> Vec<&'static str> {
    let mut all = ROOT.to_vec();
    if spec.runtime {
        all.extend(release.runtime_world);
        all.extend(RUNTIME_BEFORE);
        return all;
    }
    all.extend(BASE);
    if spec.dev {
        all.extend(DEVELOPMENT);
    }
    if spec.docker {
        all.extend(DOCKER);
        if cfg!(target_arch = "aarch64") {
            all.push(DOCKER_ON_ARM);
        }
    }
    if spec.cluster && !spec.agent_only {
        all.extend(CLUSTER);
    }
    all
}

/// Reads what the upgrade has to know of the old system, and changes nothing.
/// The last line is there only if all could be read.
pub const LOOK: &str = r#"set -eu
fail() { echo "$1 could not be read" >&2; exit 3; }
# Whether a file is there. Only a clear answer counts, and that is no error of the disk.
there() {
  WHY=$(ls -d "$1" 2>&1 >/dev/null) && return 0
  case $WHY in *"No such file or directory") return 1 ;; *) fail "$2" ;; esac
}
echo "== release"; cat /etc/alpine-release 2>/dev/null || fail "the release of Alpine"
echo "== world"; cat /etc/apk/world 2>/dev/null || fail "the list of packages"
echo "== sources"
if there /etc/apk/repositories.d "the package sources"; then ls /etc/apk/repositories.d >/dev/null 2>&1 || fail "the package sources"; fi
for LIST in /etc/apk/repositories /etc/apk/repositories.d/*.list; do
  if there "$LIST" "the package sources"; then cat "$LIST" 2>/dev/null || fail "the package sources"; fi
done
echo "== files"
# Files of no package. A link is not one: Alpine makes hundreds of them itself.
{
  awk '/^F:/ { folder = substr($0, 3); if (folder != "") folder = folder "/" } /^R:/ { print "/" folder substr($0, 3) }' /lib/apk/db/installed 2>/dev/null \
    || fail "the files of the packages"
  # Installing git-lfs writes this file. It is of a person if more is in it.
  if there /etc/gitconfig "the settings of git"; then
    MORE=0; grep -qv -e '^\[filter "lfs"\]$' -e '^[[:space:]]*\(clean\|smudge\|process\|required\) = ' /etc/gitconfig 2>/dev/null || MORE=$?
    case $MORE in 0) ;; 1) echo /etc/gitconfig ;; *) fail "the settings of git" ;; esac
  fi
  echo "=="
  find / -xdev \( -path /persist -o -path /proc -o -path /sys -o -path /dev -o -path /run -o -path /tmp -o -path /mnt \
    -o -path /var/lib/appliance-control-plane \) -prune -o -type f -print 2>/dev/null || fail "the files outside /persist"
  echo "== end"
} | awk '$0 == "==" { found = 1; next } !found { owned[$0] = 1; next } !($0 in owned)'
"#;

/// Files that Appliance, Alpine or WSL makes itself. With `/` at the end: all in that folder.
const OUR_FILES: &[&str] = &[
    "/init",
    "/etc/apk/",
    "/etc/appliance/",
    "/etc/buildkit/",
    "/etc/docker/",
    "/etc/rancher/",
    "/etc/ssl/certs/",
    "/etc/cni/",
    "/etc/profile.d/appliance-dev.sh",
    "/etc/profile.d/appliance-docker.sh",
    "/etc/profile.d/appliance-user.sh",
    "/etc/sudoers.d/appliance",
    "/etc/wsl.conf",
    "/etc/hosts",
    "/etc/hostname",
    "/etc/resolv.conf",
    "/etc/passwd-",
    "/etc/group-",
    "/etc/shadow-",
    "/etc/shells",
    "/lib/apk/",
    "/lib/rc/cache/",
    "/opt/appliance/",
    "/root/.kube/cache/",
    "/srv/handoff/",
    "/usr/local/bin/appliance-",
    "/usr/local/bin/docker",
    "/usr/local/bin/runtime-",
    "/usr/local/bin/k3s",
    "/usr/local/share/ca-certificates/appliance-egress.crt",
    "/usr/share/mime/",
    "/var/cache/",
    "/var/lib/apk/",
    "/var/lib/containerd/",
    "/var/lib/docker/",
    "/var/lib/kubelet/",
    "/var/lib/rancher/",
    "/var/lib/buildkit/",
    "/var/lib/cni/",
    "/var/lib/misc/",
    "/var/log/",
];

/// What the old system has beside `/persist`.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Found {
    pub release: String,
    /// The entries of `/etc/apk/world`.
    pub packages: Vec<String>,
    /// Other package sources than Alpine's own.
    pub sources: Vec<String>,
    /// How many files of a person each folder has.
    pub files: BTreeMap<String, usize>,
}

pub fn found(answer: &str) -> Result<Found> {
    let mut found = Found::default();
    let (mut part, mut parts) = ("", Vec::new());
    for line in answer.lines() {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if let Some(name) = line.strip_prefix("== ") {
            part = name;
            parts.push(name);
            continue;
        }
        let word = line.trim();
        if word.is_empty() {
            continue;
        }
        match part {
            "release" => found.release = word.to_string(),
            "world" => found.packages.extend(word.split_whitespace().map(str::to_string)),
            "sources" => {
                let ours = |line: &str| {
                    line.starts_with('/')
                        || ["main", "community"].iter().any(|part| {
                            line.strip_prefix("https://dl-cdn.alpinelinux.org/alpine/v3.")
                                .and_then(|rest| rest.strip_suffix(part))
                                .is_some_and(|rest| rest.trim_end_matches('/').bytes().all(|byte| byte.is_ascii_digit()))
                        })
                };
                if !word.starts_with('#') && !ours(word) {
                    found.sources.push(word.to_string());
                }
            }
            "files" if !is_ours(line) => {
                let folder = line.rsplit_once('/').map_or("", |(folder, _)| folder);
                // /home/me/project/src and /home/me/project/test are one place.
                let place: Vec<&str> = folder.split('/').take(3).collect();
                let place = if place.len() < 2 { "/".to_string() } else { place.join("/") };
                *found.files.entry(place).or_default() += 1;
            }
            _ => {}
        }
    }
    // Without the last line, reading has ended early.
    if parts != ["release", "world", "sources", "files", "end"] {
        bail!("the VM did not say all that it has, so nothing was changed");
    }
    if found.release.is_empty() || found.packages.is_empty() {
        bail!("the VM did not say which release and packages of Alpine it has, so nothing was changed");
    }
    found.packages.sort();
    found.packages.dedup();
    Ok(found)
}

fn is_ours(file: &str) -> bool {
    OUR_FILES.iter().any(|ours| {
        file == *ours || ((ours.ends_with('/') || ours.ends_with('-')) && file.starts_with(ours))
    })
}

/// `jq` of `jq=1.8.2-r0`, `jq>1` or `jq@edge`.
fn package_name(entry: &str) -> &str {
    let end = entry.find(['<', '>', '=', '~', '@']).unwrap_or(entry.len());
    &entry[..end]
}

/// What a person added to a VM: every entry that is not exactly one of ours.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Added {
    /// The new system gets these.
    pub kept: Vec<String>,
    /// It cannot have these, and why.
    pub lost: Vec<(String, Why)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Why {
    /// The new release does not have it.
    Missing,
    /// Each start installs the package without that condition.
    Condition,
    /// Each start of a VM for apps removes what is not its own.
    Apps,
}

/// The entries that a person added, without asking for the new packages.
pub fn added(world: &[String], spec: &VmSpec, release: &Release) -> Vec<String> {
    let ours = ours(spec, release);
    world.iter().filter(|entry| !ours.contains(&entry.as_str())).cloned().collect()
}

pub fn sort(added: Vec<String>, spec: &VmSpec, release: &Release, new: &Packages) -> Added {
    let ours: Vec<_> = ours(spec, release).into_iter().map(package_name).collect();
    let mut sorted = Added::default();
    for entry in added {
        let why = if spec.runtime {
            Why::Apps
        } else if ours.contains(&package_name(&entry)) {
            Why::Condition
        } else if !new.has(&entry) {
            Why::Missing
        } else {
            sorted.kept.push(entry);
            continue;
        };
        sorted.lost.push((entry, why));
    }
    sorted
}

/// What is installed again. Fails if something is lost that the person has not
/// agreed to, each by its name.
pub fn agreed(Added { kept, lost }: Added, without: &[String]) -> Result<Vec<String>> {
    let names = |list: &[&String]| list.iter().map(|entry| shown(entry)).collect::<Vec<_>>().join(", ");
    let unknown: Vec<_> =
        without.iter().filter(|name| !kept.contains(name) && !lost.iter().any(|(entry, _)| entry == *name)).collect();
    if !unknown.is_empty() {
        bail!("--without names what was not added to the VM: {}", names(&unknown));
    }
    let left: Vec<_> = lost.iter().filter(|(entry, _)| !without.contains(entry)).collect();
    if !left.is_empty() {
        let mut text = String::new();
        for (why, reason) in [
            (Why::Missing, format!("Alpine {} does not have", &crate::alpine::CURRENT.branch[1..])),
            (Why::Condition, "Appliance installs these packages itself, without the condition that was added".to_string()),
            (Why::Apps, "A VM for apps has only the packages that Appliance gives it, and loses at its next start".to_string()),
        ] {
            let entries: Vec<_> = left.iter().filter(|(_, is)| *is == why).map(|(entry, _)| entry).collect();
            if !entries.is_empty() {
                text += &format!("{reason}: {}. ", names(&entries));
            }
        }
        let options = left.iter().map(|(entry, _)| format!("--without '{}'", shown(entry))).collect::<Vec<_>>().join(" ");
        bail!("{text}These were added to the VM. Nothing was changed. To upgrade without them, add {options}");
    }
    Ok(kept.into_iter().filter(|entry| !without.contains(entry)).collect())
}

/// Holds a VM for its upgrade, and only then reads its settings. Nobody starts,
/// changes or deletes it until the first value is dropped.
pub fn open(name: &str) -> Result<(Held, VmSpec)> {
    let wrong = name.is_empty()
        || name.starts_with(['.', '-'])
        || !name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte));
    if wrong {
        bail!("'{}' is not the name of a VM", shown(name));
    }
    if !VmPaths::for_name(name).spec().exists() {
        bail!("there is no VM '{name}'");
    }
    let held = hold(name, Hold::Alone)?;
    let spec = crate::store::load_spec(name)?.with_context(|| format!("there is no VM '{name}'"))?;
    // The names of its systems are made from the name. In a folder that was
    // renamed they would be those of another VM.
    if spec.name != name {
        bail!(
            "the settings in {} are of a VM '{}' and not of '{name}', so nothing was changed",
            VmPaths::for_name(name).spec().display(),
            shown(&spec.name)
        );
    }
    if crate::store::read_live_pid(name).is_some() {
        bail!("the VM '{name}' is running. Stop it first, with all that runs in it: appliance vm stop --name {name}");
    }
    Ok((held, spec))
}

/// Text from the VM, for a terminal.
pub fn shown(text: &str) -> String {
    text.chars().filter(|char| !char.is_control()).take(200).collect()
}

const GB: u64 = 1_000_000_000;

/// The copy takes less than the old disk file, which does not shrink. The new
/// system and its packages need the rest.
pub fn needed(old_disk: u64) -> u64 {
    old_disk + 2 * GB
}

fn gigabytes(bytes: u64) -> String {
    format!("{:.1} GB", bytes as f64 / GB as f64)
}

pub fn enough_space(needed: u64, free: u64) -> Result<()> {
    if free < needed {
        bail!(
            "there is not enough free space for a second system: {} are needed, {} are free. Nothing was changed. \
             (A disk file does not shrink when files are deleted in the VM, so this can be more than the VM uses.)",
            gigabytes(needed),
            gigabytes(free)
        );
    }
    Ok(())
}

/// All that a person has to know before the yes.
pub fn before(vm: &str, found: &Found, again: &[String], without: &[String], old_disk: u64, free: u64) -> String {
    let list = |entries: &[String]| entries.iter().map(|entry| shown(entry)).collect::<Vec<_>>().join(", ");
    // A first start gets packages from the internet, the rest is copying and comparing.
    // GitHub's machines take one minute for 4 GB.
    let minutes = 2 + old_disk / (2 * GB);
    let mut text = format!(
        "This moves the VM '{vm}' from Alpine {} to {}.\n\n\
         - A new system is made beside the one that you have, and gets a copy of your data (/persist). \
         The VM is off until that is done.\n\
         - It takes about {minutes} minutes, and longer with a slow disk or connection.\n\
         - It needs {} of free space. {} are free.\n\
         - The old system is not changed. It stays on this computer until you delete it, with a copy of your data and \
         with the secrets in it. It gets no security fixes.\n    \
         Go back to it:  appliance vm upgrade --name {vm} --back\n    \
         Delete it:      appliance vm upgrade --name {vm} --delete-old\n",
        shown(&found.release),
        crate::alpine::VERSION,
        gigabytes(needed(old_disk)),
        gigabytes(free),
    );
    if !again.is_empty() {
        text += &format!("- Packages that you added, and that are installed again: {}\n", list(again));
    }
    if !without.is_empty() {
        text += &format!("- Packages that stay only in the old system: {}\n", list(without));
    }
    if !found.sources.is_empty() {
        text += &format!(
            "- Package sources that you added are not taken along, nor are their keys. Add them again afterwards: {}\n",
            list(&found.sources)
        );
    }
    text += "- Everything else outside /persist stays only in the old system, for example users and settings";
    if !found.files.is_empty() {
        let places: Vec<_> = found.files.iter().take(12).map(|(place, count)| format!("{} ({count})", shown(place))).collect();
        text += &format!(". Files that no package brought are in: {}", places.join(", "));
        if found.files.len() > places.len() {
            text += &format!(", and {} more places", found.files.len() - places.len());
        }
    }
    text + ".\n"
}

/// The last word, after the upgrade.
pub fn after(vm: &str, old_disk: u64, today: &str) -> String {
    format!(
        "The VM '{vm}' has Alpine {} now.\n\
         The old system has a copy of your data from {today}, and gets no security fixes. \
         Delete it when you no longer need it ({}):\n  \
         appliance vm upgrade --name {vm} --delete-old\n\
         To go back to it: appliance vm upgrade --name {vm} --back",
        crate::alpine::VERSION,
        gigabytes(old_disk),
    )
}

/// Where the new system finds the files of the old one: all systems of WSL see
/// `/mnt/wsl`. The name is random, and only root can look into it.
pub fn meeting_place(id: &str) -> Result<String> {
    if id.len() != 32 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        bail!("not the name of a shared folder");
    }
    Ok(format!("/mnt/wsl/appliance-{id}"))
}

/// Runs in the old system for as long as its input is open. So the files are
/// taken away again also when the upgrade is ended from outside.
///
/// They are made read-only before the others see them: to change that later
/// would change it only in this system.
pub fn share(place: &str) -> String {
    r#"set -eu
umask 077
OUT=__PLACE__
OWN=/run/appliance-upgrade
end() {
  trap - EXIT HUP INT TERM
  for folder in "$OUT/files" "$OWN"; do umount "$folder" 2>/dev/null || umount -l "$folder" 2>/dev/null || true; done
  rmdir "$OUT/files" "$OUT" "$OWN" 2>/dev/null || true
}
trap end EXIT
trap 'end; exit 1' HUP INT TERM
mkdir "$OUT"
mkdir -p "$OUT/files" "$OWN"
mount --bind / "$OWN"
mount -o remount,bind,ro,nosuid,nodev,noexec "$OWN"
if (: > "$OWN/.appliance-upgrade") 2>/dev/null; then
  rm -f "$OWN/.appliance-upgrade"; echo "the old files could be changed" >&2; exit 3
fi
mount --bind "$OWN" "$OUT/files"
if (: > "$OUT/files/.appliance-upgrade") 2>/dev/null; then
  rm -f "$OUT/files/.appliance-upgrade"; echo "the old files could be changed" >&2; exit 3
fi
echo READY
cat >/dev/null
"#
    .replace("__PLACE__", place)
}

/// Takes away what `share` left when WSL was ended under it.
pub fn unshare(place: &str) -> String {
    format!("[ ! -d {place} ] || {{ umount -l {place}/files 2>/dev/null || true; rmdir {place}/files {place}; }}")
}

/// Runs in the new system. Says how many files and bytes it copied, and
/// nothing of their names or content, also when it fails.
pub fn copy(place: &str) -> String {
    format!("{}{MOVE}{}", r#"set -eu
umask 077
FROM=__PLACE__/files
[ -f "$FROM/etc/alpine-release" ] || { echo "the old files are not there" >&2; exit 3; }
if (: > "$FROM/.appliance-upgrade") 2>/dev/null; then
  rm -f "$FROM/.appliance-upgrade"; echo "the old files could be changed" >&2; exit 3
fi
grep " __PLACE__/files " /proc/self/mounts | cut -d' ' -f4 | tr , '\n' | sort > /tmp/how
for word in ro nosuid nodev noexec; do grep -qx "$word" /tmp/how || { echo "the old files are not $word" >&2; exit 3; }; done
if [ -e /persist ]; then echo "the new system is not empty" >&2; exit 3; fi
apk update -q --no-progress
apk add -q --no-progress --virtual .appliance-upgrade coreutils findutils attr
WORK=/tmp/appliance-upgrade
"#, r#"
move /persist
move __SERVER__ optional
rm -rf /tmp/how "$WORK"
apk del -q --no-progress .appliance-upgrade
sync
"#)
    .replace("__PLACE__", place)
    .replace("__SERVER__", SERVER)
}

/// Copies a folder and compares it with the original. No pipes: of those the
/// shell sees only whether the last command worked, and two lists that both
/// ended early would be the same.
const MOVE: &str = r#"
# The programs name files in their errors. Of those only the reason is said.
fail() {
  WHY=$(cat "$WORK"/errors* 2>/dev/null | grep -o -e 'No space left on device$' -e 'I/O error$' -e 'Input/output error$' \
    -e 'Read-only file system$' -e 'Permission denied$' -e 'Not supported$' -e 'Out of memory$' \
    -e 'No such file or directory$' | tail -n 1) || true
  echo "$1${WHY:+: $WHY}" >&2
  exit 4
}
# Writes to $2 what a copy of $1 has to have, as sums. Ends at the first error.
# The packages of the old release are of no use.
sums() (
  set -eu
  export LC_ALL=C
  mkdir "$2"
  exec 2> "$2.errors"
  cd "$1"
  list() { find . -mindepth 1 -path ./apk-cache -prune -o "$@"; }
  sorted() { sort -z "$1.new" > "$1"; rm "$1.new"; }
  list -type f -printf 'f %p %m %U %G %n %s %T@\0' > "$2/names.new"
  list ! -type f -printf '%y %p %m %U %G %l %T@\0' >> "$2/names.new"
  list \( -type c -o -type b \) -exec stat --printf 'device %n %t %T\0' {} + >> "$2/names.new"
  sorted "$2/names"
  sha256sum < "$2/names" > "$2/sum-names"
  rm "$2/names"
  list -type f -print0 > "$2/files.new"
  sorted "$2/files"
  xargs -0 -r sha256sum -b < "$2/files" > "$2/content"
  sha256sum < "$2/content" > "$2/sum-content"
  rm "$2/files" "$2/content"
  list -print0 > "$2/all.new"
  sorted "$2/all"
  xargs -0 -r getfattr -h -d -m - -e hex < "$2/all" > "$2/attributes"
  sha256sum < "$2/attributes" > "$2/sum-attributes"
  rm "$2/all" "$2/attributes"
  : > "$2/complete"
)
same() {
  for part in complete sum-names sum-content sum-attributes; do cmp -s "$WORK/old/$part" "$WORK/new/$part" || return 1; done
  for part in sum-names sum-content sum-attributes; do [ -s "$WORK/old/$part" ] || return 1; done
}
# Whether the old system has it. Only a clear answer counts, and that is no
# error of the disk.
there() {
  ls -d "$FROM$1" > /dev/null 2> "$WORK/errors" && return 0
  grep -q 'No such file or directory$' "$WORK/errors" || fail "the old system does not say whether it has $1"
  return 1
}
move() {
  rm -rf "$WORK"
  mkdir "$WORK"
  # A link on the way would lead to a folder of the new system, or to none.
  WAY=$1
  while [ -n "$WAY" ]; do
    [ ! -L "$FROM$WAY" ] || fail "$1 of the old system is not a folder that can be read, because $WAY is a link"
    WAY=${WAY%/*}
  done
  if ! there "$1"; then
    [ "${2:-}" = optional ] || fail "the old system has no $1"
    return 0
  fi
  [ -d "$FROM$1" ] || fail "$1 of the old system is not a folder that can be read"
  mkdir -p "$1"
  find "$FROM$1" -mindepth 1 -maxdepth 1 ! -name apk-cache -exec cp -a -t "$1" {} + 2> "$WORK/errors" || fail "the data could not be copied"
  chown --reference="$FROM$1" "$1" 2> "$WORK/errors" || fail "the data could not be copied"
  chmod --reference="$FROM$1" "$1" 2> "$WORK/errors" || fail "the data could not be copied"
  sync
  sums "$FROM$1" "$WORK/old" & OLD=$!
  # Not `sums ... || ...`: in that the shell goes on after an error.
  sums "$1" "$WORK/new" & NEW=$!
  WRONG=0
  wait "$OLD" || WRONG=1
  wait "$NEW" || WRONG=1
  cat "$WORK"/old.errors "$WORK"/new.errors > "$WORK/errors" 2>/dev/null || true
  [ "$WRONG" = 0 ] || fail "the old and the new data could not be read completely"
  same || fail "the copy is not the same as the original (that is so, too, when a file has a hard link outside of $1)"
  (cd "$1"; find . -mindepth 1 -path ./apk-cache -prune -o -type f -printf '%s\n') > "$WORK/sizes" 2> "$WORK/errors" || fail "the data could not be counted"
  awk '{ bytes += $1 } END { printf "copied and compared: %d files, %d MB\n", NR, bytes / 1000000 }' "$WORK/sizes"
}
"#;

/// Ends the start that tried the new system, and fails if it was over before, or
/// if somebody else has stopped it: then the VM stays on the old one.
/// Only one request to stop can be there, so there is no doubt whose it was.
/// Up to that request, to stop the VM means that the change is not wanted. After
/// it the new system has passed, and is being stopped for the change: one who
/// stops it as well gets the same, a stopped VM, and the change may go on.
pub fn end_trial(request: &Path, runs: impl Fn() -> bool, limit: std::time::Duration) -> Result<()> {
    const STOPPED: &str = "the new system was stopped while it was tried";
    if !runs() {
        bail!(STOPPED);
    }
    match std::fs::File::create_new(request) {
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => bail!(STOPPED),
        made => drop(made.with_context(|| format!("write {}", request.display()))?),
    }
    let end = std::time::Instant::now() + limit;
    while runs() {
        if std::time::Instant::now() >= end {
            bail!("the new system does not stop");
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    // It takes a request away. This one came too late, or another one after it.
    if !matches!(request.try_exists(), Ok(false)) {
        let _ = std::fs::remove_file(request);
        bail!(STOPPED);
    }
    Ok(())
}

/// Installs what a person added. The names are from Alpine's own list.
pub fn install(packages: &[String]) -> Result<String> {
    for name in packages {
        if name.starts_with('-') || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b"+-._:=~/".contains(&b)) {
            bail!("'{}' is not the name of a package", shown(name));
        }
    }
    Ok(format!("apk add --no-progress {}", packages.iter().map(|name| format!("'{name}'")).collect::<Vec<_>>().join(" ")))
}

/// Looks at the new system after it has started once. The start itself has
/// checked the server and the login.
pub fn check(docker: bool, runtime: bool) -> String {
    let mut script = format!(
        "set -eu\ngrep -q '^{}[.]' /etc/alpine-release || {{ echo 'it is not on the new release' >&2; exit 5; }}\n",
        crate::alpine::CURRENT.branch[1..].replace('.', "[.]")
    );
    if docker {
        // Its packages are still being installed when the VM is ready.
        script += r#"N=0; until docker info >/dev/null 2>&1; do
  N=$((N + 1)); [ "$N" -lt 300 ] || { echo 'Docker does not start' >&2; exit 5; }; sleep 1
done
if [ -n "$(find /persist/docker/image/*/imagedb/content -type f 2>/dev/null | head -n 1)" ] && [ -z "$(docker images -aq | head -n 1)" ]; then echo 'Docker does not find its images' >&2; exit 5; fi
"#;
    }
    if runtime {
        script += "nft list ruleset | grep -q drop || { echo 'the network block for apps is missing' >&2; exit 5; }\n";
    }
    script + "echo checked\n"
}

/// `2026-12-29`.
pub fn day(time: std::time::SystemTime) -> String {
    let seconds = time.duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_secs());
    crate::profiles::epoch_to_iso8601(seconds)[..10].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    const ANSWER: &str = "== release\n3.21.10\n== world\nalpine-base\nbusybox\njq=1.8.2-r0\nhtop\nfish\npostgresql15=15.1-r0\n\
        == sources\nhttps://dl-cdn.alpinelinux.org/alpine/v3.21/main\nhttps://dl-cdn.alpinelinux.org/alpine/v3.21/community\n\
        # https://old.example\n/persist/runtime/apks/main\nhttps://packages.example/alpine\nhttps://dl-cdn.alpinelinux.org/alpine/v3.21/testing\n\
        == files\n/etc/resolv.conf\n/etc/my.conf\n/etc/appliance/tmux.conf\n/home/me/a/one\n/home/me/b/two\n/usr/local/bin/k3s\n\
        /usr/local/bin/k3s-mine\n/usr/local/bin/runtime-image\n/note\n== end\n";

    fn packages() -> Packages {
        Packages::from_text("P:fish\nV:4.0-r1\np:cmd:fish=4.0-r1\n\nP:postgresql17\nV:17.2-r0\np:postgresql=17.2\n\nP:jq\nV:1.8.2-r0\n").unwrap()
    }

    #[test]
    fn it_finds_what_a_person_added() {
        let found = found(ANSWER).unwrap();
        assert_eq!(found.release, "3.21.10");
        assert_eq!(found.packages, ["alpine-base", "busybox", "fish", "htop", "jq=1.8.2-r0", "postgresql15=15.1-r0"]);
        assert_eq!(found.sources, ["https://packages.example/alpine", "https://dl-cdn.alpinelinux.org/alpine/v3.21/testing"]);
        let files: Vec<_> = found.files.iter().map(|(place, count)| (place.as_str(), *count)).collect();
        assert_eq!(files, [("/", 1), ("/etc", 1), ("/home/me", 2), ("/usr/local", 1)]);
        for short in ["", "== release\n3.21.10\n", ANSWER.strip_suffix("== end\n").unwrap(), "== release\n== world\n== sources\n== files\n== end\n"] {
            assert!(super::found(short).is_err(), "{short}");
        }
    }

    fn vm(change: impl FnOnce(&mut VmSpec)) -> VmSpec {
        let mut spec = VmSpec::defaults("a");
        (spec.dev, spec.docker, spec.cluster, spec.agent_only, spec.runtime) = (false, false, false, false, false);
        change(&mut spec);
        spec
    }

    /// Only what the next start of this very VM installs may be left out.
    #[test]
    fn no_package_that_a_person_added_is_dropped_silently() {
        let new = Packages::from_text(
            "P:htop\nV:3.4-r0\n\nP:git\nV:2.51-r0\n\nP:socat\nV:1.8.1.3-r0\n\nP:jq\nV:1.8.3-r0\n\nP:nodejs\nV:24.1-r0\n\nP:docker\nV:29-r0\n",
        )
        .unwrap();
        let world: Vec<String> = ["alpine-keys", "sudo", "htop", "git", "socat", "docker", "jq=1.7.1-r0", "nodejs@edge"].map(String::from).into();
        let sorted = |spec: &VmSpec| {
            let sorted = sort(added(&world, spec, &crate::alpine::V3_21), spec, &crate::alpine::CURRENT, &new);
            (sorted.kept.join(" "), sorted.lost.iter().map(|(entry, why)| format!("{entry} {why:?}")).collect::<Vec<_>>().join(", "))
        };
        let is = |kept: &str, lost: &str| (kept.to_string(), lost.to_string());
        assert_eq!(sorted(&vm(|_| {})), is("htop git socat docker", "jq=1.7.1-r0 Missing, nodejs@edge Missing"));
        // The same words mean less in a VM for development: its start brings them.
        assert_eq!(sorted(&vm(|vm| vm.dev = true)), is("socat docker", "jq=1.7.1-r0 Condition, nodejs@edge Condition"));
        assert_eq!(sorted(&vm(|vm| vm.docker = true)), is("htop git socat", "jq=1.7.1-r0 Missing, nodejs@edge Missing"));
        assert_eq!(sorted(&vm(|vm| vm.cluster = true)), is("htop git docker", "jq=1.7.1-r0 Missing, nodejs@edge Missing"));

        let apps = vm(|vm| (vm.runtime, vm.agent_only) = (true, true));
        let own = |list: &[&str]| added(&list.iter().map(|entry| entry.to_string()).collect::<Vec<_>>(), &apps, &crate::alpine::V3_21);
        assert!(own(crate::alpine::V3_21.runtime_world).is_empty());
        assert!(own(RUNTIME_BEFORE).is_empty());
        assert_eq!(own(&["jq", "jq=1.7.0-r0", "openssl"]), ["jq", "jq=1.7.0-r0", "openssl"]);
        let lost = sort(own(&["fish"]), &apps, &crate::alpine::CURRENT, &packages());
        assert_eq!(lost.lost, [("fish".to_string(), Why::Apps)]);

        // Each needs a word of its own.
        let spec = vm(|vm| vm.dev = true);
        let all = || sort(added(&world, &spec, &crate::alpine::V3_21), &spec, &crate::alpine::CURRENT, &new);
        let error = agreed(all(), &["jq=1.7.1-r0".into()]).unwrap_err().to_string();
        assert!(error.contains("--without 'nodejs@edge'") && !error.contains("jq"), "{error}");
        assert!(error.contains("without the condition"), "{error}");
        assert_eq!(agreed(all(), &["jq=1.7.1-r0".into(), "nodejs@edge".into()]).unwrap(), ["socat", "docker"]);
    }

    /// Every entry that a VM for apps ever got from Appliance, since Alpine 3.23.
    /// Only add to it: a VM can have an entry long after Appliance names another.
    const EVER_NAMED: &[&str] = &[
        "alpine-base>=3.23.8-r0", "e2fsprogs>=1.47.3-r0", "ca-certificates>=20261020-r0", "busybox-extras>=1.37.0-r34",
        "socat>=1.8.1.3-r0", "sudo>=1.9.17_p2-r0", "tmux>=3.6-r0", "libstdc++>=15.2.0-r2", "libgcc>=15.2.0-r2",
        "unzip>=6.0-r16", "containerd>=2.2.0-r8", "containerd-ctr>=2.2.0-r8", "runc>=1.4.5-r0", "iproute2>=6.17.0-r0",
        "nftables>=1.1.5-r2", "jq>=1.8.2-r0", "openssl>=3.5.10-r0", "libssl3>=3.5.10-r0", "libcrypto3>=3.5.10-r0",
        "musl>=1.2.5-r24", "musl>=1.2.5-r25", "zlib>=1.4-r0",
    ];

    #[test]
    fn a_version_that_was_replaced_is_still_known_as_ours() {
        use crate::alpine::{CURRENT, V3_21};
        for entry in CURRENT.runtime_world {
            assert!(EVER_NAMED.contains(entry), "add \"{entry}\" to EVER_NAMED, and leave there what it replaces");
        }
        for entry in EVER_NAMED {
            let known = [CURRENT.runtime_world, V3_21.runtime_world, RUNTIME_BEFORE].iter().any(|list| list.contains(entry));
            assert!(known, "\"{entry}\" was replaced: add it to RUNTIME_BEFORE, or an upgrade takes it for a person's own");
        }
    }

    #[test]
    fn only_the_vm_with_this_name_is_upgraded_and_nobody_changes_it_meanwhile() {
        let name = "opened";
        assert!(open(name).unwrap_err().to_string().contains("there is no VM"));
        for wrong in ["", ".", "..", "../opened", "a/b", "a\\b", "-x", "a b", "a\n", ".locks"] {
            assert!(open(wrong).unwrap_err().to_string().contains("is not the name of a VM"), "{wrong:?}");
        }
        crate::store::save_spec(&vm(|vm| vm.name = name.into())).unwrap();
        // A command that is about to write keeps the upgrade away, and the other way round.
        let kept = crate::store::keep(name).unwrap();
        assert!(open(name).unwrap_err().to_string().contains("another command uses the VM"));
        drop(kept);
        let opened = open(name).unwrap();
        assert!(crate::store::keep(name).unwrap_err().to_string().contains("is being upgraded or deleted"));
        drop(opened);
        // A VM that runs.
        let mut host = crate::store::stand_in::host(name, "/opt/bin/appliance-vm");
        assert!(open(name).unwrap_err().to_string().contains("is running. Stop it first"));
        host.kill().unwrap();
        host.wait().unwrap();
        open(name).unwrap();
        // A folder with another name than its VM.
        let (from, to) = (VmPaths::for_name(name).dir, VmPaths::for_name("opened-copy").dir);
        std::fs::rename(&from, &to).unwrap();
        let error = open("opened-copy").unwrap_err().to_string();
        assert!(error.contains("are of a VM 'opened' and not of 'opened-copy'"), "{error}");
        std::fs::remove_dir_all(to).unwrap();
    }

    #[cfg(unix)]
    fn sh(script: &str, path: &str) -> (bool, String) {
        let out = std::process::Command::new("/bin/sh").args(["-c", script]).env("PATH", path).output().unwrap();
        (out.status.success(), format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)))
    }

    #[cfg(unix)]
    fn make_runnable(file: &Path) {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn folder(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("appliance-upgrade-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The script itself, with a small Alpine in a folder.
    #[cfg(unix)]
    #[test]
    fn a_vm_that_cannot_be_read_is_not_taken_for_an_empty_one() {
        let root = folder("look");
        let at = |file: &str| root.join(file);
        let look = || {
            let script = LOOK
                .replace("/etc/", &format!("{}/etc/", root.display()))
                .replace("/lib/apk", &format!("{}/lib/apk", root.display()))
                .replace("find / ", &format!("find {} ", root.display()));
            let (done, text) = sh(&script, &format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", at("tools").display()));
            done.then(|| found(&text).ok()).flatten()
        };
        for folder in ["etc/apk", "lib/apk/db", "home/me"] {
            std::fs::create_dir_all(at(folder)).unwrap();
        }
        let files = [
            ("etc/alpine-release", "3.21.10\n"),
            ("etc/apk/world", "alpine-keys\nfish\n"),
            ("etc/apk/repositories", "https://packages.example/alpine\n"),
            ("lib/apk/db/installed", "P:a\nF:etc\nR:a.conf\n"),
            ("home/me/note", "mine\n"),
        ];
        for (file, text) in files {
            std::fs::write(at(file), text).unwrap();
        }
        let all = look().unwrap();
        assert_eq!((all.release.as_str(), all.packages.len(), all.sources.len()), ("3.21.10", 2, 1));
        assert!(!all.files.is_empty());
        // Not there is no error. An error of the disk is not "not there".
        std::fs::write(at("etc/gitconfig"), "[user]\n").unwrap();
        assert_ne!(look().unwrap(), all);
        let tools = at("tools");
        std::fs::create_dir(&tools).unwrap();
        for part in ["repositories.d", "repositories", "gitconfig"] {
            let script = format!("#!/bin/sh\ncase \"$*\" in *{part}) echo \"ls: $2: I/O error\" >&2; exit 1;; esac\nexec /bin/ls \"$@\"\n");
            std::fs::write(tools.join("ls"), script).unwrap();
            make_runnable(&tools.join("ls"));
            assert_eq!(look(), None, "{part}");
        }
        std::fs::remove_dir_all(tools).unwrap();
        std::fs::remove_file(at("etc/gitconfig")).unwrap();
        for needed in ["etc/alpine-release", "etc/apk/world", "lib/apk/db/installed"] {
            std::fs::rename(at(needed), at("away")).unwrap();
            assert_eq!(look(), None, "{needed}");
            std::fs::rename(at("away"), at(needed)).unwrap();
        }
        assert_eq!(look().unwrap(), all);
        // SAFETY: only asks. Root may read everything.
        if unsafe { libc::geteuid() } != 0 {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = |file: &str, mode| std::fs::set_permissions(at(file), std::fs::Permissions::from_mode(mode)).unwrap();
            for (file, before) in [("etc/apk/repositories", 0o644), ("etc/apk/world", 0o644), ("home/me", 0o755)] {
                mode(file, 0);
                assert_eq!(look(), None, "{file}");
                mode(file, before);
            }
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Every program of the comparison fails in its turn, on both sides and
    /// with the same output, after it has printed something.
    #[cfg(unix)]
    #[test]
    fn a_copy_that_could_not_be_read_is_not_the_same() {
        let dir = folder("copy");
        let (tools, new) = (dir.join("tools"), dir.join("new"));
        std::fs::create_dir_all(&tools).unwrap();
        // The arguments of the GNU programs are not known everywhere, so these stand in for them.
        for tool in ["find", "sort", "xargs", "sha256sum", "cp", "chown", "chmod", "stat", "sync"] {
            let file = tools.join(tool);
            let text = "#!/bin/sh\necho part\nNAME=${0##*/}\n\
                case \"$NAME $*\" in $FAILS) echo \"$NAME: error reading '/persist/a: secret': Input/output error\" >&2; exit 1;; esac\n";
            std::fs::write(&file, text).unwrap();
            make_runnable(&file);
        }
        let run = |fails: &str| {
            let old = dir.join("old").join(new.strip_prefix("/").unwrap());
            for folder in [&old, &new] {
                std::fs::create_dir_all(folder).unwrap();
            }
            let script = format!(
                "set -eu\nexport FAILS='{fails}'\nFROM={0}/old\nWORK={0}/work\n{MOVE}\nmove {0}/new\necho the end\n",
                dir.display()
            );
            sh(&script, &format!("{}:/usr/bin:/bin", tools.display()))
        };
        let (done, text) = run("nothing");
        assert!(done && text.contains("copied and compared: ") && text.contains("the end"), "{text}");
        for fails in [
            "find*-type?f?-printf*T@*",
            "find*!?-type?f*",
            "find*-type?c*",
            "find*-type?f?-print0",
            "find*prune?-o?-print0",
            "find*%s?n",
            "find*-exec?cp*",
            "sort*names*",
            "sort*files*",
            "sort*all*",
            "xargs*sha256sum*",
            "xargs*getfattr*",
            "sha256sum*",
            "chown*",
            "chmod*",
            "sync*",
        ] {
            let (done, text) = run(fails);
            assert!(!done, "{fails}: {text}");
            assert!(!text.contains("copied and compared") && !text.contains("the end"), "{fails}: {text}");
            assert!(!text.contains("secret") || fails == "sync*", "{fails}: {text}");
            assert!(text.contains(": Input/output error\n"), "{fails}: {text}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// `stat` or `ls` can fail with an error of the disk, or because of a folder
    /// above. That is not "there is nothing to copy".
    #[cfg(unix)]
    #[test]
    fn a_folder_that_cannot_be_looked_up_is_not_a_missing_one() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = folder("there");
        let (tools, old) = (dir.join("tools"), dir.join("old/data"));
        std::fs::create_dir_all(&tools).unwrap();
        std::fs::create_dir_all(&old).unwrap();
        let move_ = |what: &str| {
            let script = format!("set -eu\nFROM={0}/old\nWORK={0}/work\n{MOVE}\nmove {what}\necho the end\n", dir.display());
            sh(&script, &format!("{}:/usr/bin:/bin", tools.display()))
        };
        let (done, text) = move_("/data/server optional");
        assert!(done && text == "the end\n", "{text}");
        let (done, text) = move_("/data/persist");
        assert!(!done && text.contains("the old system has no /data/persist"), "{text}");
        std::fs::write(old.join("persist"), "").unwrap();
        let (done, text) = move_("/data/persist optional");
        assert!(!done && text.contains("is not a folder"), "{text}");
        std::fs::remove_file(old.join("persist")).unwrap();
        for target in [dir.as_path(), Path::new("/nowhere")] {
            std::os::unix::fs::symlink(target, old.join("persist")).unwrap();
            let (done, text) = move_("/data/persist optional");
            assert!(!done && text.contains("is not a folder"), "{text}");
            std::fs::remove_file(old.join("persist")).unwrap();
            // The same on the way to it.
            std::os::unix::fs::symlink(target, old.join("lib")).unwrap();
            let (done, text) = move_("/data/lib/server optional");
            assert!(!done && text.contains("because /data/lib is a link"), "{text}");
            std::fs::remove_file(old.join("lib")).unwrap();
        }
        // SAFETY: only asks. Root may read everything.
        if unsafe { libc::geteuid() } != 0 {
            std::fs::set_permissions(&old, std::fs::Permissions::from_mode(0o000)).unwrap();
            for what in ["/data/persist", "/data/persist optional"] {
                let (done, text) = move_(what);
                assert!(!done && text.contains("does not say whether it has /data/persist: Permission denied"), "{text}");
            }
            std::fs::set_permissions(&old, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        std::fs::write(tools.join("ls"), "#!/bin/sh\necho \"ls: $2: I/O error\" >&2\nexit 1\n").unwrap();
        make_runnable(&tools.join("ls"));
        for what in ["/data/persist", "/data/server optional"] {
            let (done, text) = move_(what);
            assert!(!done && text.contains(": I/O error") && !text.contains("the end"), "{text}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_new_system_that_somebody_stopped_is_not_used() {
        use std::{cell::Cell, time::Duration};
        let dir = folder("trial");
        let request = dir.join("stop");
        // The process looks for a request from its second turn on, takes one away, and ends two turns later.
        let run = |looks: bool, before_turn: &dyn Fn(u32)| {
            let (turn, took) = (Cell::new(0), Cell::new(None));
            let runs = || {
                turn.set(turn.get() + 1);
                before_turn(turn.get());
                if looks && took.get().is_none() && turn.get() > 1 && std::fs::remove_file(&request).is_ok() {
                    took.set(Some(turn.get()));
                }
                took.get().is_none_or(|took| turn.get() < took + 2)
            };
            let result = end_trial(&request, runs, Duration::from_millis(600)).map_err(|error| error.to_string());
            let _ = std::fs::remove_file(&request);
            result
        };
        let stop = || drop(std::fs::write(&request, "stop\n"));
        assert_eq!(run(true, &|_| {}), Ok(()));
        let stopped = Err("the new system was stopped while it was tried".to_string());
        // Somebody stops it while the request of the upgrade is still there.
        assert_eq!(run(true, &|turn| if turn == 2 { drop(std::fs::File::create_new(&request)) }), Ok(()));
        // Somebody stopped it: just now, or as well while it was ending.
        assert_eq!(run(true, &|turn| if turn == 1 { stop() }), stopped);
        assert_eq!(run(true, &|turn| if turn == 4 { stop() }), stopped);
        // It has taken that request already, and is ending or gone.
        let ending = Cell::new(3);
        let ends = || {
            ending.set(ending.get() - 1);
            ending.get() > 0
        };
        assert_eq!(end_trial(&request, ends, Duration::from_secs(5)).map_err(|error| error.to_string()), stopped);
        assert_eq!(end_trial(&request, || false, Duration::ZERO).map_err(|error| error.to_string()), stopped);
        assert!(!request.exists());
        assert_eq!(run(false, &|_| {}), Err("the new system does not stop".to_string()));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_missing_package_needs_an_agreement_of_its_own() {
        let new = packages();
        for (entry, there) in [
            ("fish", true),
            ("cmd:fish", true),
            ("postgresql", true),
            ("fish=4.0-r1", true),
            ("fish=3.7-r0", false),
            ("fish>3", false),
            ("fish~4.0", false),
            ("fish@edge", false),
            ("!fish", false),
            (".mine", false),
            ("fis", false),
            ("", false),
        ] {
            assert_eq!(new.has(entry), there, "{entry}");
        }
        let entries = ["fish", "postgresql15=15.1-r0", "old"].map(String::from);
        let sorted = || sort(entries.to_vec(), &vm(|_| {}), &crate::alpine::CURRENT, &new);
        assert_eq!((sorted().kept.len(), sorted().lost.len()), (1, 2));
        let error = agreed(sorted(), &["old".into()]).unwrap_err().to_string();
        assert!(error.contains("--without 'postgresql15=15.1-r0'") && !error.contains("old"), "{error}");
        assert!(agreed(sorted(), &["other".into()]).unwrap_err().to_string().contains("was not added"));
        assert_eq!(agreed(sorted(), &entries[1..]).unwrap(), ["fish"]);
        assert!(agreed(sorted(), &entries).unwrap().is_empty());
    }

    #[test]
    fn a_person_knows_all_before_the_yes() {
        let found = found(ANSWER).unwrap();
        let text = before("x", &found, &["fish".into()], &["postgresql15=15.1-r0".into()], 4 * GB, 90 * GB);
        for part in [
            "from Alpine 3.21.10 to 3.23.",
            "about 4 minutes",
            "needs 6.0 GB of free space. 90.0 GB are free",
            "with the secrets in it. It gets no security fixes",
            "appliance vm upgrade --name x --back",
            "appliance vm upgrade --name x --delete-old",
            "installed again: fish\n",
            "only in the old system: postgresql15=15.1-r0\n",
            "https://packages.example/alpine",
            "/home/me (2)",
        ] {
            assert!(text.contains(part), "{part}: {text}");
        }
        assert!(enough_space(needed(4 * GB), 6 * GB).is_ok());
        let error = enough_space(needed(4 * GB), 5 * GB).unwrap_err().to_string();
        assert!(error.contains("6.0 GB are needed, 5.0 GB are free. Nothing was changed"), "{error}");
        let text = after("x", GB, &day(std::time::UNIX_EPOCH));
        assert!(text.contains("copy of your data from 1970-01-01, and gets no security fixes"), "{text}");
        assert_eq!(shown("a\u{1b}[31mb\n"), "a[31mb");
    }

    /// So that none of them is named as a file of the person.
    #[test]
    fn it_knows_the_files_that_a_start_writes() {
        let code = [include_str!("guest.rs"), include_str!("backend/wsl.rs")].concat();
        let mut seen = 0;
        for folder in ["/etc/profile.d/", "/etc/sudoers.d/", "/usr/local/bin/", "/etc/appliance/"] {
            for (at, _) in code.match_indices(folder) {
                let end = code[at + folder.len()..].find(|c: char| !(c.is_ascii_alphanumeric() || "-_.".contains(c)));
                let file = code[at..at + folder.len() + end.unwrap_or(0)].trim_end_matches('.');
                if file != folder {
                    assert!(is_ours(file), "{file}");
                    seen += 1;
                }
            }
        }
        assert!(seen > 20, "{seen}");
    }

    /// Exactly these: with one more, a package of a person would be lost.
    #[test]
    fn it_knows_the_packages_that_a_start_installs() {
        // Git on Windows gives it other line ends.
        let code = include_str!("backend/wsl.rs").replace("\r\n", "\n");
        let base = code.split("const WSL_BASE_PACKAGE_PROVISION").nth(1).unwrap().split("\"#;").next().unwrap();
        let arm = [&[DOCKER_ON_ARM], DOCKER].concat();
        for (script, ours) in [
            (base, BASE),
            (crate::guest::DEV_PROVISION, DEVELOPMENT),
            (crate::guest::DOCKER_PROVISION, &arm),
            (crate::guest::BUILDKIT_PROVISION, CLUSTER),
        ] {
            let mut installed = Vec::new();
            for line in script.replace("\\\n", " ").lines().filter(|line| !line.trim_start().starts_with('#')) {
                let Some((_, command)) = line.split_once("apk add ") else { continue };
                let words = command.split([';', '|']).next().unwrap().split_whitespace();
                installed.extend(words.filter(|word| !word.starts_with("--") && *word != "300").map(str::to_string));
            }
            let mut ours = ours.to_vec();
            ours.sort();
            installed.sort();
            assert_eq!(installed, ours);
        }
    }

    #[test]
    fn the_scripts_take_only_names_that_were_checked() {
        assert!(meeting_place("../../x").is_err());
        assert!(meeting_place(&"g".repeat(32)).is_err());
        let place = meeting_place(&"0a".repeat(16)).unwrap();
        for script in [share(&place), unshare(&place), copy(&place), check(true, true), LOOK.to_string()] {
            assert!(!script.contains("__"), "{script}");
            #[cfg(unix)]
            {
                let out = std::process::Command::new("/bin/sh").args(["-n", "-c", &script]).output().unwrap();
                assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            }
        }
        // Read-only before it is shared, and looked at again where it is read.
        let share = share(&place);
        let at = |text: &str| share.find(text).unwrap();
        assert!(at("remount,bind,ro,nosuid,nodev,noexec \"$OWN\"") < at("mount --bind \"$OWN\" \"$OUT/files\""));
        assert!(copy(&place).find("could be changed").unwrap() < copy(&place).find("cp -a").unwrap());
        for wrong in ["-x", "a b", "a'", "$(x)", "a;b", "a\n"] {
            assert!(install(&[wrong.into()]).is_err(), "{wrong}");
        }
        assert_eq!(install(&["fish".into(), "g++".into()]).unwrap(), "apk add --no-progress 'fish' 'g++'");
    }
}
