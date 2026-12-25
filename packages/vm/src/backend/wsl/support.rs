//! What VMs on Windows can do. Built on every system, for the docs. The
//! Windows VM job tries each `Available` here on a real VM.

use crate::capabilities::{Capability, Capability::*, Support, Support::*};

pub const fn support(capability: Capability) -> Support {
    match capability {
        Start | Stop | RunCommand | Terminal | Sessions | SharedFolders => Available,
        VmSize => Unavailable(
            "WSL has one size for all its VMs. Set it under `[wsl2]` in `%USERPROFILE%\\.wslconfig`; it applies the next time WSL starts.",
        ),
        CopyFiles => Unavailable("Not built for Windows yet. A shared folder works."),
        DevPorts => {
            Unavailable("Not built for Windows yet. WSL may forward some ports itself; the engine does not check.")
        }
        ShortAddresses => Unavailable("Not built for Windows yet."),
        AgentSignIn => Unavailable(
            "VMs share one network address on Windows, so the engine cannot tell which one is asking for the credential.",
        ),
        MemoryReturn => Unknown("WSL decides this for all its VMs together; the engine does not check."),
    }
}
