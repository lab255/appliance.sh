# `appliance workspace`: open an existing project

`appliance workspace` takes a repository that already exists and gets it running inside the VM the way its own README would on your machine: clone, tools, services, dev server. You open it at the same `localhost` address you always would.

```sh
appliance workspace open opengovsg/FormSG --recipe docs/examples/formsg.workspace.json --agent claude-code
appliance workspace shell formsg                      # a terminal in the project
appliance workspace shell formsg --session services   # attach to one of its commands
appliance workspace agent formsg                      # talk to the agent inside it
appliance workspace stop formsg
appliance workspace package formsg                    # turn it into an app (docs/runtime.md)
```

`open` can be run again at any time. It repeats only what changed: a second open of FormSG takes seconds. Use `--setup` to force the setup.

## What it works out by itself

- The Node version from `.npmrc`, `.nvmrc`, `.node-version` or `package.json`, and the package manager and version from `packageManager`.
- Whether the project needs Docker (it has a compose file).
- Which ports its servers listen on. Each appears on this computer at the same number, on `localhost` only, even when the server listens only on the VM's own `localhost`. If a number is taken here, the next free one is used and `open` says so.

## Two branches at once

Two copies of a project want the same ports, so give each branch its own VM:

```sh
appliance workspace open opengovsg/FormSG --vm formsg --recipe docs/examples/formsg.workspace.json
appliance workspace open opengovsg/FormSG --vm formsg-nav --branch ia-ux-open-close-v2 --recipe docs/examples/formsg.workspace.json
```

Both run on their usual ports, each at its VM's own address:

- `http://formsg.appliance.localhost:5173`
- `http://formsg-nav.appliance.localhost:5173`

Every port works this way, so the two mail inboxes are at `:1080` of the same names. Sign-ins and databases are separate. `localhost:5173` goes to whichever VM opened the port first; when that one stops, it goes to the other. The names work for HTTP (and WebSockets); for a database client, use the `localhost` port that `open` lists.

`open` never switches the branch of a copy that is already there.

## Recipes

The rest is written once in a recipe: `.appliance/workspace.json` in the project, or a file given with `--recipe`.

| Field      | Meaning                                                                |
| ---------- | ---------------------------------------------------------------------- |
| `packages` | Alpine packages the project needs to build                             |
| `setup`    | Commands run in order; repeated only when they or the lockfile change  |
| `run`      | Named commands kept running, each in a terminal you can attach to      |
| `open`     | The address to open                                                    |
| `ready`    | An address that answers only once everything is up. Defaults to `open` |

[`examples/formsg.workspace.json`](examples/formsg.workspace.json) is a complete one, and [`examples/formsg-app`](examples/formsg-app) packages the same project as an app.

## Limits

- macOS only for now: `localhost` ports and copying files go over the VM's vsock.
- The VM is Alpine Linux. Prebuilt binaries that need glibc must run in a container.
- Images published only for Intel run under emulation on Apple silicon: they work, slowly.
- A new VM gets 4 CPUs, 6 GB of memory and a 20 GB disk. Set `--cpus`, `--memory` and `--disk` when creating it; an existing VM keeps its size.
