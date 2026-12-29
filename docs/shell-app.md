# The new desktop as a Mac app

`packages/shell` can be made into a Mac app that needs nothing else installed. For now it is called
**Appliance Preview** and sits beside the released Appliance. It is for Apple silicon, from macOS 13.5.

Nothing publishes it yet.

## Make it

On a Mac with Apple silicon, Xcode's command line tools, installed packages and a built Aluminium
([how](../packages/shell/README.md#run-it)):

```sh
cd packages/shell
node scripts/package.mjs           # .package/Appliance Preview.app
node --test app/package.test.mjs   # checks it, and opens no window
```

`--dmg` also makes a disk image, which takes some minutes. `.github/workflows/shell-app.yml` makes the app for each
pull request, opens it with sample data and keeps pictures of its window.

What it is called is in `app/preview.json`. A later app is made in the same way from another such file, chosen with
`--build`:

| In it        | What it is                                                               |
| ------------ | ------------------------------------------------------------------------ |
| `name`       | As shown in the Finder, the Dock and the menus                           |
| `identifier` | How macOS tells it from other apps. `sh.appliance.desktop` is refused    |
| `icon`       | A file beside it                                                         |
| `updates`    | The address of its update feed. Refused as long as there is no updater   |
| `changeable` | `true` has a switch in Settings for "Change Appliance itself". See below |

## What is in it

| Part                                            | From                                                  | Signed by           |
| ----------------------------------------------- | ----------------------------------------------------- | ------------------- |
| `appliance`, `appliance-credhelper`, the engine | The released app of the same version, unchanged       | Appliance's release |
| Node                                            | nodejs.org, by its checksum, without its symbol names | This build          |
| Aluminium's native part                         | This checkout                                         | This build          |
| The page for browsers                           | This checkout                                         | This build          |
| `ws`, for its server                            | npm, as in `pnpm-lock.yaml`                           | This build          |
| The shell's source, and a small launcher        | This checkout                                         | This build          |

It is 311 MB installed and 91 MB as a disk image, about as large to download as the released app. The command line
tool is 182 MB of it and Node 98 MB.

Right after a release its Mac app is not there yet, and then this stops with a 404. For tests there is `--or-older`: it
takes the newest release before it that has one, checks it in the same way, and says so. It is refused with `--identity`
and `--dmg`, so an app for other people never has the programs of an older release.

The launcher (`app/launcher.swift`) is what macOS starts. It starts Node with `bin/appliance-shell.mjs`, passes on
what macOS asks of the app, and has no icon in the Dock. A window's own process has that. If one of these programs
ends without the others, they end too, so no window stays behind that nothing looks after.

**Where it loads code from.** Only from inside the app, which its signature covers. Modules imported by name lie next to
what imports them, as Node would look for them further up too, as far as the home folder. A test plants some there, and
another writes down all that is loaded, also by the server for browsers. Node does not listen for the signal that would open a port for a debugger.

**What it runs.** `appliance` by its full path, which is told to use the engine inside the app. That `appliance` is the
released one: if the engine inside does not answer, it looks for the one in `~/.appliance/bin` and on the `PATH`. `bb`
and `herdr` are looked for in the system's folders, then in `/opt/homebrew/bin`, `/usr/local/bin`, `/opt/local/bin` and
`~/.local/bin`.

**Variables.** Any program can set some for all apps that are opened later. The launcher keeps only `HOME`, `USER`,
`LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `LC_*`, `SSH_AUTH_SOCK` and `__CF_USER_TEXT_ENCODING`, so a proxy set in that way
is not used. A `bb` in another place can be named when the app is opened:

```sh
open "Appliance Preview.app" --args --bb <path of bb> --bb-server <its address>
```

The path has to be a full one, and the address on this computer or with `https`. Anything else is left out.

## Rights

Everything has the hardened runtime. Node is signed as `<identifier>.node`, not as the app, because it runs any script it
is given.

| Program                               | Rights                                 |
| ------------------------------------- | -------------------------------------- |
| Node                                  | `allow-jit`, as it compiles JavaScript |
| The engine                            | `com.apple.security.virtualization`    |
| `appliance`, the helper, the launcher | None                                   |

Without `--identity` everything of this build gets a signature that is good for this computer only. Then nothing shows
that Node and Aluminium's part are from the same people, so Node also needs `disable-library-validation`. With a
Developer ID for both it should not. That has not been tried: no build with a real identity was made.

A release needs `--identity` with the Developer ID of the released app, and then Apple's notarisation of the disk
image, as `packages/desktop/scripts/notarize-macos.mjs` does it. Node's own signature could not be kept: it has a right
for debugging that Apple refuses.

## Beside the released app

| Both use                                                                       | Each has its own                             |
| ------------------------------------------------------------------------------ | -------------------------------------------- |
| `~/.appliance`: machines, installed apps, projects, trusted publishers, logins | Name, identifier, icon and place in the Dock |
| Keys, in the Keychain                                                          | macOS preferences and the web view's data    |

The preview takes over no links, puts no command on the `PATH`, and does not look for updates.

**Both open at once.** They show the same machines and apps, and what one stops is stopped in the other. Saving a login
takes a lock that the released app respects from 1.69.0 on. An older one can overwrite what the preview saved.

**The engine.** The preview uses the engine inside it and never writes to `~/.appliance/bin`. So on a Mac that has
only the preview, an `appliance` command installed separately finds no engine. The released app still puts its own
engine there. From the release after 1.70.0 an engine says which version it is from (`engineVersion` in
[`capabilities --json`](capabilities.md)), so that a newer one can be told from an older one.

**If you delete the preview.** Nothing you made goes with it. One thing stops working: a machine in which the preview
let an agent use its key asks the preview's `appliance` for that key. Send that agent something from another Appliance,
or run this with the machine running, and it asks that one instead. It only
prints a command and starts no agent:

```sh
appliance agent prepare --type claude-code --vm <machine> --task test
```

## Changing Appliance itself

"Change Appliance itself" and plugins with code run as part of Appliance, with all of a person's access to the
computer. The app's signature doesn't cover them. In an app built with `"changeable": true` both are off until a person
turns them on in Settings, after a warning. Appliance restarts then, and when they are turned off.
The question names what is already there and would be used.

While they are off:

- An edited copy in `~/.appliance/shell-desktop` is neither used nor deleted.
- Plugins with code are listed, and say where to turn them on. Those that only add buttons, cards and agents work.
- A project that was made to change Appliance stays, and is not shown.

With `"changeable": false` there is no switch, and they are always off. That is in `build.json` inside the app, which the
signature covers, so no variable or setting changes it. An app without that file is damaged and does not start. A
checkout has no such file, and they are always on.

The choice is `changes` in `~/.appliance/shell-window.json`. It keeps out code that a person didn't ask for, not a
program that already runs as that person: such a program can write to that file and to the plugins too. Its code then
runs in this app, with the permissions you gave the app in macOS, such as folders and the local network. While changes
are on, the app says so each time it opens. That is a hint, not a guard: the code that runs then can hide it.

### The way back

Settings is part of what can be changed, so an edited copy or a plugin could keep changes on. If you don't trust what
runs, quit the whole app, with every window, and open it like this. An app that is still open doesn't take it:

```sh
open -a "Appliance Preview" --args --original
```

Before any window opens, this turns changes off and deletes the edited copy. Plugins stay, and those with code don't run.
To leave out the code of plugins only this time, use `--no-plugins`. An edited copy can ignore that.

## What an updater needs

There is none. Before there is:

- **Its own feed and file names.** The released app reads `latest.json` and puts whatever its archive holds in the
  app's place. The preview must neither read nor write that file, nor publish under a name it uses
  (`Appliance_aarch64.app.tar.gz`, `Appliance_aarch64.dmg`).
- **A key to sign updates with**, its public half built into the app, and a check that the new app has the same
  identifier and Developer ID and a higher version.
- **Notarised builds**, or macOS refuses the new one.
- **Swapping while it runs.** The launcher, Node, commands and engines of running machines are open files in the app.
  The old app is moved aside, not written over, and kept until the new one has opened a window.
- **A way back** when the new one does not start.
- **Asking first.** It looks once a day, and installs only on a yes.
