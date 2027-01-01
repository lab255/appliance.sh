# RFC 0021: One project file

- **Status:** Draft
- **Created:** 2027-01-01
- **Replaces:** [RFC 0008](./0008-manifest-v2.md), which is withdrawn

The numbers 0012 to 0020 are not used in this folder.

## Summary

Today a project needs up to three files, and none can be turned into another:

| File                                     | Read by                                             | Says                                                   |
| ---------------------------------------- | --------------------------------------------------- | ------------------------------------------------------ |
| `appliance.json` with `"manifest": "v1"` | `appliance dev`, `deploy`, `build`, stacks          | How to build the project, and one port                 |
| `appliance.json` with `"manifest": "v2"` | `appliance package`, and whatever opens an app file | What the finished app is, and its built images by name |
| `.appliance/workspace.json`              | `appliance workspace open`                          | How to set the project up and run it while developing  |

So a project that runs with `appliance dev` cannot be packaged, and a project that can be packaged cannot be run with `appliance dev`.

This RFC makes the second kind the one project file. It gains one part, `project`, which says how to build, how to develop and how to deploy. `appliance package` leaves that part out and writes the same manifest into the app file as it does today, so an Appliance that is already installed reads app files exactly as before.

It also settles three things that belong to the same file:

- which licence values the file takes;
- what happens to files that exist;
- a folder on the person's computer as a project in the desktop.

Publisher and signature stay as they are for now. So does the name of an app file, `<name>.appliance.zip`.

## Words

- A **project** is what a developer builds. It is a folder with a project file.
- An **app** is what people use.
- An **app file** is what `appliance package` makes from a project.
- The **first kind** is an `appliance.json` with `"manifest": "v1"`. The **second kind** has `"manifest": "v2"`.

## The project file

A project file of the second kind, for a Node app with one page:

```json
{
  "$schema": "https://appliance.sh/schema/appliance.json",
  "manifest": "v2",
  "kind": "runnable",
  "type": "container",
  "name": "journal",
  "version": "0.1.0",
  "license": "MIT",
  "publisher": { "name": "Ada Lim" },
  "ports": [{ "name": "web", "guest": 8080, "protocol": "tcp", "expose": "host" }],
  "ui": { "type": "web", "port": "web", "path": "/" },
  "mounts": [{ "name": "data", "source": "volume", "guest": "/data", "readOnly": false }],
  "project": {
    "build": { "framework": "auto" },
    "workspace": { "run": { "web": "npm run dev" }, "open": "http://localhost:5173" },
    "deploy": { "memory": 512 }
  }
}
```

Everything outside `project` is the second kind as it is today, field for field. Two things are new at the top:

| Field     | Rule                                                                                         |
| --------- | -------------------------------------------------------------------------------------------- |
| `$schema` | Optional. Allowed in a project file and ignored. Never written into an app file.             |
| `project` | Optional. One object, closed like the rest of the file: a field it does not know is refused. |

### `project.build`

How the app's image is made. It is one of two shapes.

From a framework, with no Dockerfile:

| Field       | Required | Meaning                                                                                     |
| ----------- | -------- | ------------------------------------------------------------------------------------------- |
| `framework` | Yes      | `"auto"`, `"node"` or `"python"`. The same values and the same detection as the first kind. |
| `start`     | No       | The command that starts the app. It replaces `scripts.start` of the first kind.             |
| `includes`  | No       | As in the first kind.                                                                       |
| `excludes`  | No       | As in the first kind.                                                                       |

From a Dockerfile:

| Field        | Required | Meaning                                                                |
| ------------ | -------- | ---------------------------------------------------------------------- |
| `dockerfile` | Yes      | Its path inside the project folder, usually `"Dockerfile"`.            |
| `context`    | No       | The folder it is built from, inside the project folder. Default `"."`. |

Rules:

- `dockerfile`, `context`, `includes` and `excludes` are paths relative to the project folder. They stay inside it: nothing absolute, no `..`, and no link that leads out.
- A file has `payload` or `project.build`, never both. With `project.build` the file names no image files; `appliance package` builds them and fills `payload` in, in the app file only.
- The built app is given `PORT`, the `guest` number of its main port. The main port is the one `ui.port` names, or the one marked `"primary": true`.
- An app of several services (`"type": "compound"`) gives one build for each service that is built, under `project.services.<name>.build`, where `<name>` is the service's name. A service with its own `payload` needs none.
- `"type": "binary"` has no build in this RFC. Such a file names its built programs in `payload`, as today.
- The image is built for the processor of the computer that packages. Building for several in one run is left for later.

### `project.workspace`

How the project is set up and run while it is developed, in a machine. It holds what `.appliance/workspace.json` holds today, field for field: `packages`, `setup`, `run`, `open` and `ready`, with the same rules.

### `project.deploy`

What a deployment to a server needs and an installed app does not. It holds these fields of the first kind, with the same meaning and the same limits: `memory`, `timeout`, `storage`, `replicas` and `platform`.

`resources` at the top of the file stays what the app asks of the computer it is installed on. `env` at the top is the app's environment in both cases.

### Rules for the whole file

1. **It is JSON.** A project file of the second kind cannot be written as code. The first kind keeps its code form (`appliance.ts`, `appliance.js`).
2. **It is data.** No field of it is a command that runs on the developer's computer, now or later. What `project.build` describes runs only where images are built. What `project.workspace` describes runs only in the project's machine. The first kind's `scripts.build`, which runs on the developer's computer, has no counterpart here.
3. **It is small.** A project file larger than 256 KB is refused.
4. **`$schema` is never fetched.** It is a hint for editors. No command of Appliance, and nothing else of it, opens that address.
5. **`project` never leaves the folder.** `appliance package` writes into the app file the second kind exactly as it is today: without `project`, without `$schema`, and with `payload` filled in. The manifest inside an app file stays closed, and reading an app file does not tolerate either field.

Rule 5 is what keeps every installed Appliance working. A test keeps the model of the last release before this change as a fixture, and reads every packaged sample with it.

### Who reads it

| Command                            | Today                                     | With this RFC                                                                                                    |
| ---------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `appliance package`                | Needs `payload`, or `--build` / `--image` | Also builds from `project.build`, with the builder that `appliance dev` uses. Docker is no longer needed for it. |
| `appliance dev`, `deploy`, `build` | Refuse the second kind                    | Take a project file with `project.build` and `"type": "container"`                                               |
| `appliance workspace open`         | Reads `.appliance/workspace.json`         | Reads `project.workspace` first                                                                                  |
| `appliance check` (new)            |                                           | Checks both kinds and says what is wrong in plain words                                                          |
| `appliance configure`              | Writes the first kind                     | Writes the second kind with `project`, and brings a file of the first kind up to date                            |

`dev`, `deploy`, `build` and stacks load the file through one function. They learn the new file there, by this mapping:

| They need                                              | Taken from                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `name`                                                 | `name`                                                                         |
| `type`, `framework`                                    | `"framework"` and `project.build.framework`, or `"container"` for a Dockerfile |
| `port`                                                 | The `guest` number of the main port                                            |
| The start command                                      | `project.build.start`                                                          |
| `includes`, `excludes`                                 | `project.build`                                                                |
| `env`                                                  | `env`                                                                          |
| `memory`, `timeout`, `storage`, `replicas`, `platform` | `project.deploy`                                                               |

### What the first step does not do

- **`appliance dev` runs the project as it runs one today.** It takes the app's name, port and page from the file. It does not yet hold the app to its own rules about folders (`mounts`) and connections (`network.egress`). An installed app is held to them. `appliance check` says so where the file shows a difference.
- **`dev` and `deploy` take one container.** For an app of several services they say so and name `appliance package`.
- **One processor.** An app file made on Apple silicon holds an image for `linux/arm64` only. `appliance package` says so in its last line.

## Reading and writing in a project folder

These hold for every project folder, whoever wrote what is in it.

- **Reading.** `appliance check`, `appliance package`, and whatever sends a project's files to be built read only files that are inside the folder. A link that leads out of the folder is not followed.
- **Writing.** What Appliance writes into the folder is never written through a link either. That covers the project file from `appliance configure`, `appliance.v1.json`, a `workspace.json` that is moved into the project file, and the app file from `appliance package`. Each is written under a new name in the folder and then renamed.
- **Running.** Nothing a project file of the second kind says is run on the developer's computer.

## Licence values

Today `license` takes exactly one current SPDX licence id. Three things follow from that:

- An app under two licences (`MIT OR Apache-2.0`) cannot say so.
- An app that is not open has no value at all.
- `Unlicense` is accepted. It sounds like "no licence" and means the opposite: it gives the work to everybody.

With this RFC `license` is one of:

| Value                                                                         | Example                  | Shown to people as        |
| ----------------------------------------------------------------------------- | ------------------------ | ------------------------- |
| A current SPDX licence id                                                     | `MIT`                    | The id                    |
| An SPDX licence expression of such ids, with `AND`, `OR`, `WITH` and brackets | `MIT OR Apache-2.0`      | The expression as written |
| `LicenseRef-Proprietary`                                                      | `LicenseRef-Proprietary` | **All rights reserved**   |

Rules:

- The ids come from the SPDX list of one fixed version, which ships with whatever reads the file. The list is never fetched. An id must match it letter for letter, capitals included.
- `WITH` is followed only by an id from the SPDX list of exceptions, as in `GPL-2.0-only WITH Classpath-exception-2.0`.
- `LicenseRef-Proprietary` is exact, capitals included, and stands alone. It cannot be part of an expression. No other `LicenseRef-` value is taken, and no `DocumentRef-`.
- The value is 100 characters at most, which is what the Catalogue's list takes, and plain ASCII.
- The value is checked against these rules before it is shown anywhere. What is shown can then hold only ids, spaces, brackets and the three words.
- Whatever reads an app file also takes an id that a later SPDX list has retired, such as `GPL-3.0`, so that a newer Appliance does not refuse an older app file. `appliance check` notes such an id in a project file and names the current one.
- `appliance check` asks back, as a note and not as a refusal, when the value gives the app away without conditions (`Unlicense`, `CC0-1.0`, `0BSD`): "This gives the app to everybody, to use and change without conditions. If that is not meant, write the licence you mean."
- Where a person is asked about an app, the licence is shown as in the table. Nothing else about the question changes.

**Order.** An Appliance released before this change refuses an app file with an expression or with `LicenseRef-Proprietary`. So the two halves ship one release apart:

1. A release in which every reader of an app file takes the new values.
2. The next release, in which a project file may use them. Until then `appliance check` and `appliance package` refuse them in a project file and say from which version they can be used.

## Files that exist

| File                                                            | What happens                                                                                                                                                                                                   |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First kind                                                      | Keeps working with `dev`, `deploy`, `build` and stacks, unchanged. No end date is set. `appliance package` says: "`appliance configure` brings this file up to date. It asks four things."                     |
| First kind written as code                                      | Stays first kind. No tool converts it.                                                                                                                                                                         |
| First kind of type `desktop` or `other`                         | Stays first kind.                                                                                                                                                                                              |
| Second kind that names built images in `payload`                | Stays valid as it is. `appliance package` takes it as now. `appliance dev` says: "This file names built images, not how to build them. Add `project.build`, or run the app file with `appliance runtime run`." |
| `.appliance/workspace.json`                                     | Read as now when the project file has no `project.workspace`. `appliance check` offers to move it in.                                                                                                          |
| App files already made                                          | Untouched.                                                                                                                                                                                                     |
| A command released before this change, given a new project file | Refuses it, in its own words. That cannot be mended afterwards, so `appliance configure` prints the version a new file needs.                                                                                  |

### Bringing a file of the first kind up to date

`appliance configure`, in a folder with a file of the first kind and `"type": "framework"` or `"container"`, offers to write the new file. It asks four things, because the first kind does not hold them:

1. the version, if there is none or it is not three numbers;
2. the licence;
3. who made the app;
4. whether the project's port is the app's page.

The rest is carried over:

| First kind                                             | New file                                                                                                       |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `name`                                                 | `name`                                                                                                         |
| `type: "framework"`, `framework`                       | `type: "container"`, `project.build.framework`                                                                 |
| `type: "container"`                                    | `type: "container"`, `project.build.dockerfile: "Dockerfile"`                                                  |
| `port`                                                 | One entry in `ports`, named `web`, with `"protocol": "tcp"` and `"expose": "host"`; and `ui` if it is the page |
| `scripts.start`                                        | `project.build.start`                                                                                          |
| `includes`, `excludes`                                 | `project.build`                                                                                                |
| `env`                                                  | `env`                                                                                                          |
| `memory`, `timeout`, `storage`, `replicas`, `platform` | `project.deploy`                                                                                               |
| `scripts.build`, other `scripts`                       | Not carried over, and listed for the person. The step belongs in the Dockerfile or the project's own build.    |

The old file is kept beside the new one as `appliance.v1.json`. Appliance does not delete it.

With `--yes` and a flag for each of the four, `configure` does the same without asking, so that a program can use it.

## A folder on this computer as a project in the desktop

Today a project made in the desktop keeps its files only in its machine, and the command works on a folder of the computer. The two never see the same files.

With this RFC the desktop can open a folder of the person's computer as a project. The same folder is then what `appliance dev`, `check` and `package` work on in a terminal.

**It is the person's own choice, and it is said plainly.** Where the folder is chosen, and on the project afterwards, the desktop says:

> The agent can change everything in this folder. What it writes there can run on this computer when you use the folder yourself: with git, your editor, or your own tools.

**Which folder.**

- It is chosen in the system's folder chooser. A project file or an agent cannot name it.
- These are refused: the disk's top folder, the home folder and every folder above it, the top folder of another disk, the system's and Appliance's own folders in the home folder, a folder that holds keys or a keychain, the Appliance app, and a folder that another project already uses.
- If the folder has been moved or replaced since it was chosen, the project does not start and says so.

**A machine of its own.**

- A project on a folder always has a machine of its own. The machine shares that one folder and nothing else of the computer.
- The machine is never used for another project.
- An agent's key stays outside the machine and is never written into the folder.

**Appliance on the person's computer treats the folder as data.**

- It never runs anything from the folder on the person's computer: no script, no hook, no setting of an editor or an agent.
- Of the project's description it reads only `appliance.json`. A project file written as code (`appliance.ts`, `appliance.js`) is refused in such a folder, and so is a file of the first kind with `scripts.build`. Every command refuses them there with a plain sentence, whoever runs it and from whichever folder inside the project, until the share is ended.
- The rules of [Reading and writing in a project folder](#reading-and-writing-in-a-project-folder) hold here as everywhere.

**Ending.** Deleting the project, or ending the share, takes the folder out of the machine. It never deletes the folder or anything in it.

A project that is not on a folder stays as it is today, with its files in its machine.

## Publisher and signature

They stay as they are for now. `publisher` keeps its two fields, and `appliance package --sign` is unchanged.

## RFC 0008 is withdrawn

[RFC 0008](./0008-manifest-v2.md) proposed a `"manifest": "v2"` that separated what an appliance is (`server`, `desktop`, `worker`) from how it is packaged. It was never built. The `"manifest": "v2"` that exists is the one [docs/runtime.md](../docs/runtime.md) describes, and this RFC builds on that one. RFC 0008 is kept for its history and marked as withdrawn.

## Order of work

Each step is a pull request or two.

1. `appliance check` and the JSON Schema, for both kinds as they are. Every command that refuses a file uses the same sentences.
2. Readers of an app file take the new licence values.
3. `project.build` in `appliance package`, built without Docker.
4. `dev`, `deploy` and `build` read the new file. `configure` writes it and brings the first kind up to date.
5. `project.workspace` in `appliance workspace open`.
6. A folder of the computer as a project in the desktop.

## Not in this RFC

- Publisher and signature.
- Building an app file for several processors in one run.
- `project.build` for `"type": "binary"`.
- `appliance dev` for an app of several services, and holding a project to its app's rules while it is developed.
- The name of an app file, and opening one from outside Appliance.

## Open questions

1. Should `appliance dev` warn, or refuse, when a project connects somewhere its file does not allow? The first step only has `appliance check` say so.
2. Should the schema at `https://appliance.sh/schema/appliance.json` carry a version in its address once the file changes again?
