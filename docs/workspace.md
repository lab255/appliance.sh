# `appliance workspace`: open an existing project

`appliance workspace` takes a repository that already exists and gets it running inside the VM the way its own README would on your machine: clone, tools, services, dev server. You open it at `http://<vm>.appliance.local`, or at the same `localhost` address you always would.

```sh
appliance workspace open opengovsg/FormSG --recipe docs/examples/formsg.workspace.json --agent claude-code
appliance workspace shell formsg                      # a terminal in the project
appliance workspace shell formsg --session services   # attach to one of its commands
appliance workspace agent formsg                      # talk to the agent inside it
appliance workspace stop formsg
appliance workspace package formsg                    # turn it into an app (docs/runtime.md)
```

`open` can be run again at any time. It repeats only what changed: a second open of FormSG takes seconds. Use `--setup` to force the setup.

`open` says that a project is ready only once its page answers. If its containers do not run yet at that moment, it says so too. If a command ends by itself, or nothing answers in time, `open` fails with the last output of that command and says how to look into it. Opening the project again starts a command that ended, and leaves those that run alone.

`stop` ends the project's commands and its containers, and checks that they are gone. If something still runs, it says what, and fails.

## What it works out by itself

- The Node version from `.npmrc`, `.nvmrc`, `.node-version` or `package.json`, and the package manager and version from `packageManager`.
- Whether the project needs Docker (it has a compose file).
- Which ports its servers listen on. Each appears on this computer at the same number, on `localhost` only, even when the server listens only on the VM's own `localhost`. If a number is taken here, the next free one is used and `open` says so.

On Windows the engine opens no ports yet, so there are no `.appliance.localhost` addresses. WSL itself passes the app's port on to `localhost`; `open` checks that and says when it does not work. All VMs share their ports there, so two projects cannot use the same one at once.

Without a recipe, `open` starts what the project's files suggest and looks for the page itself: a port of its commands that answers and that this computer reaches. It waits one minute, or five if the project uses Docker.

## Its address

A project in the VM `formsg` opens at `http://formsg.appliance.localhost`, with no port number and nothing to set up. Typing `formsg.appliance.local` works too, and takes you there. `open` prints the address.

It goes to the port in the recipe's `open`. To choose another, run `appliance-vm ports formsg --web 3000`; a VM with a single server needs no choosing. Every other port is at the same name with its number.

- Safari on macOS 15 does not find these names. Use another browser there.
- The names exist on this computer only. Other devices on the network cannot look them up or connect.
- `.local` forwards to `.localhost` because browsers turn off encryption and service workers on plain `http` pages anywhere else, and many dev servers refuse names they do not know.
- This uses port 80. If another program has it, `open` prints the address with its port number instead.
- Apps deployed to the local cluster answer here too, at `http://<app>-<env>.appliance.localhost`, only under their `.localhost` name. If a VM and an app share a name, the VM gets it and the app stays at `:8081`.

One small process, the gateway, does this for all VMs. The first VM starts it and it leaves soon after the last one stops. It answers only names it knows, routes each request separately, and stops one app from setting cookies for another. It logs to `~/.appliance/gateway.log`.

## Two branches at once

Two copies of a project want the same ports, so give each branch its own VM:

```sh
appliance workspace open opengovsg/FormSG --vm formsg --recipe docs/examples/formsg.workspace.json
appliance workspace open opengovsg/FormSG --vm formsg-nav --branch ia-ux-open-close-v2 --recipe docs/examples/formsg.workspace.json
```

Both run on their usual ports, each at its VM's own address:

- `http://formsg.appliance.localhost`
- `http://formsg-nav.appliance.localhost`

Every port works this way, so the two mail inboxes are at `:1080` of the same names. Sign-ins and databases are separate. `localhost:5173` goes to whichever VM opened the port first; when that one stops, it goes to the other. The names work for HTTP (and WebSockets); for a database client, use the `localhost` port that `open` lists.

`open` never switches the branch of a copy that is already there.

## Recipes

The rest is written once in a recipe: `.appliance/workspace.json` in the project, or a file given with `--recipe`.

| Field      | Meaning                                                                                                                       |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `packages` | Alpine packages the project needs to build                                                                                    |
| `setup`    | Commands run in order; repeated only when they or the lockfile change                                                         |
| `run`      | Named commands kept running, each in a terminal you can attach to                                                             |
| `open`     | The address to open. Without one, commands only have to keep running                                                          |
| `ready`    | An address that answers only once everything is up. Then `open` is shown without a try, except on Windows. Defaults to `open` |

[`examples/formsg.workspace.json`](examples/formsg.workspace.json) is a complete one, and [`examples/formsg-app`](examples/formsg-app) packages the same project as an app.

## Limits

- macOS only for now: `localhost` ports and copying files go over the VM's vsock.
- The VM is Alpine Linux. Prebuilt binaries that need glibc must run in a container.
- Images published only for Intel run under emulation on Apple silicon: they work, slowly.
- A new VM gets 4 CPUs, 6 GB of memory and a 20 GB disk. Set `--cpus`, `--memory` and `--disk` when creating it; an existing VM keeps its size.
