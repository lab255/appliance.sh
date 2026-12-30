//! The Alpine Linux releases that VMs are made of.
//!
//! On macOS a VM's root is built again at every start, so every VM runs
//! `CURRENT`. What a VM saved when it was created may still name an older
//! release; `image` and `cmdline` give today's answer and leave the saved
//! settings as they are, so that an older Appliance can still start the VM.
//!
//! On Windows the root is a WSL distro that stays. A VM keeps the release it
//! was made with: packages of two releases do not work together.

/// One release branch, with the packages the Runtime installs from it.
#[derive(Debug, PartialEq, Eq)]
pub struct Release {
    pub branch: &'static str,
    pub runtime_world: &'static [&'static str],
}

/// The version of the boot files and of the Windows root filesystem. Changing
/// it is a deliberate step: all their hashes change with it.
pub const VERSION: &str = "3.23.8";

/// Alpine keeps only the newest build of a package in a branch that still gets
/// fixes. So these are lowest versions: the ones that were tested. An exact one
/// would be gone after the next fix, and the Runtime could not be installed any
/// more. `apk` checks them, and the signature, inside the VM.
///
/// Raise them before each release (docs/release.md): an older copy of Alpine's
/// packages is refused only as far as this list goes.
pub const CURRENT: Release = Release {
    branch: "v3.23",
    runtime_world: &[
        "alpine-base>=3.23.8-r0",
        "e2fsprogs>=1.47.3-r0",
        "ca-certificates>=20261020-r0",
        "busybox-extras>=1.37.0-r34",
        "socat>=1.8.1.3-r0",
        "sudo>=1.9.17_p2-r0",
        "tmux>=3.6-r0",
        "libstdc++>=15.2.0-r2",
        "libgcc>=15.2.0-r2",
        "unzip>=6.0-r16",
        "containerd>=2.2.0-r8",
        "containerd-ctr>=2.2.0-r8",
        "runc>=1.4.5-r0",
        "iproute2>=6.17.0-r0",
        "nftables>=1.1.5-r2",
        "jq>=1.8.2-r0",
        // Alpine's init adds openssl when it verifies the modloop, outside
        // /etc/apk/world. The CLI and both libraries come from one build: a
        // newer socat against an older libssl does not start.
        "openssl>=3.5.10-r0",
        "libssl3>=3.5.10-r0",
        "libcrypto3>=3.5.10-r0",
        // Part of every VM, and named here only for a lowest version.
        "musl>=1.2.5-r25",
        "zlib>=1.4-r0",
    ],
};

/// For Windows VMs that were made with it. Its builds do not change, so they can
/// be named exactly.
pub const V3_21: Release = Release {
    branch: "v3.21",
    runtime_world: &[
        "alpine-base=3.21.10-r0",
        "e2fsprogs=1.47.1-r1",
        "ca-certificates=20261020-r0",
        "busybox-extras=1.37.0-r15",
        "socat=1.8.1.3-r0",
        "sudo=1.9.17_p1-r0",
        "tmux=3.5a-r0",
        "libstdc++=14.2.0-r4",
        "libgcc=14.2.0-r4",
        "unzip=6.0-r15",
        "containerd=2.0.0-r5",
        "containerd-ctr=2.0.0-r5",
        "runc=1.2.2-r5",
        "iproute2=6.11.0-r0",
        "nftables=1.1.1-r0",
        "jq=1.8.2-r0",
        "openssl=3.3.7-r2",
        "libssl3=3.3.7-r2",
        "libcrypto3=3.3.7-r2",
    ],
};

/// The release of a VM, from its `/etc/alpine-release`.
#[cfg(any(target_os = "windows", test))]
pub fn release_of(version: &str) -> Option<&'static Release> {
    let version = version.trim();
    [&CURRENT, &V3_21].into_iter().find(|release| {
        version
            .strip_prefix(&release.branch[1..])
            .is_some_and(|rest| rest.starts_with('.'))
    })
}

/// The image to boot for the one a VM saved.
pub fn image(saved: &str) -> &str {
    match saved {
        "alpine-3.21.3" => crate::images::DEFAULT_IMAGE,
        "appliance-runtime-alpine-3.21.3" => crate::images::RUNTIME_IMAGE,
        other => other,
    }
}

/// The kernel command line to boot with, for the one a VM saved: that names
/// the branch the root is installed from, which has to match the image.
#[cfg_attr(target_os = "windows", allow(dead_code))]
pub fn cmdline(saved: &str) -> String {
    let repository = |release: &Release| format!("/alpine/{}/main", release.branch);
    saved.replace(&repository(&V3_21), &repository(&CURRENT))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_vm_of_the_old_release_boots_the_current_one() {
        // As Appliance 1.70 saved them.
        let saved = "console=hvc0 ip=dhcp alpine_repo=https://dl-cdn.alpinelinux.org/alpine/v3.21/main modloop=/media/vdb/boot/modloop-virt";
        assert_eq!(cmdline(saved), crate::guest::guest_cmdline());
        assert_eq!(image("alpine-3.21.3"), crate::images::DEFAULT_IMAGE);
        assert_eq!(
            image("appliance-runtime-alpine-3.21.3"),
            crate::images::RUNTIME_IMAGE
        );
        for current in [crate::images::DEFAULT_IMAGE, crate::images::RUNTIME_IMAGE] {
            assert_eq!(image(current), current);
            assert!(current.ends_with(VERSION));
        }
        for current in [
            crate::guest::guest_cmdline(),
            crate::guest::runtime_guest_cmdline(),
        ] {
            assert_eq!(cmdline(&current), current);
        }
        // Not ours to guess.
        assert_eq!(image("alpine-3.20.1"), "alpine-3.20.1");
    }

    #[test]
    fn a_windows_vm_keeps_its_release() {
        assert_eq!(release_of("3.21.3\n"), Some(&V3_21));
        assert_eq!(release_of("3.21.10"), Some(&V3_21));
        assert_eq!(release_of(VERSION), Some(&CURRENT));
        for unknown in ["", "3.22.8", "3.2", "3.210.1", "edge"] {
            assert_eq!(release_of(unknown), None, "{unknown}");
        }
    }

    #[test]
    fn both_releases_install_the_same_packages() {
        let split = |release: &'static Release, sign: &str| -> Vec<(&str, &str)> {
            release
                .runtime_world
                .iter()
                .map(|entry| entry.split_once(sign).expect(entry))
                .collect()
        };
        let (current, old) = (split(&CURRENT, ">="), split(&V3_21, "="));
        let names = |world: &[(&'static str, &'static str)]| -> Vec<&'static str> {
            world.iter().map(|(name, _)| *name).collect()
        };
        let (shared, added) = current.split_at(old.len());
        assert_eq!(names(shared), names(&old));
        assert_eq!(names(added), ["musl", "zlib"]);
        for world in [current, old] {
            let version = |name| world.iter().find(|entry| entry.0 == name).unwrap().1;
            assert_eq!(version("libssl3"), version("openssl"));
            assert_eq!(version("libcrypto3"), version("openssl"));
            assert_eq!(version("containerd-ctr"), version("containerd"));
        }
    }
}
