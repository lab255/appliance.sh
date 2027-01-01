# Packaged app runtime

**Appliance is building the runtime of the future — the fastest, easiest way to ship AI-native apps.**

## Install the CLI

Install Appliance with npm or with pnpm, then confirm the command is available:

```sh
npm install -g --allow-scripts=@appliance.sh/cli @appliance.sh/cli
pnpm add -g --allow-build=@appliance.sh/cli @appliance.sh/cli
appliance --version
```

The package's install script downloads the program. pnpm, and npm from version 12,
run it only if you allow it, so keep the `--allow-…` part.

Packages run in a VM. On a Mac and on Windows the engine that starts it comes
with the [desktop app](desktop.md), not with the CLI from npm.

The packaged app commands use manifest v2 `.appliance.zip` bundles. Run
`appliance runtime <command> --help` for all flags.

## Package an app

A project that `appliance dev` runs has a manifest v1. To package an app, write a
manifest v2 for it: [the smallest example](../examples/runtime/journal/appliance.json).
With both in one folder, name the second one with `--file`.

From a manifest v2 project directory:

```sh
appliance builder package
appliance builder package --out my-app.appliance.zip
```

The default output is `<name>.appliance.zip`. `appliance package` is the same
command. Binary projects must already contain their declared Linux payloads.

Container images are built with Docker on this computer, or in the VM when
there is none here (`--vm <name>` picks the VM). For an app with several
services, say where each image comes from:

```sh
appliance package --build web=./web --build api=./api#Dockerfile.prod --image db=postgres:17-alpine
```

To package a project you opened with `appliance workspace`, use
`appliance workspace package <name>` with the same options: it builds from the
copy in the VM.

## What a packaged app can rely on

- **Storage.** Containers are thrown away when an app stops. Declare a mount to
  keep something, on the service that writes it:

  ```json
  "mounts": [{ "name": "data", "source": "volume", "guest": "/data/db", "readOnly": false }]
  ```

  The volume starts empty, belongs to that app alone, and stays through restarts
  and upgrades until the app is uninstalled (`--keep-data` leaves it).
  `"source": "host"` is accepted but not attached yet; the app starts without it
  and says so.

- **Its own address.** The port is chosen at install.
  `APPLIANCE_PUBLIC_URL` is where the app opens, and each published service of a
  compound app has `APPLIANCE_PUBLIC_<SERVICE>_URL`.
- **Its other services** are on `127.0.0.1` at their own ports, and at
  `APPLIANCE_SVC_<SERVICE>_URL`.
- **No root.** Everything runs as one ordinary user with no capabilities,
  whatever `USER` the image names. `/run` and `/tmp` are writable. An image that
  must start as root will not work, and a service starts its image as is: to
  change the command, build a small image from it.

## Run or install a bundle

Run a local bundle immediately:

```sh
appliance runtime run ./my-app.appliance.zip
```

The command validates the bundle, starts it, and follows its logs. Ctrl-C stops
the app but leaves the pooled VM running.

Install a bundle for later use, from a file or from the Appliance Catalogue. `search` shows the URL of each app there. A URL
that is not in the Catalogue is refused, so download such a bundle and install the file:

```sh
appliance runtime install ./my-app.appliance.zip
appliance runtime search notes
appliance runtime install <url>
appliance runtime list
appliance runtime uninstall my-app
```

These are the apps of this computer, whichever machine is the active one:

- The first time, `install` records an app in the workspace that is active then. After that, it updates the app in the workspace that
  has it, also when another one is active. If several have it, it updates the one that was installed last.
- `list`, `open` and `run` use the app as it was installed last. `list --all-targets` shows it once for each workspace.
- `uninstall` removes the app from every workspace, and deletes what it has saved. If several workspaces have the app and it has saved
  something, it asks first. Without a terminal, it does this only with `--all-targets`. `--keep-data` keeps what is saved.
- With `--target <workspace>`, each of them is about that workspace only. The data of an app stays while another workspace has it.

If two apps have the same name, use the id of the one that you mean.

An app takes the place of an installed one with the same name only if it is from the same publisher: both are signed with the
same key, or neither is signed. This holds for all workspaces of the computer, for `runtime run` with a file too, and no option
changes it. To use the other app, uninstall the installed one first. That also deletes its data.

What you allowed the installed app holds for the new one only if both are signed with the same key, and the CLI could check that. For
any other app you are asked for all permissions again, and the question about an unknown publisher names the app whose data it gets.

The CLI shows publisher and requested control prompts before accepting grants when confirmation is required.

To install exactly the app that you looked at, add its digest, before the app:

```sh
appliance runtime install --expect-digest sha256:… <url>
```

The CLI downloads the bundle once, compares that file, and installs that file. If it is another one, or the catalogue has another one by
then, nothing is installed. Approvals given with `--grant-id` must then be about what this bundle asks for, and include all that it requires.

An older CLI does not know this option. After the app, it ignores it and installs whatever is there. Before the app, it takes the digest for
the path of a file, and fails. `appliance runtime install --help` names the option if the CLI knows it.

## Inspect and control running apps

```sh
appliance runtime ps
appliance runtime ps --json
appliance runtime logs my-app
appliance runtime logs my-app --follow
appliance runtime logs my-app --service api
appliance runtime stop my-app
```

`ps` shows app state and published host ports. It only reports them, and does
not check or open an app. Compound apps also show their services, health, and
restart counts. If the engine does not answer within 15 seconds, for all apps
together, `ps` shows the last state that was known, and `ps --json` says
`"confirmed": false`. `stop` removes the running instance while keeping the
installed bundle and pooled VM.

Commands that install, start, stop, or remove an app take turns. One that has to
wait says for which, and gives up after five minutes. So `stop` first waits for a
start that is under way, for up to 20 minutes.

## Open an app

```sh
appliance runtime open my-app
appliance runtime open my-app --print
appliance runtime open my-app --json
```

`open` starts a stopped installed app when necessary, then opens its declared
web UI. `--print` prints the URL instead; `--json` prints the resolved app and
route details.

Every `open` makes the same checks, whether the app is running or not. If an
older version is running, `open` restarts the app as the installed one. An app
that is blocked, or whose installed bundle was changed, is not opened, and is
stopped if it is running. Its data is kept.

When nobody vouches for the publisher, a yes counts for that one time. Use
`--remember-unknown-publisher` to not be asked again for 30 days.

## The pooled sandbox VM

Packaged apps run in one managed `appliance-runtime` VM. Apps are sandboxed by
default, only manifest-declared ports are published to the host, outbound
network access is denied unless the app declares and the user grants a host,
and TLS inspection is on. Each app has its own runtime principal, payload,
process controls, policy, state, and logs; compound services share the app's
network principal.

Payload integrity is verified on every open by the [immutable pre-open copy
test](../packages/cli/src/appliance-runtime.spec.ts). WSL drvfs retains a
verify-on-open TOCTOU residual because Windows can mutate payload bytes after
verification; the pending owner run will record that residual rather than
treating drvfs as immutable ([Windows certification](live-test-runbook-windows.md#results-record)).

### Windows 11 / WSL2 Runtime

App Runtime is in the supported Windows 11 with WSL2 NAT scope, pending the
[owner-run certification R01–R72](live-test-runbook-windows.md#results-record).
The per-VM `wslMode` defaults to `strict`: Runtime refuses manifests with
egress grants while networkless apps may run
([strict-mode tests](../packages/cli/src/appliance-runtime.spec.ts)).

`cooperative` is an explicit, bypassable proxy mode. Each app start receives
its own proxy credential, policy selection never unions grants across apps,
credential-less requests receive 407, and stop/uninstall/delete revokes that
credential ([per-app selection and revocation tests](../packages/vm/src/egress.rs),
[live steps 5–7](live-test-runbook-windows.md#5-strict-refusal)). These controls
do not create a hard Windows egress boundary; see the [Windows egress
contract](egress-firewall.md#windows-wsl-backend).

Windows runtime install and unpack still require paths under MAX_PATH (260
characters) unless `LongPathsEnabled` is enabled. The pending owner run records
the registry posture and a greater-than-260-character install in
[R23](live-test-runbook-windows.md#results-record).

## Desktop screens

**Installed Apps.** This screen lists apps for the selected workspace with
version, license, publisher, state, service count, and egress-host count. Use it
to install a local bundle, search installed apps, open or stop an app, and find
the matching logs command.

**Catalogue.** This screen shows entries from the verified signed index. Search
by name, description, license, or publisher, filter by category, and install an
entry. If only a stale verified cache is available, entries remain visible but
new installs are disabled until refresh succeeds.

**Entitlements.** In Settings, this section shows grants that have not been used
for at least 30 days. Review each suggestion and either keep or revoke the
grant; nothing is revoked automatically.

## Sample apps

The repository includes three source-only samples:

- [Journal](../examples/runtime/journal/) — a single container with a web UI.
- [Dashboard](../examples/runtime/dashboard/) — a static Linux binary with a
  published HTTP port.
- [Notes Suite](../examples/runtime/notes-suite/) — a compound app with an API
  service and a web service.

Build all three into a temporary output directory with:

```sh
scripts/build-runtime-samples.sh --require-docker
```
