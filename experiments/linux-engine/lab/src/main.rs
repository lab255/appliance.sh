//! Experiment glue. Two commands:
//!
//!   engine-lab media <vm>            build what vz gets: kernel, initramfs,
//!                                    data disk, boot media, control-plane disk
//!   engine-lab net <vm> <opts> -- <engine command>
//!                                    own the host end of the guest's network
//!                                    link with the product's netstack, and run
//!                                    the engine as an unprivileged child
#![allow(dead_code, unused_imports, unused_macros)]

#[path = "../../../../packages/vm/src/backend/mod.rs"]
mod backend;
#[path = "../../../../packages/vm/src/bringup.rs"]
mod bringup;
#[path = "../../../../packages/vm/src/control_plane.rs"]
mod control_plane;
#[path = "../../../../packages/vm/src/creds.rs"]
mod creds;
#[path = "../../../../packages/vm/src/egress.rs"]
mod egress;
#[path = "../../../../packages/vm/src/fs_acl.rs"]
mod fs_acl;
#[path = "../../../../packages/vm/src/guest.rs"]
mod guest;
#[path = "../../../../packages/vm/src/guest_exec.rs"]
mod guest_exec;
#[path = "../../../../packages/vm/src/images.rs"]
mod images;
#[path = "../../../../packages/vm/src/mint.rs"]
mod mint;
#[path = "../../../../packages/vm/src/mitm.rs"]
mod mitm;
#[path = "../../../../packages/vm/src/net.rs"]
mod net;
#[path = "../../../../packages/vm/src/netstack/mod.rs"]
mod netstack;
#[path = "../../../../packages/vm/src/network_lease.rs"]
mod network_lease;
#[path = "../../../../packages/vm/src/ports.rs"]
mod ports;
#[path = "../../../../packages/vm/src/profiles.rs"]
mod profiles;
#[path = "../../../../packages/vm/src/release_pin.rs"]
mod release_pin;
#[path = "../../../../packages/vm/src/runtime_forward.rs"]
mod runtime_forward;
#[path = "../../../../packages/vm/src/shell.rs"]
mod shell;
#[path = "../../../../packages/vm/src/spec.rs"]
mod spec;
#[path = "../../../../packages/vm/src/store.rs"]
mod store;
#[path = "../../../../packages/vm/src/traffic.rs"]
mod traffic;
#[path = "../../../../packages/vm/src/wsl_config.rs"]
mod wsl_config;

mod link;
#[cfg(target_os = "linux")]
mod vunet;

use anyhow::{bail, Context, Result};

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("media") => media(args.get(1).context("vm name")?),
        Some("net") => link::run(&args[1..]),
        _ => bail!("usage: engine-lab media <vm> | net <vm> [options] -- <command>"),
    }
}

/// The Runtime profile: the one product profile that runs behind the netstack
/// today, and the only one whose first boot needs no packages from the network.
fn media(name: &str) -> Result<()> {
    let mut spec = spec::VmSpec::runtime_defaults(name);
    spec.mac = "02:41:50:00:00:02".into();
    store::save_spec(&spec)?;
    let paths = spec::VmPaths::for_name(name);
    let data = store::ensure_disk(&spec)?;
    let control = store::ensure_control_plane_disk(&spec)?;
    let image = images::ensure_image(&spec.image)?;
    let media = guest::build_boot_media(
        &paths.dir,
        spec.registry_port,
        spec.dev,
        None,
        spec.docker,
        spec.egress_port,
        spec.agent_only,
        spec.cluster,
        spec.host_port,
        "",
    )?;
    println!(
        "{}",
        serde_json::json!({
            "kernel": image.kernel, "initramfs": image.initramfs, "cmdline": spec.cmdline,
            "data": data, "media": media.image, "control": control,
            "mac": spec.mac, "cpus": spec.cpus, "memoryMib": spec.memory_mib,
        })
    );
    Ok(())
}
