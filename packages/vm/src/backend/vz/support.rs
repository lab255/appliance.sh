//! What VMs on macOS can do. Built on every system, for the docs.

use crate::capabilities::{Capability, Capability::*, Support, Support::*};

pub const fn support(capability: Capability) -> Support {
    match capability {
        Start | Stop | RunCommand | Terminal | Sessions | SharedFolders | VmSize | CopyFiles | DevPorts
        | ShortAddresses | AgentSignIn => Available,
        MemoryReturn => Unavailable("A VM keeps the memory it has used until it stops."),
    }
}
