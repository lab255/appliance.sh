# `appliance up`: project detection + UX contract

**Status:** Implemented. Where the original contract asked for more than there is, this says what there is. Sits on the in-guest Docker engine (`docs/sandbox.md`) and must stay cloud-promotable (`docs/cloud-promotion-contract.md` §5).

## Premise

`appliance up` is near-zero-config local testing of a repo's _own_ container definition (Dockerfile/compose/devcontainer), distinct from `appliance deploy` (ships an appliance to the in-VM api-server) and `appliance vm dev up` (an interactive provisioned workspace). It drives the in-guest **dockerd** over the vsock `DOCKER_HOST` (`docs/sandbox.md` §3, §5), and prints the published ports with the VM's address (§4). The in-guest dockerd is a guest feature that exists solely for `up`'s own container runs — the deploy pipeline never touches it (deploy builds run server-side via the api-server's BuildKit). It is **not** k3s; nothing here touches the api-server guest-binary provisioning.

## 1. Detection precedence

Resolve the project type by checking, in order, relative to cwd:

1. **docker-compose** — `compose.yaml`, `compose.yml`, `docker-compose.yaml`, `docker-compose.yml` (compose's own search order).
2. **devcontainer** — `.devcontainer/devcontainer.json` or `.devcontainer.json`. Runs the official `@devcontainers/cli` in-guest (`docs/microvm.md:183-187`).
3. **Dockerfile** — `Dockerfile`.

Anything else is an error. An `appliance.json` is not run by `up`: use `appliance deploy`.

**Why this order:** compose is the most specific (it can itself reference a Dockerfile and a devcontainer can reference compose), so the broadest declaration wins. A repo with _both_ compose and a Dockerfile is the common monorepo case — compose is the intended entrypoint.

**Ambiguity:** if two candidates of one tier exist (e.g. both `compose.yaml` and `docker-compose.yml`), the first in the order above is used. `up` prints what it found (`Detected: docker-compose (compose.yaml → myapp)`). There is no flag to choose another tier or file.

## 2. Command surface

Recommend **new top-level commands** (`up`/`down`/`logs`/`status`), not under `vm`. Rationale: these are project-scoped verbs (operate on cwd, read `link.json`), matching `deploy`/`logs`/`open` — not VM-management verbs like `vm stop`/`vm delete`. Register them in `appliance.ts:34` SUBCOMMANDS. There is no collision with `appliance vm up` (still the VM bring-up) or top-level `appliance logs` (deployment logs) **except** the existing `appliance logs` — so `up`'s logs route by link.json: a `sandbox` link → docker logs, an api-server link → existing path.

```
appliance up   [--vm <name>] [--port <port>] [--host-port <port>]
appliance down [--vm <name>]                    # stop+remove this project's containers
appliance logs [service] [-f] [--tail <n>]      # a service only for compose
appliance status [--json]                       # per-service state + URL map
```

`--port` is the port in the container, and `--host-port` the one it is published on; both are for a Dockerfile only. `up` streams the build, starts the containers in the background, prints the URL map and ends. It implicitly boots/uses the one managed VM (the same engine path as `vm up`) and shares the workspace (§3) before invoking docker/compose over `DOCKER_HOST`.

## 3. Project → VM

Run in the **single managed VM** (`--vm` overrides; default name `appliance` — the same VM `appliance dev`, `appliance deploy`, and `appliance agent` use, booted dev-capable with docker + the workspace mounted; the former separate `appliance-sbx` sandbox VM is retired). One-VM-per-project is rejected: it multiplies 4-GiB/2-CPU VMs (`spec.rs:59-62`) and fragments the shared dockerd image cache on `/persist/docker`. Projects coexist by Docker Compose project name (§5) inside one dockerd, exactly as `docker compose` isolates projects on one daemon.

The workspace reaches the guest by **reusing VirtioFS `--mount`** (`guest.rs:43,295-300`): `up` shares cwd at `/persist/workspace` and runs the build there (matches `docs/sandbox.md` Task B). If the VM shares another folder, `up` says so and restarts the VM with this one.

## 4. Port / URL surfacing

The ports are published in the VM, and `up` prints them with the VM's own address. They are not forwarded to `localhost` of this computer. The address can change when the VM restarts; `appliance status` prints the current one. Output (honors checklist item 6 — **no single-URL assumption**):

```
Sandbox up — myapp (compose)
  web  →  http://192.168.64.5:3000   (web :3000)
  api  →  http://192.168.64.5:8080   (api :8080)
  db  internal (not published)
  Logs: appliance logs -f      Stop: appliance down
```

For compose and a devcontainer, the ports are those that the project publishes itself. For a Dockerfile, the port is between 8100 and 8999 and comes from the project's name, so it stays the same each time. If something in the VM has it already, choose another one with `--host-port`.

## 5. Project identity + state

Identity is **deterministic** (checklist item 4): the compose project name, else the cwd basename, normalized to a `dnsName` label. Persist a sandbox block in the same `.appliance/link.json` (`utils/link.ts:19`), additive — does not disturb `projectName`/`environmentName`:

```jsonc
"sandbox": {
  "type": "compose", "vm": "appliance",
  "project": "myapp",                              // deterministic project id (item 3,4)
  "services": [{ "name": "web", "port": 3000, "exposed": true, "hostPort": 3000,
                 "dependsOn": ["db"] },            // record depends_on (item 7)
               { "name": "db", "exposed": false }],
  "env": { "...": "shared project scope" }         // item 5
}
```

Each service is a **DNS-safe-named workload** (item 1), with an explicit per-service port + exposed flag (item 2), under **one project = one future Environment** (item 3). Services are **independently buildable** — never a fused artifact (item 8). This is the literal input the cloud promotion path (`appliance-deploy.ts:61` stackName, per-service builds) will reuse.

## 6. Sub-task contracts (acceptance)

- **A — Dockerfile up:** detect `Dockerfile`, build in-guest from the shared workspace, run, publish its port in the VM (§4). _Done:_ `appliance up` on a single-Dockerfile repo prints one URL that serves; `down` removes the container; the image survives `vm stop`/`up`.
- **B — Compose up:** parse compose, model **N services** with DNS-safe names + per-service ports + `depends_on` into link.json (items 1,2,7), apply shared env (item 5), `docker compose up` in-guest under the deterministic project name. _Done:_ multi-service project comes up; `status`/output shows the per-service URL map with internal services marked unexposed; `down` removes the whole project; link.json is 1:1 promotable.
- **C — Devcontainer up:** run `@devcontainers/cli` in-guest against the shared workspace (`docs/microvm.md:183-187`); `appliance logs`/shell reach the dev container. _Done:_ a repo's `devcontainer.json` toolchain comes up verbatim and is reachable.
- **D — Desktop parity:** `host.ts` gains `up/down/logs/status` IPC mirroring the `microvm_*` channels (`packages/desktop/src/host.ts:240-269`), surfacing the same per-service URL map. _Done:_ the desktop "Local runtime" can detect a folder, run it, and show service URLs without dropping to the CLI.
