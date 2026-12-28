# Install Appliance

## With the install script

macOS and Linux:

```sh
curl -fsSL https://appliance.sh/install | sh
```

Windows, in PowerShell:

```powershell
irm https://appliance.sh/install.ps1 | iex
```

The website serves [`install.sh`](../scripts/install/install.sh) and
[`install.ps1`](../scripts/install/install.ps1) from this repository. They install
version 1.69.2 or later.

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

It replaces only what it knows: the Appliance app of Lab255, and a command that it
put there itself. On macOS, that is any link to the command inside an
`Appliance.app`, also one that you made: it then points to the app that the script
installed. On Linux it remembers the checksum of that command in
`~/.local/bin/.appliance.sha256`. If something else has the place, or the command
was changed, it stops and says so.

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
- Linux: delete `~/.local/bin/appliance`, `~/.local/bin/.appliance.sha256`, and the line in your shell file.
- Windows: uninstall Appliance in the Windows settings, and take the folder out of your `PATH`.

Your VMs and settings stay in `~/.appliance`.

## With npm or pnpm

This installs only the `appliance` command. See the [README](../README.md#quickstart)
for the commands and for what a VM needs.

## What is checked

|                      | Signed list of the release | Second signature                                         |
| -------------------- | -------------------------- | -------------------------------------------------------- |
| macOS app            | Yes                        | Developer ID of Lab255, and that Apple notarized the app |
| Windows installer    | Yes                        | Authenticode, by Lab255 with Microsoft Trusted Signing   |
| Linux program        | Yes                        | None                                                     |
| CLI from npm or pnpm | Yes                        | None                                                     |

Each release has a list with the size and the SHA-256 checksum of its files, and a
signature for the list. The scripts and the npm package contain the public key for it.
They check the signature first, then that the list is for the right version, and then
the file. If anything does not match, they install nothing.

This finds files that somebody changed in the release. It does **not** protect against
somebody who

- can change the website that the scripts come from, or the npm package. The package has
  npm provenance, which `npm audit signatures` can check; the install does not check it.
- has the signing key, or can run the release process: push a `v*` tag, or run the release
  workflows. The same goes for code that runs in them, such as the npm packages that a
  build uses.
- can choose which release GitHub shows as the latest one. They can offer an older
  signed version, but not one below the minimum that is built into the scripts.

When a key is replaced, new copies of the scripts and new versions of the npm package
no longer accept the old one. npm versions from before still do, each for its own version.
