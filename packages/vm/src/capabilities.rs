//! What the engine can do on each system, for `appliance-vm capabilities`.
//!
//! Each backend declares its own answers, in the change that builds the thing
//! (`support` in `backend/`). The engine asks for them where its behaviour
//! depends on one, the CLI reads them as JSON, and docs/capabilities.md is
//! written from them. Tests hold them to what is really there.
//!
//! A system's answers hold when it can run VMs at all, which the backend finds
//! out (`VmBackend::readiness`); `report` puts the two together. Nothing
//! here says how well VMs are kept apart: that differs per running VM.

use crate::backend;
use anyhow::Result;
use serde::Serialize;

/// Goes up when the meaning of a field, a status or a name changes. New names
/// can appear without it, and a name that is missing means "unknown".
const FORMAT_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Vz,
    Wsl,
    Kvm,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Capability {
    Start,
    Stop,
    RunCommand,
    Terminal,
    Sessions,
    SharedFolders,
    VmSize,
    CopyFiles,
    DevPorts,
    ShortAddresses,
    AgentSignIn,
    MemoryReturn,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Support {
    Available,
    Unavailable(&'static str),
    /// The engine cannot tell. Never used to soften a no.
    Unknown(&'static str),
}

use Capability::*;
use Platform::*;
use Support::*;

impl Capability {
    pub const ALL: [Capability; 12] = [
        Start,
        Stop,
        RunCommand,
        Terminal,
        Sessions,
        SharedFolders,
        VmSize,
        CopyFiles,
        DevPorts,
        ShortAddresses,
        AgentSignIn,
        MemoryReturn,
    ];

    /// Stable: other programs look capabilities up by it.
    pub const fn name(self) -> &'static str {
        match self {
            Start => "start",
            Stop => "stop",
            RunCommand => "run-command",
            Terminal => "terminal",
            Sessions => "sessions",
            SharedFolders => "shared-folders",
            VmSize => "vm-size",
            CopyFiles => "copy-files",
            DevPorts => "dev-ports",
            ShortAddresses => "short-addresses",
            AgentSignIn => "agent-sign-in",
            MemoryReturn => "memory-return",
        }
    }
}

impl Platform {
    pub const HERE: Platform = if cfg!(target_os = "macos") {
        Vz
    } else if cfg!(target_os = "windows") {
        Wsl
    } else {
        Kvm
    };

    /// The name of its backend.
    pub const fn name(self) -> &'static str {
        match self {
            Vz => "vz",
            Wsl => "wsl",
            Kvm => "kvm",
        }
    }

    /// What this engine can do there, once that computer can run VMs.
    pub const fn support(self, capability: Capability) -> Support {
        match self {
            Vz => backend::vz_support::support(capability),
            Wsl => backend::wsl_support::support(capability),
            Kvm => backend::kvm::support(capability),
        }
    }
}

/// The version of Appliance this was built with, so that two engines can be
/// compared. `--version` says the crate's, which never changes. Every package is
/// released with the same version, and this one is always in the source.
fn engine_version() -> String {
    let package: serde_json::Value =
        serde_json::from_str(include_str!("../../cli/package.json")).expect("the CLI's package.json is JSON");
    package["version"].as_str().expect("the CLI's package.json has a version").to_string()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    format_version: u32,
    engine_version: String,
    backend: &'static str,
    capabilities: Vec<Entry>,
}

#[derive(Debug, Serialize)]
struct Entry {
    name: &'static str,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

/// `readiness` is the backend's own answer for this computer and build. Unless
/// VMs can start, nothing past starting can be told.
pub fn report(platform: Platform, readiness: Result<Option<&str>>) -> Report {
    let (blocked, doubt) = match readiness {
        Ok(doubt) => (None, doubt),
        Err(error) => (Some(format!("{error:#}")), None),
    };
    let capabilities = Capability::ALL
        .into_iter()
        .map(|capability| {
            let (status, reason) = match (platform.support(capability), &blocked, doubt) {
                (Unavailable(why), ..) => ("unavailable", Some(why.to_string())),
                (Unknown(why), ..) => ("unknown", Some(why.to_string())),
                (Available, Some(why), _) if capability == Start => ("unavailable", Some(why.clone())),
                (Available, Some(why), _) => ("unknown", Some(format!("VMs cannot start here: {why}"))),
                (Available, None, Some(doubt)) => ("unknown", Some(doubt.to_string())),
                (Available, None, None) => ("available", None),
            };
            Entry { name: capability.name(), status, reason }
        })
        .collect();
    Report { format_version: FORMAT_VERSION, engine_version: engine_version(), backend: platform.name(), capabilities }
}

impl std::fmt::Display for Report {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        for Entry { name, status, reason } in &self.capabilities {
            let reason = reason.as_deref().unwrap_or_default();
            writeln!(f, "{}", format!("{name:<16} {status:<12} {reason}").trim_end())?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::platform_backend;

    const DOC: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../docs/capabilities.md");
    const BEGIN: &str = "<!-- Written by `UPDATE_DOCS=1 cargo test capabilities` in packages/vm. Do not edit. -->\n\n";
    const END: &str = "\n<!-- End of the written part. -->";
    const SYSTEMS: [(&str, Platform); 3] = [("macOS", Vz), ("Windows", Wsl), ("Linux", Kvm)];

    fn means(capability: Capability) -> &'static str {
        match capability {
            Start => "Create and start a VM",
            Stop => "Stop a VM and keep what is in it",
            RunCommand => "Run one command in a VM and get its output and exit code",
            Terminal => "Open an interactive shell in a VM",
            Sessions => "Leave a terminal and come back to it later",
            SharedFolders => "Use a folder of this computer inside a VM",
            VmSize => "Give one VM its own processors, memory and disk size",
            CopyFiles => "Copy a file into or out of a VM without a shared folder",
            DevPorts => "Open a development server in a VM at `localhost` here",
            ShortAddresses => "Open a VM at `http://<vm>.appliance.localhost`",
            AgentSignIn => "Let a coding agent in a VM use a credential kept on this computer",
            MemoryReturn => "Give memory a running VM no longer needs back to this computer",
        }
    }

    /// Columns are padded the way prettier wants them.
    fn table(rows: &[Vec<String>]) -> String {
        let widths: Vec<usize> =
            (0..rows[0].len()).map(|column| rows.iter().map(|row| row[column].len()).max().unwrap()).collect();
        let line = |cells: Vec<String>| format!("| {} |\n", cells.join(" | "));
        let padded = |row: &Vec<String>| line(row.iter().zip(&widths).map(|(cell, w)| format!("{cell:<w$}")).collect());
        let rule = line(widths.iter().map(|w| "-".repeat(*w)).collect());
        rows.iter().enumerate().map(|(i, row)| if i == 0 { padded(row) + &rule } else { padded(row) }).collect()
    }

    fn written() -> String {
        let row = |cells: &[&str]| cells.iter().map(|cell| cell.to_string()).collect::<Vec<_>>();
        let mut answers = vec![row(&["Name", "What it means", "macOS", "Windows", "Linux"])];
        for capability in Capability::ALL {
            let mut cells = row(&[&format!("`{}`", capability.name()), means(capability)]);
            cells.extend(SYSTEMS.map(|(_, platform)| {
                match platform.support(capability) {
                    Available => "yes",
                    Unavailable(_) => "no",
                    Unknown(_) => "unknown",
                }
                .to_string()
            }));
            answers.push(cells);
        }
        let mut reasons = vec![row(&["System", "Name", "Why not"])];
        for (system, platform) in SYSTEMS {
            for capability in Capability::ALL {
                let (Unavailable(why) | Unknown(why)) = platform.support(capability) else { continue };
                // One reason for a whole system is said once.
                if !reasons.iter().any(|row| row[0] == system && row[2] == why) {
                    let all = Capability::ALL.iter().all(|c| platform.support(*c) == Unavailable(why));
                    let name = if all { "all of them".to_string() } else { format!("`{}`", capability.name()) };
                    reasons.push(row(&[system, &name, why]));
                }
            }
        }
        format!("{}\n{}", table(&answers), table(&reasons))
    }

    #[test]
    fn the_docs_say_the_same() {
        let doc = std::fs::read_to_string(DOC).unwrap().replace("\r\n", "\n");
        let (before, rest) = doc.split_once(BEGIN).expect("the start mark");
        let (found, after) = rest.split_once(END).expect("the end mark");
        let written = written();
        if std::env::var_os("UPDATE_DOCS").is_some() {
            std::fs::write(DOC, format!("{before}{BEGIN}{written}{END}{after}")).unwrap();
            return;
        }
        assert_eq!(found, written, "docs/capabilities.md is out of date: run `UPDATE_DOCS=1 cargo test capabilities`");
    }

    /// The list against what is compiled for the system this runs on.
    #[test]
    fn the_list_matches_this_build() {
        let here = |capability| Platform::HERE.support(capability) == Available;
        assert_eq!(platform_backend().name(), Platform::HERE.name());
        // `ports::spawn`, its agent's relay and `gateway` exist only there.
        assert_eq!(here(CopyFiles), cfg!(target_os = "macos"));
        assert_eq!(here(DevPorts), cfg!(target_os = "macos"));
        assert_eq!(here(ShortAddresses), cfg!(target_os = "macos"));
        if !here(Start) {
            assert!(platform_backend().availability().is_err());
        }
    }

    #[test]
    fn a_computer_that_cannot_start_vms_leaves_the_rest_unknown() {
        let report = report(Wsl, Err(anyhow::anyhow!("WSL is not installed")));
        for entry in &report.capabilities {
            let capability = Capability::ALL.into_iter().find(|c| c.name() == entry.name).unwrap();
            let expected = match (capability, Wsl.support(capability)) {
                (Start, _) | (_, Unavailable(_)) => "unavailable",
                _ => "unknown",
            };
            assert_eq!(entry.status, expected, "{}", entry.name);
            assert!(entry.reason.is_some(), "{}", entry.name);
        }
        assert_eq!(report.capabilities[0].reason.as_deref(), Some("WSL is not installed"));
    }

    #[test]
    fn a_doubt_leaves_starting_unknown_too() {
        let report = report(Wsl, Ok(Some("Windows does not say.")));
        for entry in &report.capabilities {
            let capability = Capability::ALL.into_iter().find(|c| c.name() == entry.name).unwrap();
            if Wsl.support(capability) == Available {
                assert_eq!((entry.status, entry.reason.as_deref()), ("unknown", Some("Windows does not say.")));
            }
        }
        assert_eq!(report.capabilities[0].status, "unknown");
    }

    #[test]
    fn it_says_which_version_of_appliance_the_engine_is_from() {
        let report = serde_json::to_value(report(Vz, Ok(None))).unwrap();
        let version = report["engineVersion"].as_str().unwrap();
        let parts: Vec<u32> = version.split('.').map(|part| part.parse().unwrap()).collect();
        assert!(parts.len() == 3 && parts[0] >= 1, "{version}");
    }

    #[test]
    fn a_no_known_beforehand_is_not_replaced_by_the_state_of_the_computer() {
        let report = report(Kvm, Err(anyhow::anyhow!("/dev/kvm not present")));
        for entry in &report.capabilities {
            assert_eq!(entry.status, "unavailable");
            assert_eq!(entry.reason.as_deref(), Some("The engine cannot run VMs on Linux yet."));
        }
    }
}
