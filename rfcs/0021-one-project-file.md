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

This RFC makes the second kind the one project file. It gains one part, `project`, which says how to build, how to develop and how to deploy. `appliance package` leaves that part out and writes the same manifest into the app file as it does today. An app file made from a project that uses nothing new is read by an Appliance that is already installed exactly as before; where a file needs a newer Appliance, that is said before the file is written.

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
    "deploy": { "memory": 512, "env": { "LOG_LEVEL": "debug" } }
  }
}
```

Everything outside `project` is the second kind as it is today, field for field. Two things are new at the top:

| Field     | Rule                                                                                         |
| --------- | -------------------------------------------------------------------------------------------- |
| `$schema` | Optional. Allowed in a project file and ignored. Never written into an app file.             |
| `project` | Optional. One object, closed like the rest of the file: a field it does not know is refused. |

### `project.build`

How an image of the app is made. It is one of two shapes.

From a framework, with no Dockerfile:

| Field       | Required | Meaning                                                                         |
| ----------- | -------- | ------------------------------------------------------------------------------- |
| `framework` | Yes      | `"auto"`, `"node"` or `"python"`. The same detection as the first kind.         |
| `start`     | No       | The command that starts the app. It replaces `scripts.start` of the first kind. |
| `includes`  | No       | Patterns for the files that are sent to be built, as in the first kind.         |
| `excludes`  | No       | Patterns for the files that are not, as in the first kind.                      |

From a Dockerfile:

| Field        | Required | Meaning                                                                |
| ------------ | -------- | ---------------------------------------------------------------------- |
| `dockerfile` | Yes      | Its path inside the project folder, usually `"Dockerfile"`.            |
| `context`    | No       | The folder it is built from, inside the project folder. Default `"."`. |

Rules:

- `dockerfile` and `context` are paths relative to the project folder. `includes` and `excludes` are patterns relative to it. None is absolute, none holds `..`, and none reaches a file through a link that leads out of the folder.
- **`framework` means the generated Dockerfile, always.** With `framework`, the image is made from the Dockerfile that Appliance generates, whatever files are sent. A `Dockerfile` among them is not used, and `appliance check` notes it. To build from it, name it in `dockerfile`. This is said in the file and not found out from the files, which is how the first kind decides today.
- **An app of several services** (`"type": "compound"`) gives one build for each container service that is built, under `project.services.<name>.build`. `<name>` is the service's own name, at whatever depth it lies; those names are already unique in an app.
- **Only containers are built.** A binary, as an app or as a service, has no build in this RFC. It names its built programs in `payload.targets`, as today.

**`payload` and `project.build`.** `payload` says where an image lies in the app file and for which processors. `project.build` says how it is made. For each container they go together in three ways:

| The container has                | `appliance package`                                                                                                                                                       |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project.build` and no `payload` | Builds for the processor of this computer and writes `payload` itself, in the app file only.                                                                              |
| Both                             | Builds for every processor that `payload.images` names, to the paths it names. A `payload` with several processors stays one with several.                                |
| `payload` and no `project.build` | As today: `--build` or `--image` says where the image comes from; one image alone is built from the folder's `Dockerfile`; an app of several services needs one for each. |

- Existing files, their paths in `payload` and the two flags keep working unchanged.
- A `--build` or `--image` for a service that has a build in the file is refused. The source of an image is said in one place.
- **Where a generated image goes.** A `payload` that `appliance package` writes itself names one image, at `payload/<name>/<processor>.oci.tar`, with the `/` of the processor written as `-`: `payload/journal/linux-arm64.oci.tar`. `<name>` is the service's name, or the app's for an app of one container. If the file already names that path anywhere, `appliance package` refuses and names both places.
- **A common processor.** Every runnable service of an app must share at least one processor. For a container that is a key of `payload.images`; for a binary, a key of `payload.targets`; for a generated `payload`, the processor of this computer. `appliance package` refuses an app whose services share none, and names the services and their processors, because such an app file could run nowhere.

**What is sent to be built.**

- For a Dockerfile: the files of `context`, less what a `.dockerignore` at the top of `context` leaves out; and the Dockerfile itself, also when it lies outside `context`.
- For a framework: the files of the project folder, chosen by `includes` and `excludes` as in the first kind.
- What the build needs from the project file is handed over beside the files. No project file is among them.

**No project file is ever put into an app or sent to be built,** whichever one the build is for. A folder can hold more than one: `staging.json` beside `appliance.json`, each with its own variables for deployments. A project file may also have any name: `appliance package --file staging.conf` is read today whatever its ending. So the rule goes by what a file is, and never by its name alone. Before anything is sent, for a Dockerfile as for a framework, these are taken out of the files at every depth:

1. **the file the command is working from,** known by which file it is on the disk and not by its name or its content;
2. **every folder named `.appliance`.** It is Appliance's own place in a project, and a conversion keeps its backup and its unfinished work only there, so a file that was cut off half-written is covered too;
3. every file with one of the seven names of [Which file is the project file](#which-file-is-the-project-file), capitals or not;
4. every other file of 256 KiB at most that holds one JSON object with `"manifest": "v1"` or `"manifest": "v2"` at its top, whatever its name or ending;
5. what the first kind never sends today: `.git`, `.env` and `.env.*`, and the two kinds of file a build leaves behind, `appliance.zip` and `*.tar`.

Two cases this rule does not reach, and `appliance check` says so when `--file` names such a file; `excludes` or `.dockerignore` keeps them out:

- a project file written as code under a name of its own, which cannot be told from source;
- a file of the first kind larger than 256 KiB under a name of its own. The first kind has no limit on its size today.

**The same holds for a binary.** `appliance package` copies every plain file under the folder that `payload.targets` names into the app file. If one of them falls under points 1 to 4 of the rule above, or is `.git`, `.env` or `.env.*`, it refuses and names the path. `appliance.zip` and `*.tar` are left out only of what is sent to be built; a program may carry such files as its own data, as it can today. It does not leave the file out silently, because it might be a file the program needs.

- All of a build happens where images are built. Nothing is installed or run on the developer's computer for it. Where a deployment today prepares a project there first (a Python project's packages are installed before the upload), a project file of the second kind is refused with a plain sentence until that work is done in the builder.

### The main port

Two things need one port of a service: `PORT` for a framework build, and what `appliance dev` and `deploy` serve. The rules here are for those two only. **A file with `payload` and no `project.build` is left exactly as the second kind takes it today,** whatever its ports and its `env` are; a worker with `env.PORT` and no ports stays valid.

- Each service has its own main port. It is the one marked `"primary": true`. If none is marked, it is the one that `ui.port` names for that service. This is what the second kind does today.
- **`PORT`.** A framework build is given `PORT`, the `guest` number of the main port of the service it builds. A service with no ports is given no `PORT`. Where Appliance sets `PORT` in this way, an `env.PORT` of that service with another number is refused. A build from a Dockerfile is given no `PORT`, and its `env.PORT` is its own.
- **`appliance dev` and `deploy`** serve one port of one container. They need a main port with `"protocol": "tcp"` and `"expose": "host"`, and refuse a file with no ports or with a main port that is internal or UDP. If the file has a web `ui` and a port marked primary that is not the one `ui.port` names, they refuse that too, because they could serve only one of the two. Without a web `ui` there is no such conflict.
- `appliance package` takes all of these. One thing it takes does not run yet: a UDP port with `"expose": "host"`. The runtime of 1.80.0 refuses to start such an app, and `appliance check` says so as a note.

### `project.workspace`

How the project is set up and run while it is developed, in a machine. It holds what `.appliance/workspace.json` holds today, field for field: `packages`, `setup`, `run`, `open` and `ready`, with the same rules.

`appliance workspace open` takes the first of these that is there:

1. the file given with `--recipe`;
2. `project.workspace`;
3. `.appliance/workspace.json`;
4. what it works out from the project's own files.

If the one that is taken is not valid, that is an error. It does not fall through to the next.

### `project.deploy`

What a deployment to a server needs and an installed app does not:

| Field                                                  | Meaning                                                        |
| ------------------------------------------------------ | -------------------------------------------------------------- |
| `memory`, `timeout`, `storage`, `replicas`, `platform` | As in the first kind, with the same limits.                    |
| `env`                                                  | Variables for deployments only. They are never in an app file. |

`resources` at the top of the file stays what the app asks of the computer it is installed on.

### The two places for variables

|                   | Top-level `env`                                     | `project.deploy.env`                 |
| ----------------- | --------------------------------------------------- | ------------------------------------ |
| In the app file   | Yes. **Everyone who installs the app receives it.** | Never                                |
| For a deployment  | Yes, as the defaults                                | Yes                                  |
| A place for a key | No                                                  | As much as the first kind's `env` is |

For `appliance dev` and a deployment, a later one of these wins over an earlier one:

1. what is stored for the environment with `appliance env`;
2. top-level `env`;
3. `project.deploy.env`;
4. what a stack gives its members;
5. the file given with `--env-file`; if none is given, `.env.<environment>` in the folder, if there is one. A file that is named and missing is an error, and the two are never merged;
6. the variables that Appliance itself sets for the place it deploys to.

This is the order of today, with the first kind's `env` now in two places, 2 and 3. A value in the project file still wins over a stored one, and a stored one is still what a deployment gets when the file says nothing.

An installed app gets the top-level `env` and nothing of the rest.

The first kind's `env` was taken out of what is built and given to each deployment. So it is carried over to `project.deploy.env`, all of it. Putting a variable at the top, where it is published, is always a person's own act, one variable at a time. `appliance check` says of a top-level `env` that everyone who installs the app receives it, and refuses a value there that looks like a key.

A value at the top that only looks like a secret, such as a token, is treated in two steps:

- From the first step on, `appliance check` notes it, and `appliance package` says it again when it writes the app file, because that is where the file is given away.
- Once `project.deploy.env` exists as the other place, `appliance package` refuses such a value unless a person has named that variable: in a terminal by answering a question that names it, and without one by a flag that names each variable, never all of them at once. Nothing in the project file counts as that. It is the same act as putting a converted variable at the top.

### Rules for the whole file

1. **It is JSON.** A project file of the second kind cannot be written as code. The first kind keeps its code form.
2. **It is data.** No field of it is a command that runs on the developer's computer, now or later. What `project.build` describes runs only where images are built. What `project.workspace` describes runs only in the project's machine. The first kind's `scripts.build`, which runs on the developer's computer, has no counterpart here.
3. **It is small.** A project file larger than 256 KiB is refused.
4. **`$schema` is never fetched.** It is a hint for editors. No command of Appliance, and nothing else of it, opens that address.
5. **`project` never leaves the folder.** `appliance package` writes into the app file the second kind exactly as it is today: without `project`, without `$schema`, and with `payload`. The manifest inside an app file stays closed, and reading an app file does not tolerate either field.

### What an installed Appliance can read

Release 1.80.0 is the last before this RFC. Its reader of app files is kept as a fixture, with its limits, and a test reads every packaged sample with it. Among the limits: the manifest inside an app file is 256 KiB at most, so `appliance package` checks the manifest it has written, with `payload` and the defaults in it, and not only the project file.

An app file made from a project that uses nothing new is read by 1.80.0 exactly as before. One thing in this RFC is new in the app file itself, and 1.80.0 refuses it: a licence value other than one id of its own list (see [Licence values](#licence-values)).

For such a file, `appliance package` works out **the oldest Appliance that can read the app file**. `appliance check` says it as a note, and `appliance package` says it before it writes: "This app file needs Appliance <version> or newer, because of its licence." An older Appliance refuses such a file in its own words. That cannot be mended afterwards, which is why it is said before the file is given to anybody.

### Which file is the project file

The command and the earlier desktop do not agree today: the command takes a code file before `appliance.json`, and the earlier desktop reads `appliance.json` first. One rule for both, for when no file is named:

1. The candidates in the folder are `appliance.json` and the six code names: `appliance.ts`, `.mts`, `.cts`, `.js`, `.mjs` and `.cjs`.
2. One candidate is the project file.
3. With more than one, nothing is preferred silently. The refusal names the candidates and says the two ways out: name one, or move the other out of the folder.

Names are compared as the disk compares them: where capitals make no difference, `Appliance.TS` beside `appliance.json` is two candidates.

**Naming one.**

- `--file` works exactly as today, and this RFC does not change where it looks: a name other than `appliance.json` is taken from where the command is run, also when `--directory` is given.
- `appliance workspace package` has `--manifest` for the same.
- A member of a stack and the earlier desktop take a folder and have no way to name a file. For them the way out is to move the extra file. A way to name the file of a stack's member is left for later.

This changes what happens in a folder that holds both a code file and `appliance.json`: it is refused until one of the two ways out is taken. Before, the command took the code file and the earlier desktop the other.

### Who reads it

| Reader                                         | Today                                       | With this RFC                                                                                |
| ---------------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `appliance package`                            | Needs `payload`, and `--build` or `--image` | Also builds from `project.build`, where `appliance dev` builds. Docker is not needed for it. |
| `appliance workspace package`, `manifest read` | Take the closed second kind                 | Take a project file with `project`                                                           |
| The earlier desktop                            | Reads `appliance.json`                      | Takes a project file with `project`, and follows the rule above                              |
| `appliance dev`, `deploy`, `build`             | Refuse the second kind                      | Take a project file with `project.build` and `"type": "container"`                           |
| `appliance workspace open`                     | Reads `.appliance/workspace.json`           | Reads `project.workspace`, in the order above                                                |
| `appliance check` (new)                        |                                             | Checks both kinds and says what is wrong in plain words                                      |
| `appliance configure`                          | Writes the first kind                       | Writes the second kind with `project`, and brings a file of the first kind up to date        |

**Readers before writers.** Every reader in this table takes a file with `project` before anything writes one: before `appliance configure` writes the new file, and before a `workspace.json` is moved into it.

`dev`, `deploy`, `build` and stacks load the file through one function. They learn the new file there, by this mapping:

| They need                                              | Taken from                                                                                   |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `name`                                                 | `name`                                                                                       |
| `type`, `framework`                                    | `"framework"` and `project.build.framework`, or `"container"` for `project.build.dockerfile` |
| The Dockerfile and what it is built from               | `project.build.dockerfile` and `context`, sent as [above](#projectbuild)                     |
| `port`                                                 | The `guest` number of [the main port](#the-main-port)                                        |
| The start command                                      | `project.build.start`                                                                        |
| `includes`, `excludes`                                 | `project.build`                                                                              |
| `env`                                                  | Top-level `env`, then `project.deploy.env`, as [above](#the-two-places-for-variables)        |
| `memory`, `timeout`, `storage`, `replicas`, `platform` | `project.deploy`                                                                             |

### What the first step does not do

- **`appliance dev` runs the project as it runs one today.** It takes the app's name, port and page from the file. It does not yet hold the app to its own rules about folders (`mounts`) and connections (`network.egress`). An installed app is held to them. `appliance check` says so where the file shows a difference.
- **`dev` and `deploy` take one container.** For an app of several services they say so and name `appliance package`.
- **A generated `payload` is for one processor.** An app file made on Apple silicon from a file without `payload` holds an image for `linux/arm64` only, and `appliance package` says so in its last line. A `payload` that is written in the file keeps every processor it names.

## Reading and writing in a project folder

These hold for every project folder, whoever wrote what is in it.

- **Reading.** `appliance check`, `appliance package`, and whatever sends a project's files to be built read only files that are inside the folder. A link that leads out of the folder is not followed.
- **Writing.** What Appliance writes into the folder is never written through a link either. That covers the project file from `appliance configure`, the backup of a converted file in `.appliance`, a `workspace.json` that is moved into the project file, and the app file from `appliance package`. Each is written under a new name in the folder and then renamed, or created only where no file is.
- **Running.** Nothing a project file of the second kind says is run on the developer's computer.

## Licence values

Today `license` takes exactly one current SPDX licence id. Three things follow from that:

- An app under two licences (`MIT OR Apache-2.0`) cannot say so.
- An app that is not open has no value at all.
- `Unlicense` is accepted. It sounds like "no licence" and means the opposite: it gives the work to everybody.

With this RFC `license` is one of:

| Value                     | Example                  | Shown to people as        |
| ------------------------- | ------------------------ | ------------------------- |
| A current SPDX licence id | `MIT`                    | The id                    |
| An expression of such ids | `MIT OR Apache-2.0`      | The expression as written |
| `LicenseRef-Proprietary`  | `LicenseRef-Proprietary` | **All rights reserved**   |

The whole of what is taken:

```
value      = "LicenseRef-Proprietary" / or-expr
or-expr    = and-expr *( " OR " and-expr )
and-expr   = with-expr *( " AND " with-expr )
with-expr  = licence-id [ " WITH " exception-id ]
           / "(" or-expr ")"
```

Rules:

- `licence-id` is an id of the SPDX licence list, and `exception-id` one of the SPDX list of exceptions, as in `GPL-2.0-only WITH Classpath-exception-2.0`. Both lists are of one fixed version, which ships with whatever reads the file. They are never fetched. An id must match letter for letter, capitals included.
- The three words are written in capitals, with exactly one space on each side. There is no `+` after an id.
- `LicenseRef-Proprietary` is exact, capitals included, and stands alone. It cannot be part of an expression. No other `LicenseRef-` value is taken, and no `DocumentRef-`.
- The value is 100 characters at most, which is what the Catalogue's list takes, and plain ASCII.
- The value is checked against these rules before it is shown anywhere. What is shown can then hold only ids, spaces, brackets and the three words.
- **It is kept letter for letter.** `appliance package` writes the value into the app file exactly as the project file has it. Nothing rewrites it, so that a list of apps can be matched against it as text.
- **Retired ids.** Whatever reads an app file also takes an id that the SPDX list has retired, such as `GPL-3.0`, so that a newer Appliance never refuses an older app file. In a project file `appliance check` notes such an id and names the current one, and `appliance package` writes it as it is.
- `appliance check` asks back, as a note and not as a refusal, when the value gives the app away without conditions (`Unlicense`, `CC0-1.0`, `0BSD`): "This gives the app to everybody, to use and change without conditions. If that is not meant, write the licence you mean."
- Where a person is asked about an app, the licence is shown as in the table. Nothing else about the question changes.

**What 1.80.0 does with them.** It takes one id of its own list and nothing else. It refuses an expression, `LicenseRef-Proprietary`, and an id that its list has retired. An app file with one current id stays readable by it. For every other value the rule of [What an installed Appliance can read](#what-an-installed-appliance-can-read) applies: the oldest Appliance that reads the file is said before the file is written.

**Order.** The two halves ship one release apart:

1. A release in which every reader of an app file takes the new values.
2. The next release, in which a project file may use them. Until then `appliance check` and `appliance package` refuse them in a project file and say from which version they can be used.

The order makes sure that a reader exists before a file does. It does nothing for an Appliance that is not updated, which is what the sentence before writing is for.

## Files that exist

| File                                                            | What happens                                                                                                                                                                                          |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First kind                                                      | Keeps working with `dev`, `deploy`, `build` and stacks, unchanged. No end date is set. `appliance package` says: "`appliance configure` brings this file up to date."                                 |
| First kind written as code                                      | Stays first kind. No tool converts it.                                                                                                                                                                |
| First kind of type `desktop` or `other`                         | Stays first kind.                                                                                                                                                                                     |
| A folder with a code file and `appliance.json`                  | Refused until one is named or the other is moved out. See [Which file is the project file](#which-file-is-the-project-file).                                                                          |
| Second kind that names built images in `payload`                | Stays valid as it is, with its paths and the two flags. `appliance dev` says: "This file does not say how its image is built. Add `project.build`, or run the app file with `appliance runtime run`." |
| `.appliance/workspace.json`                                     | Read as now when the project file has no `project.workspace`. Once every reader takes `project`, `appliance check` offers to move it in.                                                              |
| App files already made                                          | Untouched.                                                                                                                                                                                            |
| A command released before this change, given a new project file | Refuses it, in its own words. That cannot be mended afterwards, so `appliance configure` prints the version a new file needs.                                                                         |

### Bringing a file of the first kind up to date

`appliance configure`, given a file of the first kind with `"type": "framework"` or `"container"`, offers to write the new file **in its place**: the file that was found or named with `--file`, under the same name. No other file is touched. A `staging.json` that is converted stays `staging.json`, and an `appliance.json` beside it is left alone.

**It asks what the first kind does not hold:**

1. the version, if there is none or it is not a valid version by the rule the second kind uses;
2. the licence;
3. who made the app;
4. whether the project's port is the app's page.

**The rest is carried over:**

| First kind                                                                 | New file                                                                                              |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `name`                                                                     | `name`                                                                                                |
| `type: "framework"`, `framework`, and no `Dockerfile` among the sent files | `type: "container"`, `project.build.framework`                                                        |
| `type: "container"`                                                        | `type: "container"`, `project.build.dockerfile: "Dockerfile"`                                         |
| `port`                                                                     | One entry in `ports`, named `web`, with `"protocol": "tcp"`, `"expose": "host"` and `"primary": true` |
| No `port`, for a framework                                                 | The same entry with `8080`, which is what the project runs on today                                   |
| The port is the page                                                       | `ui`, naming that port                                                                                |
| `scripts.start`, where the new file builds as a framework                  | `project.build.start`                                                                                 |
| `includes`, `excludes`                                                     | `project.build`, as patterns                                                                          |
| `env`                                                                      | `project.deploy.env`, all of it                                                                       |
| `memory`, `timeout`, `storage`, `replicas`, `platform`                     | `project.deploy`                                                                                      |

**It leaves the project on the first kind, and says why in one sentence each,** when the new file could not hold it or would build something else:

- a name longer than 63 characters;
- a variable whose name is not letters, digits and `_`, such as `A-B`;
- a `framework` other than `auto`, `node` and `python`;
- `includes` or `excludes` that are absolute or hold `..`;
- **a framework project whose sent files hold a `Dockerfile`.** Today the image is then made from that file on some places a project deploys to, with the framework's choice of files. The new file cannot say both: `framework` would no longer use the Dockerfile, and `dockerfile` cannot carry `includes` and `excludes`. So the person chooses, with `--build framework` or `--build dockerfile`, and `configure` says what changes with each. Whether a `Dockerfile` is among the sent files is decided as the first kind decides it, after `includes` and `excludes`: one that is excluded is not there;
- **a project that is deployed where the first kind prepares it on the developer's computer.** The new file is refused on that path, so a deployment that works would stop working. `configure` looks at the environments the folder is linked to. Where it cannot tell, it says so and asks.

**A script is never dropped silently.** `scripts.build` runs on the developer's computer before the project is built, and what it writes may be needed. The new file has no place for it. Nor has it one for `scripts.start` where the image is built from a Dockerfile, for a container project and after `--build dockerfile` alike, because there the Dockerfile says how the app starts; with `--build framework` it is carried to `project.build.start`. So `configure` lists every script it cannot carry over and stops, unless the person says for each that it is no longer needed. `--yes` does not say so; each has to be named.

**Nothing is replaced before the whole is known to be right, and the project file is there at every moment:**

1. The new file is made in memory and checked as `appliance check` checks a file.
2. The old file is read again. If it has changed since the questions began, or is a link, `configure` stops.
3. The backup is made as a copy of the old file in `.appliance/backup/` in the project folder, under the old file's own name. It is created only if no file of that name is there. If one is, `configure` refuses and nothing has changed.
4. The new file is written in the same folder, `.appliance/backup/`, with `.new` after its name. It is created only if no file of that name is there.
5. It is renamed over the old file, in one step. Until that step the old file is in its place, and after it the new one is.

Nothing of a conversion is ever written beside the project's own files, so a file that is cut off half-written lies only in `.appliance`, which is never sent to be built. If `.appliance` or `.appliance/backup` is a link, `configure` refuses.

**If something fails:** before step 5 the project is as it was. `configure` removes the file of step 4 and the backup of step 3, which it made itself, and says what failed. After step 5 there is nothing to undo. If it is interrupted and cannot tidy up, a backup or an unfinished file may be left in `.appliance/backup/` beside an untouched project file; the next run says so and names them.

Appliance does not delete a backup that a finished conversion left.

With `--yes` and a flag for each answer, `configure` does the same without asking, so that a program can use it. Also with `--yes`, no variable is put at the top of the file unless it is named, and no script is dropped unless it is named.

## A folder on this computer as a project in the desktop

Today a project made in the desktop keeps its files only in its machine, and the command works on a folder of the computer. The two never see the same files.

With this RFC the desktop can open a folder of the person's computer as a project. The same folder is then what `appliance dev`, `check` and `package` work on in a terminal.

**It is the person's own choice, and it is said plainly.** Where the folder is chosen, and on the project afterwards, the desktop says:

> The agent can change everything in this folder. What it writes there can run on this computer when you use the folder yourself: with git, your editor, or your own tools. What you set with `appliance env` is given to the project when it runs, and so to what the agent wrote.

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
- Of the project's description it reads only `appliance.json`. A project file written as code (`appliance.ts`, `appliance.js`) is refused in such a folder, also when `--file` names it. So is a file of the first kind with `scripts.build`, and so is every step that the first kind prepares on the person's computer, such as installing a Python project's packages before an upload. Every command refuses them there with a plain sentence, whoever runs it and from whichever folder inside the project, until the share is ended.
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
2. Readers. Every reader of a project file takes `project`, and follows the one rule for which file is the project file. Readers of an app file take the new licence values. The reader of 1.80.0 becomes a fixture.
3. `project.build` in `appliance package`, built where `appliance dev` builds. It says the oldest Appliance that reads the file.
4. `dev`, `deploy` and `build` read the new file. `configure` writes it and brings the first kind up to date.
5. `project.workspace` in `appliance workspace open`, and the offer to move a `workspace.json` in.
6. A folder of the computer as a project in the desktop.

## Not in this RFC

- Publisher and signature.
- Writing a `payload` for several processors when the file names none. A `payload` that is written in the file is built for every processor it names.
- `project.build` for `"type": "binary"`.
- `appliance dev` for an app of several services, and holding a project to its app's rules while it is developed.
- The name of an app file, and opening one from outside Appliance.
- When a project file written as code is evaluated. That gets an RFC of its own.

## Open questions

1. Should `appliance dev` warn, or refuse, when a project connects somewhere its file does not allow? The first step only has `appliance check` say so.
2. Should the schema at `https://appliance.sh/schema/appliance.json` carry a version in its address once the file changes again?
