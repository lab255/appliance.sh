# Install Appliance

## With the install script

The scripts are files of each release, from the first release that contains them.

macOS and Linux:

```sh
curl -fsSL https://github.com/lab255/appliance.sh/releases/latest/download/install.sh | sh
```

Windows, in PowerShell:

```powershell
irm https://github.com/lab255/appliance.sh/releases/latest/download/install.ps1 | iex
```

| System                            | What it installs                                                                                      | VMs            |
| --------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------- |
| macOS 13 or later, Apple or Intel | The desktop app in `/Applications` or `~/Applications`, and the `appliance` command in `~/.local/bin` | Yes            |
| Windows 11, Intel or AMD          | The desktop app with the `appliance` command, in `%LOCALAPPDATA%\Appliance`, for your user            | Yes, with WSL2 |
| Linux with glibc, x64 or arm64    | The `appliance` command in `~/.local/bin`. It works with an Appliance server                          | Not yet        |

Anything else is refused before a change: an older macOS or Windows, Windows on
ARM, Alpine Linux and other systems with musl, and other processors.

Run the script again to update. It asks you to close the app, and never closes it
itself. It needs no sudo and no administrator, sends no data, and does not touch
your VMs, apps, logins or settings in `~/.appliance`. On Windows it only tells you
when WSL2 is missing.

The command has to be in your `PATH`. If its folder is not, the script adds one
line to the file of your shell, or on Windows the folder to the `PATH` of your
user, and shows it.

### Settings

Set these as environment variables, for example
`curl … | APPLIANCE_VERSION=1.70.0 sh`, or `$env:APPLIANCE_VERSION = '1.70.0'`
before the command in PowerShell.

| Variable            | Meaning                                                  |
| ------------------- | -------------------------------------------------------- |
| `APPLIANCE_VERSION` | Install this version instead of the latest one           |
| `APPLIANCE_NO_PATH` | `1` leaves the `PATH` alone, and shows what to add       |
| `APPLIANCE_BIN_DIR` | The folder for the `appliance` command (macOS and Linux) |
| `APPLIANCE_APP_DIR` | The folder for `Appliance.app` (macOS)                   |

### Remove it

- macOS: delete `Appliance.app`, `~/.local/bin/appliance`, and the line in your shell file.
- Linux: delete `~/.local/bin/appliance` and the line in your shell file.
- Windows: uninstall Appliance in the Windows settings, and take the folder out of your `PATH`.

Your VMs and settings stay in `~/.appliance`.

## With npm or pnpm

This installs only the `appliance` command. See the [README](../README.md#quickstart)
for the commands and for what a VM needs.

## What is checked

|                      | SHA-256 checksum of the release | Signature                                                |
| -------------------- | ------------------------------- | -------------------------------------------------------- |
| macOS app            | Yes                             | Developer ID of Lab255, and that Apple notarized the app |
| Windows installer    | Yes                             | Authenticode, signed by Lab255                           |
| Linux program        | Yes                             | None yet                                                 |
| CLI from npm or pnpm | Yes                             | None yet, except for the package itself (npm provenance) |

Without a match, nothing is installed. A checksum finds a damaged or incomplete
download. It comes from the same release as the file, so it does **not** protect
against somebody who can change the release. Only a signature does that. The
scripts themselves come from the release too, over HTTPS.
