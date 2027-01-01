# Appliance desktop

An early slice of the next Appliance desktop, in TypeScript on
[Aluminium](https://github.com/lab255/aluminium). It has two applets: the
**Catalogue**, to get and use apps, and the **Workspace**, to build them in
projects, each with a board of cards and a toolbar over a terminal. The design is in
[`docs/desktop-ia.md`](../../docs/desktop-ia.md).

One UI definition runs in two places:

- **Desktop**: native controls, on Node. Commands run inside your projects
  through the `appliance` command.
- **Web**: DOM controls, with Aluminium's core as WebAssembly. It shows sample
  data and runs nothing; there is no server behind it yet.

## Run it

Aluminium has no published packages yet, so the first step builds a pinned
commit of it. It needs Node 24, git and Rust, and takes some minutes and 1.2 GB the first time.
Run it again when the pin or the patch has changed:

```sh
pnpm install
cd packages/shell
rustup target add wasm32-unknown-unknown   # once, for the web
pnpm run setup                             # or with --native, or --web
```

Then:

```sh
node bin/appliance-shell.mjs              # as chosen in Settings
node bin/appliance-shell.mjs catalogue    # only get and use apps
node bin/appliance-shell.mjs workspace    # only build them
node bin/appliance-shell.mjs --demo       # sample data, runs nothing
node bin/appliance-shell.mjs --original   # undo every change made to Appliance itself
pnpm run web                              # in a browser
```

If `appliance` is not on your `PATH`, say how to run it:

```sh
APPLIANCE_CLI='["node", "../cli/bin/appliance.js"]' node bin/appliance-shell.mjs
```

Nobody who works on something else has to build Aluminium. Without it, or with
one of another version, this package's typecheck, tests and web build are
skipped, and `pnpm build` and `pnpm verify` say so at the end.
`SHELL_REQUIRED=1` makes that an error.

[`docs/shell-app.md`](../../docs/shell-app.md) says how to make a Mac app of it.

## How it fits together

| Where                       | What                                                             |
| --------------------------- | ---------------------------------------------------------------- |
| `src/ui.ts`, `src/desk.ts`  | The views, and what is open and running                          |
| `src/applets.ts`            | The two applets, and which windows they open in                  |
| `src/failures.ts`           | What did not work, on the page where it was done                 |
| `src/comments-ui.ts`        | The floating toolbar, the comment box and the list of comments   |
| `src/catalogue-ui.ts`       | The Catalogue's pages and Settings; `shelf.ts` is their state    |
| `src/app-ui.ts`             | The page about an app, and what it may do                        |
| `src/desktop-store.ts`      | Installed apps, over `appliance runtime`; `demo-store.ts`        |
| `src/windows.ts`            | What a window asks of `bin/appliance-shell.mjs`                  |
| `src/put.ts`                | Saving files that other windows save too                         |
| `src/browser-use.ts`        | Starts the server for browsers, and knows that it answers        |
| `src/browser-asks.ts`       | Which window asks the person when a browser wants something      |
| `src/talk.ts`               | How these programs ask each other things                         |
| `src/serve/`                | That server: `bin/serve.mjs` runs `main.ts`                      |
| `src/parts.ts`              | Icons, state chips, logs, alerts and commands, over Aluminium    |
| `src/states.ts`             | Loading, empty, failed, offline and not available                |
| `src/words.ts`              | Every word the window shows, with its capitals. Only here        |
| `src/tokens.ts`             | The colours and text sizes of each system, by role. Only here    |
| `src/model.ts`              | The board file                                                   |
| `src/feedback.ts`           | Comments, what an agent is told, and what its board would change |
| `src/agents.ts`             | The agents there are; `desktop-agents.ts` runs them              |
| `src/host.ts`               | What the UI can reach; `desktop-host.ts` and `demo-host.ts`      |
| `src/desktop-pages.ts`      | Passes an app's pages through, with comments; `tunnel.ts`        |
| `src/page-comments.ts`      | What is put in those pages                                       |
| `src/desktop-self.ts`       | Changing Appliance itself; `self-files.ts`, `diff.ts`            |
| `src/session.ts`            | A terminal inside a project, over `appliance vm dev shell`       |
| `src/terminal.ts`           | A terminal emulator; nothing uses it yet                         |
| `src/terminal-input.ts`     | Keys, mouse and paste, as its program reads them                 |
| `src/cell-widths.ts`        | How many cells a character takes                                 |
| `src/build.ts`              | What a packaged app leaves out                                   |
| `scripts/package.mjs`       | Making a Mac app                                                 |
| `aluminium/aluminium.patch` | What we add to Aluminium's TypeScript package and core           |
| `aluminium/web/`            | A browser backend for Aluminium                                  |

The patch and the browser backend know nothing about Appliance and are meant to
move upstream. `sendOp` and `onAppEvent` in the patch pass the core's own
messages on, which is how alerts, toasts, menus and the window's toolbar are
made here. Comments are built on its other additions: `onContextClick`, for
which the core reports a right click on a node that has no menu,
`inspectPresses`, which is what the switch called Comment turns on, and
`autofocus`. In the toolbar of a Mac and of Linux the patch shows a toggle that has
no icon as its word beside the system's own switch. The test driver also says what role each
button of an alert has. A `WebView` takes `opens`, which is where the links of its page may lead, and loads no frame of
another server of this computer than the page's own.

To change the patch, edit `.aluminium` and write it out again:

```sh
(cd .aluminium && git diff -- crates packages > ../aluminium/aluminium.patch)
```

## Words and states

`src/words.ts` starts with a table of what things are called. `test/words.test.ts`
fails for a word that is written in another file of the window, and for one that
people should not see, like "VM" or "shell". It lists the files it leaves alone, and
why.

A place that waits, is empty or went wrong uses `src/states.ts`, and what has a
state shows it with `chip` from `src/parts.ts`.

## The two applets

What was chosen in Settings is in `~/.appliance/shell-window.json`:

```json
{ "workspace": true, "together": false }
```

Without that file the Workspace is on if there are boards already. One that can't be
read is never saved over: Appliance opens as without it, and says so when something is
changed in Settings. What reads a file and then writes over it does so with `locked`
of `src/put.ts`, so that two windows that save at once both keep their change. Here
the lock is `shell-window.lock`, beside the file.

Each window is a process, as Aluminium opens windows only at startup.
`bin/appliance-shell.mjs` starts them and stays: a window asks it to open or
close another by leaving a file for it and sending `SIGUSR2`.

With `"browser": "on"` or `"off"` there, it also starts `bin/serve.mjs`, which
has port 43105 of this computer for as long as Appliance is open. `on`, it hands
out the page for a browser. `off`, it holds the port, so that no other program can
be at that address, and nothing is there. The server has no window. What a person
has to decide goes over a pipe to `bin/appliance-shell.mjs`, and from there to a
window. Nothing sets this yet, and there is no such server on Windows.

The Catalogue reads `appliance runtime search --json`, so the `appliance`
command has to be at least as new as this package. If there is no list, that
command says why in a code, and only that code decides what the page says:

| `error.code`  | Meaning                                                 |
| ------------- | ------------------------------------------------------- |
| `unverified`  | A list came, but it failed its check and was not used   |
| `unreachable` | Nobody answered, or the server is in trouble            |
| `unknown`     | Anything else, also a bad certificate or a sign-in page |

If there is a saved list it prints that, with the same code as its `problem`.
`fetchedAt` is when a list came from the Catalogue. After `unverified` nothing
is installed from the Catalogue until a later check works. So that this holds in
every window and when Appliance is opened again, each refusal is an empty file in
`~/.appliance/shell-catalogue-refused`. A check that worked removes those that
were there when it began. `DesktopStore.install` looks each time, and the buttons
only show it. The files have no say in what is trusted.

On the web each applet is also a page of its own, `catalogue.html` and
`workspace.html`, with a manifest and icon so that it can go on a home screen.

## Agents

Comments go to the agent chosen on the Agents page, kept in
`~/.appliance/shell-agents.json`. Claude Code and Codex are run through
`appliance agent status`, `login`, `logout` and `prepare`, so the `appliance`
command has to be at least as new as this package. `prepare` turns on the
machine's credential proxy for that agent and changes nothing else on it.

bb is started as `bb`, or `BB_CLI` if that is set. Outside a bb thread, on a
computer that isn't bb's server, it also needs `BB_SERVER_URL`. herdr has to be
running.

## Plugins

A folder each, `~/.appliance/shell-plugins/<id>`, with a `plugin.json` and, if it
changes the window, a `main.ts`. **Make…** on the Plugins page writes one to start
from. Edit it there and press **Reload**.

```ts
export default function start(shell) {
  const { Text } = shell.ui; // Aluminium. `import … from 'aluminium'` works too.
  shell.page({ id: 'hello', title: 'Hello', view: () => Text('Hello') });
  shell.command({ id: 'hello', title: 'Show Hello', key: 'o', run: () => shell.open('hello') });
  shell.strip(() => Text(`${shell.appliances().length} appliances`));
  shell.replace('board', (original) => original()); // or 'sidebar'
}
```

The command and the strip are only in the Workspace: who uses apps sees nothing of
building them. A page can be in the Catalogue, with `in: 'catalogue'`.

`Shell` in `src/extend.ts` is all that a plugin is given. It also has `current`,
`places`, `press`, `run` (in the project's terminal), `toast`, `read` and `write` for
a text of its own, and `onStop`.

- The code is one file. It can import Node's modules, but not other files of its
  own: put those together first.
- It runs in Appliance's process, once in each window, and is not confined.
- Appliance's own shortcuts win over a plugin's.
- What is on, and who draws what, is in `state.json` beside the folders.
- `appliance-shell --no-plugins` opens without running any of their code.

`plugin.json` has `version`, `id` and `name`, and may have `about` and what
**Customize** and the Agents page offer:

```json
{
  "version": 1,
  "id": "postgres",
  "name": "Postgres",
  "buttons": [{ "title": "Reset Database", "run": "dropdb app && createdb app", "confirm": true }],
  "blocks": [{ "title": "Database", "hint": "Keep it running", "kind": "service", "run": "postgres -D .data" }],
  "agents": [{ "id": "helper", "name": "Helper", "about": "Works inside.", "run": "helper --prompt {task}" }]
}
```

`blocks` are cards, with the fields they have on a board but no `id`. One with an
empty command, address or text asks for it when it is added. An agent's `run` is
typed into the project's terminal, with `{task}` replaced by one quoted sentence that
names the file with the comments. It has to end by itself, and be installed and
signed in there already.

## Changing Appliance itself

A comment on the window goes to a project called `appliance-desktop`, which
is made with the first one. Writing one needs no Workspace: Settings has the list then, and a file for
that project alone does not turn the Workspace on. Sending puts a copy of `src/` there for an agent to
change. Before that the window shows the whole text that the agent gets, and where it goes: only
what was typed in Appliance's own box, with the names of parts as `src/` has them. Previews in that
project take no comments. The agent's edits are shown line by line. An installed app stops there and
runs none of them. In a checkout, using them writes a copy to
`~/.appliance/shell-desktop`, but only if it builds its first window with sample
data and nothing on screen.

`bin/appliance-shell.mjs` opens the window in a process of its own, from that
copy if there is one. It uses the original instead when the copy ends badly in
its first 15 seconds, or was made from another version of `src/`. Nothing an
agent can edit decides this. An edited copy that starts but can't be used is
undone with `--original`.

## Previews

A preview of `http://localhost:5173` shows that port inside the project, never
one of your computer's. `app:journal` starts and shows an app installed with
`appliance runtime install`. Both go through a server of this computer's own
that the network does not reach. It adds
one script to their pages, and reach into the machine through a shell in it, so
the machine needs Node, which its developer tools include. Any other address is
opened as it is, without comments inside it.

## The board file

`~/.appliance/shell/<name>.json`. Unknown fields are refused, not dropped.

```json
{
  "version": 1,
  "name": "Corner Shop",
  "isolation": "vm",
  "toolbar": [
    { "id": "test", "title": "Test", "run": "pnpm run test" },
    { "id": "deploy", "title": "Deploy", "run": "make deploy", "confirm": true }
  ],
  "blocks": [
    { "id": "tests", "title": "Tests", "kind": "command", "run": "pnpm run test" },
    { "id": "server", "title": "Server", "kind": "service", "run": "pnpm run dev" },
    { "id": "site", "title": "Site", "kind": "preview", "url": "https://example.com" },
    { "id": "notes", "title": "Notes", "kind": "note", "text": "Check it on a phone." }
  ],
  "notes": [{ "id": "note", "on": "run.deploy", "text": "Say where it deploys to." }]
}
```

`isolation` is `shared` unless it says `vm`. Shared projects are folders in
`/persist/workspace/appliances` on the `appliance` machine, and can read each
other's files. `notes` are the comments. One is `on` `run.<id>`, `block.<id>`, `board`, `toolbar`,
`shell`, or `desktop` for Appliance itself. `spot` says where on a page or in the
window it was made. `app.<id>` is the page of the installed app in a card: the page only says
which element, and the comment is typed in Appliance's own box. `page.<id>` is one from before that,
which is sent to an agent once the person says that they wrote it.

## Test it

```sh
pnpm test
pnpm run typecheck
```

The tests drive the whole window on Aluminium's headless backend, over a stand-in
for `appliance` whose shell is a real terminal, except on Windows. They start no
virtual machine.

`.github/workflows/shell.yml` runs them on Linux, macOS and Windows. A test that
fails on one of these because of a fault that is not fixed yet is marked with
`failsOn` from `test/known.ts`, with the reason. The run fails when it starts to
pass: take the mark off then. The same workflow keeps pictures of the main
screens at three widths, made by `screens/run.mjs`, for looking at.

On Linux it also presses real keys in a real window (`screens/keys.test.ts`), which
the headless one can't stand in for, and Tab in the web version in Chrome
(`screens/focus.ts`): each control has to show a ring that nothing cuts and that can
be told from what is round it. It also reads what a screen reader is told there. On Linux and
macOS it presses Comment in the toolbar with the real pointer (`screens/switch.test.ts`). With Chrome here,
or another Chromium in `CHROME`:

```sh
pnpm run build && pnpm run focus
```

macOS is left out while a pull request is a
draft: marking it as ready runs it.

## Known limits

- What fails, finishes or is found is announced to screen readers. Tests show that the
  system or the browser takes it. Nobody has listened to it in one yet.
- A project built in the Workspace can't be made into an app yet, there or with the
  command: its files are only in its machine, and `appliance package` takes a folder
  on this computer.
- Turning the Workspace off, or going back to one window, closes the other window
  and ends what runs in it.
- There is no native phone app. On a phone, use the web pages.
- The terminal is not a full one: programs that draw the screen or ask
  questions, like `vim` or a login prompt, do not work in it.
- Projects can't be deleted here. For one with its own machine use
  `appliance vm delete`. For a shared one remove its folder and board file:
  deleting the shared machine would delete them all.
- A project can't change its isolation after it is made.
- If you already have an `appliance` machine for deploys, setting up the first
  shared project adds developer tools and a workspace to it, for good.
  Appliance asks first.
- Running the CLI from this checkout, set `APPLIANCE_VM` to
  `packages/vm/target/release/appliance-vm` if the engine is not found.
- A page can be commented on if it is an app's own, over http. One whose security
  policy allows neither its own scripts nor a nonce shows no comments.
- Comments on a page can't be sent to an app installed from somewhere else: the
  agent needs its source, in the project whose board shows it. An installed
  app shows a change once it is packaged and installed again.
- Apps with a native window can't be commented on.
- The macOS window's own title bar and menus can't be right-clicked. Comment on
  another part of the window and say so.
- On Windows, stopping a command may do nothing until it ends by itself. The tests
  show this over a stand-in; it was not tried with a real machine.
- On the web, changing Appliance itself is shown with sample data only.
- Signing in with a Claude account needs a terminal:
  `appliance agent login --oauth`.
- Only the words in `src/words.ts` get the capitals of the system. What comes from
  the `appliance` command or an agent is shown as it is.
- Starting a machine can't be cancelled.
- Offline means that the list could not be checked. Whether the computer has a
  connection is not looked at.
- macOS and Linux only.
