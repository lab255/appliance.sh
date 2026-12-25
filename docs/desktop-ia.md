# Desktop information architecture

This page describes two things: the desktop app that ships today, and the
board-based shell meant to replace it. The shell is an early slice in
[`packages/shell`](../packages/shell/README.md); nothing below "Shipping app"
has changed.

## Next: two applets

Appliance is two applets that share one runtime, split as Java's runtime and
developer kit are.

|                   | Catalogue                              | Workspace                                 |
| ----------------- | -------------------------------------- | ----------------------------------------- |
| For               | Getting and using appliances           | Building them                             |
| Who has it        | Everyone                               | Those who turn it on                      |
| Pages             | Browse, Installed, an appliance in use | Boards, New Appliance, Agents, Plugins    |
| Its machine       | `appliance-runtime`                    | `appliance`, or one of an appliance's own |
| Without the other | Works fully                            | Always has the Catalogue too              |

A new computer opens the Catalogue alone. Boards, shells, agents and comments
are nowhere in it, not even switched off. **Build Your Own**, at the foot of its
sidebar, says what the Workspace is and turns it on. Settings turns it off
again, which hides it and deletes nothing. If you had boards before this choice
existed, the Workspace is on.

### Together or apart

With both on, Settings offers two layouts:

| Layout             | Desktop                                  | Phone or narrow window             |
| ------------------ | ---------------------------------------- | ---------------------------------- |
| Together (default) | One window, a switch above the sidebar   | The same switch along the bottom   |
| Apart              | A window each, opened and closed for you | A home-screen app each, on the web |

- Each applet comes back to where you left it, in either layout.
- Cmd/Ctrl+1 and Cmd/Ctrl+2 go to the Catalogue and the Workspace, and bring up
  a missing window when they are apart.
- `appliance-shell catalogue` and `appliance-shell workspace` open one alone,
  whatever Settings says.
- Going from one window to two keeps the one you have as the Workspace, so
  nothing running in it stops. Going back closes the other, and what runs in it
  stops. Settings says so.

On the web, `index.html` has both, and `catalogue.html` and `workspace.html` can
each be added to a home screen under their own name and icon. There is no native
phone app yet.

### The Catalogue

- **Browse** lists the signed catalogue: who publishes each appliance, whether
  they are known, its version and license. **Get** becomes **Open**.
- **Before installing** it asks about an unknown publisher, then lists what the
  appliance wants to reach. What it can do without starts unticked.
- **Installed** opens, stops and uninstalls, and adds an appliance from a file.
- **An appliance in use** fills the window with its own page.

If the catalogue can't be reached, Browse says why. What is installed keeps
working, and adding from a file does too.

### Words

- An **appliance** is one thing in both applets. The Workspace makes it, the
  Catalogue installs it.
- **Get** and **Installed** belong to the Catalogue. **New**, **board** and
  **Send** belong to the Workspace.

## The Workspace: build inside an appliance

You don't build an app in Appliance itself. You make a **new appliance** and
build the app inside it. Its code, tools and servers live there, not among your
computer's own files.

Each appliance opens as a **board**, made of three things:

- **Cards** hold what you want to keep in view: a command and whether it
  worked, a service and its log, a web preview, a note.
- **The toolbar** sits directly over the shell. Each button types a command
  into the shell for you, where you can see it run.
- **The shell** is inside the appliance and keeps its folder and variables. A
  command worth repeating is pinned, and becomes a button.

```
+-----------------+----------------------------------+
| [Cat.] [Work.]  |  card           card           |
| Building        |  card           card           |
|   Corner Shop   |                                  |
|   Field Notes   |                                  |
|                 +----------------------------------+
|                 |  [Dev] [Test] [Deploy...]        |  toolbar
|                 +----------------------------------+
|                 |  corner-shop:/persist/workspace  |  shell,
| + New Appliance |  > type a command                |  inside it
|   Agents        |                                  |
|   Plugins       |                                  |
|   Settings      |                                  |
+-----------------+----------------------------------+
```

### The path

1. **New Appliance** asks for a name, and whether it needs a machine of its
   own. By default it doesn't.
2. If its machine is already running, the board opens at once. If not, setup
   shows its progress there, says why if it fails, and offers to try again.
3. The board opens empty. Run a command, pin it, add a card.
4. **Shut Down** stops the appliance's machine and keeps its files. On the
   shared machine it first names the other appliances that stop with it.

### Machines and isolation

An appliance's isolation policy uses the manifest's own words:

| Policy             | Machine                            | Kept apart by                              |
| ------------------ | ---------------------------------- | ------------------------------------------ |
| `shared` (default) | The one `appliance` machine        | A folder each. This is not a security wall |
| `vm`               | One of its own, a lock in the list | The virtual machine                        |

Appliances on the shared machine run as the same user, so they can read each
other's files and reach each other's servers. Deploys and agents run there too.
Use `vm` for code you don't trust. The policy is chosen when an appliance is
made: changing it later would mean moving its files, which isn't built.

If the `appliance` machine was made only for deploys, the first shared
appliance adds developer tools and a workspace to it. That can't be undone, so
the shell asks first, and says so if the machine has to restart. Installed apps
run on a machine of their own, `appliance-runtime`, which boards never use.

### Comments

Right-click anything, on the desktop or on the web, to say what should change.
It works in three places:

| Where                  | For example                   | What an agent changes            | You see it                  |
| ---------------------- | ----------------------------- | -------------------------------- | --------------------------- |
| Your board             | A button, a card, the toolbar | The board                        | As a list, before it's used |
| Your app, in a preview | A price, a form, a heading    | The app's code, in its appliance | In the app                  |
| Appliance's own window | The sidebar, the Agents page  | A copy of Appliance's source     | Line by line, before use    |

Where one spot could mean two of these, the comment has a choice: the board, or
Appliance itself.

The comment opens where you clicked and is kept in the board's file. A count
stays on each part that has comments and opens them again. The pencil beside a
button's or card's name changes it by hand instead.

**Cmd+Return** (Ctrl+Enter on Windows and Linux) adds the comment. Return alone
starts a new line, and Escape closes the box and keeps what you wrote until you
go to another page.

A small toolbar of icons floats over the end of the board. Each has a name, shown
when you point at it:

- **Comment** (Cmd/Ctrl+Shift+A) makes the next press pick a part, for touch
  screens and keyboards. That press runs nothing.
- **All Comments** lists them, to resolve or to send to an agent. Beside it are
  their number and, once they were sent, how the agent is doing.
- **Customize Board** changes buttons and cards by hand.

Text fields keep their own right-click menu.

### Your app's own pages

A preview of `http://localhost:5173` shows the server inside that appliance.
**Enlarge** gives it the whole board. Its pages get a small script that shows
the comment box and a count on each element that has comments. The page can add
comments and see its own. It can't send them, so nothing reaches an agent until
you press **Send** on the board, where all of them are listed.

`app:journal` shows an app installed on this computer, on the board of the
appliance that holds its source.

### Appliance itself

The first comment on the window makes an appliance called **Appliance Desktop**,
under **This App** in the sidebar. It is an appliance like any other: it has a
board, a shell and comments to send. Its project is a copy of the app's source.

1. The agent changes the copy. The app you are using stays as it is.
2. You read every changed line. This code will run with your access to your
   computer, not inside a machine.
3. **Use and Reopen** checks that it starts, then opens the app again with it.

If it doesn't start, the original opens instead and says so. **Use Original…**
undoes everything, and so does starting it with `--original`. After an update the
new original is used, as the edits were made for the version before.

### Agents

**Agents**, at the foot of the sidebar, is where they are connected and one is
chosen.

| Agent       | Works                                         | Connected by                                          |
| ----------- | --------------------------------------------- | ----------------------------------------------------- |
| Claude Code | Inside the appliance, in its shell            | An API key, or your Claude account from a terminal    |
| Codex       | Inside the appliance, in its shell            | An API key                                            |
| bb          | On your computer, reaching into the appliance | Being installed; you pick the project                 |
| herdr       | On your computer, reaching into the appliance | Being installed and running; you pick Claude or Codex |

Keys go to the `appliance` command's own store on your computer. They are added
to requests on their way out of the machine and never enter it. On the shared
machine every appliance's requests go out the same way, so another appliance
there could use a connected key, though not read it.

**Send** then does this:

1. The comments and the board are written to `.appliance/shell/feedback.md` in
   the appliance and the agent starts in its shell, in plain view. bb and herdr
   are given the same text, and how to run commands in the appliance.
2. The agent may change the app's code there directly. For the board it can
   only propose one, in `.appliance/shell/board.json`.
3. The proposal is listed change by change, commands included. Nothing is used
   until you choose **Use This Board**, and that can be undone.

Claude Code may edit files and is refused anything else it would have to ask
for. Codex runs without limits of its own inside the machine.

### Plugins

A plugin changes Appliance itself: its window, not the appliances in it. **Plugins**
in the sidebar, or in Settings, adds, turns off and removes them. They work in the
Catalogue as well, for people who only use appliances.

What appliances are built with is something else: see
[building blocks](building-blocks.md).

| A plugin can            | For example                                               |
| ----------------------- | --------------------------------------------------------- |
| Add a page              | An overview of everything that is running                 |
| Add a command           | A menu entry and a shortcut                               |
| Add to the bottom line  | What is running, or the state of a build                  |
| Replace a part          | Its own sidebar list, or another way to show a board      |
| Offer more in Customize | Ready-made buttons and cards, and agents to send comments |

The first four are code, and the last is only a list of commands. That decides
what you are told before you add one:

- **Code** runs as part of Appliance, with all your access to your computer. You
  see all of it first, as with edits to Appliance.
- **Commands** run inside the appliance they are used in, and only once you ask.

These principles are bb's:

| Principle                             | In Appliance                                                                |
| ------------------------------------- | --------------------------------------------------------------------------- |
| Named places to extend                | The table above, and nothing by reaching into the window                    |
| Appliance's own parts use the same    | The basic cards do. Its pages don't yet                                     |
| One of several draws a part: you pick | **Who Draws What** on the Plugins page. Appliance's own is always a choice  |
| A failure stays where it is           | The part goes back to Appliance's own, and the Plugins page says why        |
| It starts whole or not at all         | One that fails while starting leaves nothing behind                         |
| Changes show at once                  | Adding, turning off and **Reload** need no restart                          |
| Always a way back                     | One that ends Appliance while starting is off next time, and `--no-plugins` |

**Plugins or edits?** Commenting on the window has an agent edit a copy of
Appliance's source, which an update puts aside. A plugin is kept through updates.
So the next step is for the agent to write a plugin where one is enough, and edit
the source only where it isn't.

Also not built: plugins in the Catalogue, signed and with updates that show what
changed. The functions a plugin is given may still change until then.

### What changes, and why

| Today                                                    | With boards                                                                |
| -------------------------------------------------------- | -------------------------------------------------------------------------- |
| Up to nine destinations, one per part of the platform    | A list of what you are building                                            |
| User and developer modes with different navigation       | Two applets, and the second is only there once you ask for it              |
| Pages are fixed                                          | Cards and buttons are added, reordered and removed (Customize, Cmd/Ctrl+E) |
| The terminal is a dock, separate from the page's buttons | Buttons run in the shell below them, so the command is always visible      |
| One shared local machine                                 | One shared machine, and a separate one where the isolation policy asks     |

### Where today's screens go

The slice has appliances and their boards only. Everything else stays in the
shipping app, which should not be retired until each row here has a home.

| Screen                    | Planned home                                       |
| ------------------------- | -------------------------------------------------- |
| Projects, Deploy          | Buttons and cards on the appliance's own board     |
| Machine                   | Each appliance's page; the rest on a Machine board |
| Installed Apps, Catalogue | The Catalogue applet, built                        |
| Agents                    | The Agents page connects them; sessions undecided  |
| Cloud, workspace switcher | A Targets board                                    |
| User and developer modes  | The Workspace, on or off, built                    |
| Settings                  | Settings in either applet; most of it is not moved |
| Setup, team access        | Not decided                                        |

### Rules

- **Using never shows building.** Whoever has not turned the Workspace on sees none
  of it: no page, menu item, shortcut or right-click comment.
- **Commands run inside the appliance.** The shell has no way to run one on
  your computer. It uses the `appliance` command there to list, start, stop
  and enter appliances and to keep agents' keys. It starts bb or herdr only
  when you send them comments, an installed app only when you load its preview,
  and an edited Appliance only when you have read the edits and chosen them.
- **A board never acts on its own.** It may be someone else's. Opening it runs
  no command and loads no page, and each button shows its command.
- **A plugin is read, then added.** Its code runs with your access, so all of it is
  shown first. Boards don't depend on plugins.
- **An agent proposes, you decide.** No board an agent writes is used unseen,
  and no line of Appliance itself.
- **A preview stays in its appliance.** A board may be someone else's, so a local
  address on it never means a server on your computer.
- **A button can ask first.** Its title then ends in an ellipsis and the alert
  shows the command.
- **Cancel is the default** where a yes ends, deletes or undoes something, or may.
  Escape cancels. So does Return, unless the keyboard was moved to another button
  first: on Windows and the web, Return presses the button that has it.
- **The file is the truth.** Changes made outside the app are never
  overwritten, and a file that cannot be read is left alone.
- **One definition, two places.** The same TypeScript and Aluminium UI runs on
  native controls on the desktop and on DOM controls in a browser. Only the
  host behind it differs.

### Open questions

- **From the Workspace to the Catalogue.** There is no **Install** on a board yet.
  An appliance you built is packaged in a terminal, then added from its file.
  Publishing it to the catalogue is not designed.
- **Edits across updates.** An update puts your edits to Appliance aside. Plugins are
  kept, so an agent should write one of those where it can.
- **Sharing edits.** An edited Appliance is on one computer only.
- **Where the files live.** They are kept only in the appliance.
  `appliance vm dev up --mount` could share a folder of yours instead, which
  suits an editor on your computer and gives up some of the separation.
- **Where the board lives.** It is on your computer, in
  `~/.appliance/shell/<name>.json`, so it can be read while the appliance is
  off. To be shared with the code it would have to move inside.

## Shipping app

The desktop app has user and developer modes. Both modes keep the workspace
switcher, app-mode control, and Settings access in the shared shell. Navigation
is generated by `packages/app/src/lib/app-navigation.ts`; routes are defined in
`packages/app/src/router/routes.tsx`.

### User mode

User mode opens at **Installed Apps** and shows three navigation items:

- **Installed Apps** (`/apps`) lists apps for the selected workspace. Users can
  search, install a local bundle, open or stop apps, and see the command for
  app logs.
- **Catalogue** (`/catalogue`) shows the verified signed index with search,
  category filters, freshness status, and install controls.
- **Settings** (`/settings`) contains mode selection, team access when
  available, updates, preferences, entitlement review, and build information.

### Developer mode

Developer mode includes Installed Apps, Catalogue, and Settings, plus these
surfaces when the current host and key role support them:

- **Setup** (`/setup`) connects to an installation or prepares a local machine.
  It is emphasized while an operator has no configured target.
- **Projects** (`/projects`) lists projects and recent activity. Deploy from
  `/projects/deploy`; project and environment details use nested routes.
- **Agents** (`/agents`) lists and starts coding-agent sessions on desktop hosts
  with a managed VM.
- **Machine** (`/machine`) shows local VM lifecycle, runtime details, workloads,
  egress controls, credential rules, and diagnostics.
- **Cloud** (`/cloud`) lists connected cloud installations. Installation setup
  uses `/cloud/bootstrap` and `/cloud/bootstrap/run`; detail uses `/cloud/:id`.

Operator-only screens are hidden for member keys and are also guarded at the
route level. The API server remains the authorization boundary.

### Shared shell behavior

The terminal dock and terminal-session provider sit outside the route outlet,
so shell and agent terminals stay mounted while users navigate. The workspace
switcher selects the local machine or a configured cloud target and updates the
data shown by workspace-aware pages, including Installed Apps.

Standalone invite and setup-complete pages do not render the app shell. All
other primary pages render inside it.

### Routes

| Route                                   | Screen                          |
| --------------------------------------- | ------------------------------- |
| `/apps`                                 | Installed Apps                  |
| `/catalogue`                            | Catalogue                       |
| `/setup`                                | Setup                           |
| `/setup/connect`                        | Connect                         |
| `/setup/doctor`                         | Local prerequisites             |
| `/projects`                             | Projects                        |
| `/projects/deploy`                      | Deploy                          |
| `/projects/:id`                         | Project detail                  |
| `/projects/:projectId/environments/:id` | Environment detail              |
| `/agents`                               | Agents                          |
| `/machine`                              | Local machine                   |
| `/cloud`                                | Cloud installations             |
| `/cloud/bootstrap`                      | Cloud installation setup        |
| `/cloud/bootstrap/run`                  | Cloud installation progress     |
| `/cloud/:id`                            | Cloud installation detail       |
| `/settings`                             | Settings                        |
| `/deployments` and `/deployments/:id`   | Deployment list and detail      |
| `/invite` and `/setup-complete`         | Standalone access/setup screens |

Older deep links redirect to their current equivalents: `/dashboard` to
`/projects`, `/connect` to `/setup/connect`, `/clusters` to `/machine`,
`/bootstrap` to `/cloud/bootstrap`, `/local-runtime` to `/machine`, and
`/local-runtime/deploy` to `/projects/deploy`. Query parameters used by setup
and deploy flows are preserved by these redirects.

> **Amendment 2026-11-11 (GLA-333, verified against checkout 00a0bdd4fbd1314ada6e6d64a216f624ab568a15):** Superseding the blanket query-preservation claim above (GLA-328 recon X10): the bootstrap and deploy alias helpers preserve the search string, but `/connect` uses literal `<Navigate to="/setup/connect" replace />` and drops query parameters. Evidence: `packages/app/src/router/routes.tsx:124`, `packages/app/src/router/routes.tsx:131`, `packages/app/src/router/routes.tsx:272`. The listed destination routes remain correct; query preservation applies to those helpers, not every redirect.
