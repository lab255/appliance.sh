# What works on each system

`appliance-vm capabilities` lists what the VM engine can do on the computer it runs on. It needs no VM and no special rights, and changes nothing. Programs should ask it, with `--json`, instead of checking which system they are on.

```json
{
  "formatVersion": 1,
  "engineVersion": "1.70.0",
  "backend": "vz",
  "capabilities": [
    { "name": "start", "status": "available" },
    { "name": "memory-return", "status": "unavailable", "reason": "…" }
  ]
}
```

- `status` is `available`, `unavailable` or `unknown`. The last two come with a `reason`.
- `unknown` means the engine cannot tell. When a computer cannot start VMs, for example because WSL is not installed, `start` is `unavailable` and what depends on it is `unknown`. When the system does not show whether VMs can start, `start` is `unknown` too; starting one is still worth a try.
- `engineVersion` is the version of Appliance the engine is from. An engine that does not say is from 1.70.0 or before.
- Names keep their meaning. New ones can be added without a new `formatVersion`, so treat a missing name as `unknown`.

It speaks for the engine, not for one VM. A VM made without development tools has no `dev-ports`, and `short-addresses` also need port 80 to be free; `appliance-vm ports <vm>` shows what a running VM has. How far a VM is kept from the network and from other VMs also differs per VM, and is not listed here.

## The list

This is what the engine supports on a computer that can run VMs.

<!-- Written by `UPDATE_DOCS=1 cargo test capabilities` in packages/vm. Do not edit. -->

| Name              | What it means                                                     | macOS | Windows | Linux |
| ----------------- | ----------------------------------------------------------------- | ----- | ------- | ----- |
| `start`           | Create and start a VM                                             | yes   | yes     | no    |
| `stop`            | Stop a VM and keep what is in it                                  | yes   | yes     | no    |
| `run-command`     | Run one command in a VM and get its output and exit code          | yes   | yes     | no    |
| `terminal`        | Open an interactive shell in a VM                                 | yes   | yes     | no    |
| `sessions`        | Leave a terminal and come back to it later                        | yes   | yes     | no    |
| `shared-folders`  | Use a folder of this computer inside a VM                         | yes   | yes     | no    |
| `vm-size`         | Give one VM its own processors, memory and disk size              | yes   | no      | no    |
| `copy-files`      | Copy a file into or out of a VM without a shared folder           | yes   | no      | no    |
| `dev-ports`       | Open a development server in a VM at `localhost` here             | yes   | no      | no    |
| `short-addresses` | Open a VM at `http://<vm>.appliance.localhost`                    | yes   | no      | no    |
| `agent-sign-in`   | Let a coding agent in a VM use a credential kept on this computer | yes   | no      | no    |
| `memory-return`   | Give memory a running VM no longer needs back to this computer    | no    | unknown | no    |

| System  | Name              | Why not                                                                                                                     |
| ------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------- |
| macOS   | `memory-return`   | A VM keeps the memory it has used until it stops.                                                                           |
| Windows | `vm-size`         | WSL has one size for all its VMs. Set it under `[wsl2]` in `%USERPROFILE%\.wslconfig`; it applies the next time WSL starts. |
| Windows | `copy-files`      | Not built for Windows yet. A shared folder works.                                                                           |
| Windows | `dev-ports`       | Not built for Windows yet. WSL may forward some ports itself; the engine does not check.                                    |
| Windows | `short-addresses` | Not built for Windows yet.                                                                                                  |
| Windows | `agent-sign-in`   | VMs share one network address on Windows, so the engine cannot tell which one is asking for the credential.                 |
| Windows | `memory-return`   | WSL decides this for all its VMs together; the engine does not check.                                                       |
| Linux   | all of them       | The engine cannot run VMs on Linux yet.                                                                                     |

<!-- End of the written part. -->

On Windows, [a CI job](../.github/workflows/windows-vm.yml) starts real VMs and fails when the list there differs from what it tried. On macOS, [a CI job](../.github/workflows/mac-vm.yml) starts real VMs on an Intel Mac, but does not compare the list.
