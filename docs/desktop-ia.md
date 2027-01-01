# Desktop information architecture

This page describes two things: the desktop app that ships today, and the
board-based desktop meant to replace it. The new one is an early slice in
[`packages/shell`](../packages/shell/README.md); nothing below "Shipping app"
has changed.

## Next: two applets

Appliance is two applets that share one runtime, split as Java's runtime and
developer kit are.

|                   | Catalogue                      | Workspace                              |
| ----------------- | ------------------------------ | -------------------------------------- |
| For               | Getting and using apps         | Building them                          |
| Who has it        | Everyone                       | Those who turn it on                   |
| Pages             | Home, Installed, an app in use | Boards, New Project, Agents, Plugins   |
| Its machine       | `appliance-runtime`            | `appliance`, or one of a project's own |
| Without the other | Works fully                    | Always has the Catalogue too           |

A new computer opens the Catalogue alone. Boards, terminals and agents
are nowhere in it, not even switched off. What Appliance itself should do
differently can be said there too: see [Appliance itself](#appliance-itself).
**Build Your Own**, at the foot of its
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

- **Home** is the first page. **Your apps** has those that are installed, each with
  how it is and **Open**: two rows of them, or three below each other in a narrow
  window, and the rest on **Installed**. What failed comes first, so it is seen. Below are the apps of the signed catalogue
  that are not installed, as cards: an app's name, who publishes it, whether they
  are known, and what it is for. The first two by Appliance are larger, under
  **From Appliance**, and the others are under **More apps**. An app is only once on
  the page. At the end, who has not turned on the Workspace finds how to make apps.
  A part with nothing in it is left out, with its heading.
- **A search or a category** is of all apps, and what is found takes the place of
  those parts. The search field is in the window's toolbar, or on the page where
  there is none. An app has its first letter for an icon until the catalogue has
  icons.
- **An app's page** opens from its card: its version, licence and category, what
  it is for, and **Get** or **Update**. Once it is installed, it lists what the
  app may do. **Take Back** asks first, and says what that costs: without
  most permissions the app doesn't open until it is installed again and they are
  allowed. **Install Again** shows once something was taken back. What was not
  used for 30 days is marked, and so is what doesn’t work yet: a folder on this
  computer.
- **Before installing**, the app's page asks. Who made it and its version stay in
  sight. If nobody vouches for the publisher, a warning says so before **Get**, and
  a question after it, which Return and Escape answer with no. Then the page lists
  what the app wants to reach, in place of **Get**. What it needs is ticked and
  stays so. What it can do without starts unticked, and what
  doesn’t work yet can’t be ticked. The keyboard starts on
  **Cancel**, and Return alone never installs or allows anything. An app from a
  file is asked about on **Installed**, under its path, which can’t be changed until
  there is an answer. If the Catalogue has another file by then, the question ends.
- **What was on the screen is what is installed**, for **Get**, **Update** and
  **Install Again**. If the Catalogue has another file by then, nothing is
  installed, and the page says so and shows what is there now. If the
  `appliance` command is too old to check this, nothing is installed either, and
  the page says that a part of Appliance is missing.
- **Installed** opens, stops and uninstalls, and adds an app from a file.
- **An app in use** fills the window with its own page.

If there is no list, Home says which of these it is. What is installed keeps
working, and adding from a file does too.

- **It can't be reached.** Nobody answered, or the server is in trouble.
- **It couldn't be verified.** A list came, but its signature or key is wrong, or
  it is older than one seen before. It is not used, and this never reads like a
  bad connection. A list from before stays in view, and nothing can be got from it.
- **It can't be shown.** Anything else. It is not guessed which of the two it is.

### States

Every place says what is going on in the same five ways, drawn by `states.ts`:

| State         | What it shows                                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Loading       | Nothing for a moment, then what it waits for. After ten seconds, that it takes longer than usual, and **Cancel** if it can stop |
| Empty         | What belongs there, and the way to put it there                                                                                 |
| Failed        | What failed, and **Try Again**. What the program said is under **Show Details**                                                 |
| Offline       | What could not be checked and when it last was. What was there stays, but nothing new can be got from it                        |
| Not available | What this computer, or a browser, can't do here, and what to do instead                                                         |

An app, a project, a card and a terminal show their state as a chip: an icon and
one word, never a colour alone.

### Words

Every word the window shows is in `src/words.ts`, and a test finds the ones that
are not. It also refuses words that are ours and not people's, like "VM" or
"shell". The code keeps those names: an app and a project are both an
`Appliance` there.

- An **app** is what you get from the Catalogue. A **project** is what you make in
  the Workspace. A project becomes an app once it is packaged.
- **Get** and **Installed** belong to the Catalogue. **New**, **board** and
  **Send** belong to the Workspace.
- A project has a **terminal**, and runs on a **machine**.
- They are written as a sentence is. Titles, buttons and commands get their
  capitals for macOS and Linux as they are shown, and stay as written on Windows.

## The Workspace: build inside a project

You don't build an app in Appliance itself. You make a **new project** and
build the app inside it. Its code, tools and servers live there, not among your
computer's own files.

Each project opens as a **board**, made of three things:

- **Cards** hold what you want to keep in view: a command and whether it
  worked, a service and its log, a web preview, a note.
- **The toolbar** sits directly over the terminal. Each button types a command
  into the terminal for you, where you can see it run.
- **The terminal** is inside the project and keeps its folder and variables. A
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
|                 |  corner-shop:~                   |  terminal,
| + New Project   |  > type a command                |  inside it
|   Agents        |                                  |
|   Plugins       |                                  |
|   Settings      |                                  |
+-----------------+----------------------------------+
```

### The path

1. **New Project** asks for a name, and whether it needs a machine of its
   own. By default it doesn't.
2. If its machine is already running, the board opens at once. If not, setup
   shows its progress there, says why if it fails, and offers to try again.
3. The board opens empty. Run a command, pin it, add a card.
4. **Shut Down** stops the project's machine and keeps its files. On the
   shared machine it first names the other projects that stop with it.

### Machines and isolation

A project's isolation policy uses the manifest's own words:

| Policy             | Machine                            | Kept apart by                              |
| ------------------ | ---------------------------------- | ------------------------------------------ |
| `shared` (default) | The one `appliance` machine        | A folder each. This is not a security wall |
| `vm`               | One of its own, a lock in the list | The virtual machine                        |

Projects on the shared machine run as the same user, so they can read each
other's files and reach each other's servers. Deploys and agents run there too.
Use `vm` for code you don't trust. The policy is chosen when a project is
made: changing it later would mean moving its files, which isn't built.

If the `appliance` machine was made only for deploys, the first shared
project adds developer tools and a workspace to it. That can't be undone, so
Appliance asks first, and says so if the machine has to restart. Installed apps
run on a machine of their own, `appliance-runtime`, which boards never use.

### Comments

Right-click anything, on the desktop or on the web, to say what should change.
It works in three places. The first two are the Workspace's:

| Where                  | For example                   | What an agent changes          | You see it                  |
| ---------------------- | ----------------------------- | ------------------------------ | --------------------------- |
| Your board             | A button, a card, the toolbar | The board                      | As a list, before it's used |
| Your app, in a preview | A price, a form, a heading    | The app's code, in its project | In the app                  |
| Appliance's own window | The sidebar, the Agents page  | A copy of Appliance's source   | Line by line, before use    |

Where one spot could mean two of these, the comment has a choice: the board, or
Appliance itself.

The comment opens where you clicked and is kept in the board's file. A count
stays on each part that has comments and opens them again. The pencil beside a
button's or card's name changes it by hand instead.

**Cmd+Return** (Ctrl+Enter on Windows and Linux) adds the comment. Return alone
starts a new line, and Escape closes the box and keeps what you wrote until you
go to another page.

**Comment** in the window's toolbar, at the same place on every page, is a switch
(Cmd/Ctrl+Shift+A, and in the View menu). While it is on, what you point at gets
an outline, and a press comments on it and runs nothing. It stays on until you
turn it off. A line that floats over the end of the page says so, and has
**Done**. That, like Escape, closes an open comment first, and then turns the
switch off. The sidebar still leads to other pages. An app's own page keeps its
presses and has nothing drawn over it, so the line is in the row above it. The
switch is off while you use Customize, which is for changing the board by hand,
and in each new window.

A small toolbar of icons floats over the end of the board. Each has a name, shown
when you point at it:

- **Comment** is the same switch.
- **All Comments** lists them, to resolve or to send to an agent. Beside it are
  their number and, once they were sent, how the agent is doing.
- **Customize Board** changes buttons and cards by hand.

Text fields and the pages of apps keep their own right-click menu.

### Your app's own pages

A preview of `http://localhost:5173` shows the server inside that project.
**Enlarge** gives it the whole board. Its pages get a small script that shows
the comment box and a count on each element that has comments. The page can add
comments and see its own. It can't send them, so nothing reaches an agent until
you press **Send** on the board, where all of them are listed.

`app:journal` shows an app installed on this computer, on the board of the
project that holds its source.

### Appliance itself

The first comment on the window makes a project called **Appliance Desktop**,
under **This App** in the sidebar. It is a project like any other: it has a
board, a terminal and comments to send. Its code is a copy of the app's source.

Writing such a comment needs no Workspace. A right click on any part of the window
opens it, and so does **Comment** in the menu. It is kept on this computer and
changes nothing. Settings lists them, to read and to resolve. To have an agent
work on them, turn on the Workspace. How to comment is said once, when the
first app is opened or the Workspace is turned on.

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

| Agent       | Works                                       | Connected by                                          |
| ----------- | ------------------------------------------- | ----------------------------------------------------- |
| Claude Code | Inside the project, in its terminal         | An API key, or your Claude account from a terminal    |
| Codex       | Inside the project, in its terminal         | An API key                                            |
| bb          | On your computer, reaching into the project | Being installed; you pick the project                 |
| herdr       | On your computer, reaching into the project | Being installed and running; you pick Claude or Codex |

Keys go to the `appliance` command's own store on your computer. They are added
to requests on their way out of the machine and never enter it. On the shared
machine every project's requests go out the same way, so another project
there could use a connected key, though not read it.

**Send** then does this:

1. The comments and the board are written to `.appliance/shell/feedback.md` in
   the project and the agent starts in its terminal, in plain view. bb and herdr
   are given the same text, and how to run commands in the project.
2. The agent may change the app's code there directly. For the board it can
   only propose one, in `.appliance/shell/board.json`.
3. The proposal is listed change by change, commands included. Nothing is used
   until you choose **Use This Board**, and that can be undone.

Claude Code may edit files and is refused anything else it would have to ask
for. Codex runs without limits of its own inside the machine.

### Plugins

A plugin changes Appliance itself: its window, not what is in it. **Plugins**
in the sidebar, or in Settings, adds, turns off and removes them. They work in the
Catalogue as well, for people who only use apps.

What projects are built with is something else: see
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
- **Commands** run inside the project they are used in, and only once you ask.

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
| The terminal is a dock, separate from the page's buttons | Buttons run in the terminal below them, so the command is always visible   |
| One shared local machine                                 | One shared machine, and a separate one where the isolation policy asks     |

### Where today's screens go

The slice has apps, projects and their boards only. Everything else stays in the
shipping app, which should not be retired until each row here has a home.

| Screen                    | Planned home                                       |
| ------------------------- | -------------------------------------------------- |
| Projects, Deploy          | Buttons and cards on the project's own board       |
| Machine                   | Each project's page; the rest on a Machine board   |
| Installed Apps, Catalogue | The Catalogue applet, built                        |
| Agents                    | The Agents page connects them; sessions undecided  |
| Cloud, workspace switcher | A Targets board                                    |
| User and developer modes  | The Workspace, on or off, built                    |
| Settings                  | Settings in either applet; most of it is not moved |
| Setup, team access        | Not decided                                        |

### Rules

- **Using never shows building.** Whoever has not turned the Workspace on sees none
  of it: no page, menu item or shortcut. Comments on Appliance itself are not
  building: they can be written, and nothing else.
- **Commands run inside the project.** The window has no way to run one on
  your computer. It uses the `appliance` command there to list, start, stop
  and enter projects and to keep agents' keys. It starts bb or herdr only
  when you send them comments, an installed app only when you load its preview,
  and an edited Appliance only when you have read the edits and chosen them.
- **A board never acts on its own.** It may be someone else's. Opening it runs
  no command and loads no page, and each button shows its command.
- **A plugin is read, then added.** Its code runs with your access, so all of it is
  shown first. Boards don't depend on plugins.
- **An agent proposes, you decide.** No board an agent writes is used unseen,
  and no line of Appliance itself.
- **A preview stays in its project.** A board may be someone else's, so a local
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
  A project you built is packaged in a terminal, then added from its file.
  Publishing it to the catalogue is not designed.
- **Edits across updates.** An update puts your edits to Appliance aside. Plugins are
  kept, so an agent should write one of those where it can.
- **Sharing edits.** An edited Appliance is on one computer only.
- **Where the files live.** They are kept only in the project.
  `appliance vm dev up --mount` could share a folder of yours instead, which
  suits an editor on your computer and gives up some of the separation.
- **Where the board lives.** It is on your computer, in
  `~/.appliance/shell/<name>.json`, so it can be read while the project is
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
