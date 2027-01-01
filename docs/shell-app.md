# The new desktop as a Mac app

`packages/shell` can be made into a Mac app that needs nothing else installed. For now it is called
**Appliance Preview** and sits beside the released Appliance. It is for Apple silicon, from macOS 13.5.

Nothing publishes the preview. The one with [both desktops](#both-desktops-in-one-app) is what a release has for Apple
silicon.

## Make it

On a Mac with Apple silicon, Xcode's command line tools, installed packages and a built Aluminium
([how](../packages/shell/README.md#run-it)):

```sh
cd packages/shell
node scripts/package.mjs           # .package/Appliance Preview.app
node --test app/package.test.mjs   # checks it, and opens no window
```

`--dmg` also makes a disk image, which takes some minutes. `.github/workflows/shell-app.yml` makes the app for each
pull request, opens it with sample data and keeps pictures of its window. It also opens the one with both desktops on
macOS 15.

macOS lets an app load a page over plain `http` only from this computer's own addresses, and from the names in its
`Info.plist`. Nothing but the packaged app has that rule, so a preview that works from a checkout proves nothing:
`APP=<an app> node --test app/previews.test.mjs` loads pages under the rule of that app, without a window. Each pull
request and each release does this.

**Where pages keep their cookies on a Mac.** From macOS 14 on each project and each installed app has a store of its
own in the system's web view, for cookies, local storage, databases, service workers and the cache (`store` of
Aluminium's `WebView`). A web page in a card uses the store of the project whose board has the card, and an installed
app uses the same one in a card and on its own page. Everything is at `http://127.0.0.1:<port>`. Without its store a
page is not shown: the card says why.

Which store is whose is in `~/.appliance/shell-pages/<identifier>/stores.json` (`src/page-stores.ts`):

- A project's store is that of its machine. A machine that is made again under the same name gets a new one. A project
  on the shared machine is known by its name.
- An app's store is that of its installation. An update goes on with it where it keeps the permissions: both versions
  are signed with the same key, or it is the same file again, signed or not. In any other case, and when an app is
  installed again after it was uninstalled, it gets a new one. Which app and which installation a page belongs to is
  what `appliance runtime open --print --json` says with the address of the page.
- What belongs to a project or an app that is gone, or that another one took the place of, is removed: when Appliance
  starts, and when a person takes the project off the list or uninstalls the app. This is tried at each start until no
  other window is open and it is gone. Its id is never used again. Showing a page never removes anything. A project that has a machine of its own is there for as long as the machine is.

With the first start of a version that has this, people are signed out of each app and each project once.

On macOS 13 there is one store for all. There a project's page is at `http://[::1]:<port>` and installed apps are at
`http://127.0.0.1:<port>`. The two share no cookies, and neither needs a name to be looked up. Projects do share
cookies with each other, which their cards say.

**Where a page in a card can lead.** A link, a script or a redirect of a page from this computer opens only what is at
the page's own host and port. Another address is not loaded, and the card shows it instead. A page of the web may go on
to others at `https`, and to none on this computer. So may an installed app that is opened on its own page. Aluminium
asks before each one (`opens` of its `WebView`). On Linux a page from this computer may go on to `https` too: WebKitGTK
asks about a video in a page as it does about a link, and does not say which it is.

**What a page can have in a frame.** Pages of the web, and what its own server has. Another server of this computer is
not loaded, whatever the page is and however deep the frame: that is one at `127.0.0.1`, `::1`, `localhost` or a name
under `localhost`, at another port or by another of these names. Aluminium sees to it, and the note below the page says
which server it was. On Linux it is refused as a link would be, so the card says above the page that it leads to another
address.

The pages of projects, and of installed apps in a card, go through the page server in `src/desktop-pages.ts`. Two more
things are so for them, and not for a card with a page of the web, which is loaded as it is:

- The server adds a `Content-Security-Policy` of its own, beside the one that comes with the page. A frame can have the
  page's own server and pages of the web, and no other server of this computer. The card says when a part of the page
  is empty for that reason.
- There is no service worker. Its registration fails as it does where a browser has
  none, and the page goes on. What works offline can only be tried in a browser.

An installed app that is opened on its own page has neither of these two.

What it is called is in `app/preview.json`. A later app is made in the same way from another such file, chosen with
`--build`:

| In it        | What it is                                                               |
| ------------ | ------------------------------------------------------------------------ |
| `name`       | As shown in the Finder, the Dock and the menus                           |
| `identifier` | How macOS tells it from other apps. `sh.appliance.desktop` is refused    |
| `both`       | `true` has the earlier desktop in it too. See below                      |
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

The launcher (`app/launcher`) is what macOS starts. It starts Node with `bin/appliance-shell.mjs`, passes on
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
is not used. A `bb` in another place can be named when the app is opened, but not in the one with both desktops:

```sh
open "Appliance Preview.app" --args --bb <path of bb> --bb-server <its address>
```

The path has to be a full one, and the address on this computer or with `https`. Anything else is left out.

## Both desktops in one app

`app/appliance.json` makes an app called **Appliance** that opens the new desktop and has the earlier one in it, whole,
at `Contents/Helpers/Appliance.app`. People know that one as **Appliance Classic**. The `appliance` command, the engine and the key helper are used from there, so they
are in the app once.

```sh
node scripts/package.mjs --build app/appliance.json --inside <Appliance.app>
```

`--inside` takes an earlier desktop that was made for this: `ApplianceInside` in its `Info.plist` is true, and it has no
updater. The released one is refused. With `--identity` it has to be signed by Appliance's team. For tests
`node app/stand-in.mjs` makes a stand-in from the released app that the packager got before.

**The engine for the command.** An `appliance` command that was installed by itself, with npm for example, looks for the
engine in `~/.appliance/bin`. Before either desktop opens, the launcher puts the engine of the package there if that very
one is not there yet. It copies the bytes, which keeps the signature, and signs nothing. The copy only takes the name once
macOS has confirmed that Appliance released it and that starting VMs is the only right it has, so a package made without
`--identity` from an engine of your own puts none there. The folder may not be a link or be open to others for writing. A
VM that is running goes on with the engine that it has. If anything is wrong, the desktop opens all the same, and the
system log says why:

```sh
log show --last 1h --predicate 'subsystem == "sh.appliance.app" && category == "engine"'
```

Appliance Classic leaves that engine alone. If it differs from the one in the package, it installs its own as before, and
signs that on this computer.

**Which one opens.** The launcher reads `~/.appliance/desktop-choice.json` each time:

```json
{ "version": 1, "desktop": "new" }
```

`desktop` is `new` or `classic`. Exactly these two fields count, in a regular file of the person, of at most 4 KB. For
anything else, and without the file, the new desktop opens. `~/.appliance` can be a link to another place, but has to
belong to the person, and nobody else may write in it: otherwise neither desktop opens, and the launcher says why. The
home folder is the one that the computer knows for the person, whatever `HOME` says. Only the launcher writes the file,
and only after a person pressed a button in a question that it showed itself: always in a new file that then takes the
name.

| When it asks                                                            | What is offered                           |
| ----------------------------------------------------------------------- | ----------------------------------------- |
| A desktop asks to switch: its button in Settings                        | Switch, Cancel. Nothing closes until then |
| A desktop has no window after a minute, or ends in its first 15 seconds | Try again, open the other one, or close   |
| Option is held while Appliance is opened                                | Either one, or cancel                     |

If the window turns up after all, the question goes away. A desktop that is closed, or made to end from outside, never
opens the other one.

On a macOS before 13.5, which the new desktop needs, the earlier one always opens.

**Never both.** `~/.appliance/desktop.lock` is locked (`flock`) from the launcher's start until the last program of the
open desktop has ended. The programs of a desktop, also the server for browsers, get the open file handed down, check that it is the lock, and only
keep it; what they start does not get it. Before the other desktop starts, the launcher takes the lock anew, which only
works once all of them have ended. The file is never deleted. An Appliance that was installed by itself knows the lock
only from version 1.76 on. So the launcher also looks for one among all processes of the person, by the name that it is
signed with. If one is open, the launcher says so and brings it to the front. If it can't be read what is open, nothing
is started. The list of apps that AppKit gives is not enough: it is empty for some milliseconds now and then, while
others start or end, and can't say that it failed.

**What the earlier desktop is told.** Nothing but the lock, as file 3, and the short list of variables below. It is
started so that macOS asks for permissions in its own name, as if a person had opened it. It checks that its parent is
the launcher around it. If not, it opens the app around it and ends. It also reads the choice itself: if it finds another
one, it ends with status 83, and the new desktop opens instead.

**For the new desktop.** `canSwitch()` in `src/windows.ts` says whether there is an earlier one to go to, and
`switchDesktop()` has the launcher ask. Settings has a card for it where there is one.

**A newer version.** While the new desktop is open, the app with both asks
`https://www.appliance.sh/desktop/version.json` once a day. It says only which version it is itself, and takes only a
version from the answer: `{"version":"1.77.0"}`, of at most 1 KB and with nothing else in it. When it looked and what it
found is in `~/.appliance/shell-version.json`, written before it asks, so a failure or a restart does not make it ask
again that day. `src/newer.ts` tells the window (`newerVersion()`, `onNewerVersion()`), and its button opens
`https://www.appliance.sh/download` (`openDownloadPage()`). The window shows it in one line above the page, which can be
closed, and in Settings. Nothing is downloaded or installed. Appliance Classic does the same, with the same file, so the
two together ask once a day. A checkout and Appliance Preview do not ask.

A person can also ask for it: “Check for Updates” in Settings, or in the Appliance menu, which leads there. That looks
at once and sends the same request (`lookNow()`). An answer is written down like that of the day's look, and counts as
it. A look without one leaves nothing behind. How it ended is only in the window that asked, until that closes: “up to
date”, and when it was checked, or that there was no answer. So a look without an answer is never said to be “up to
date”, and neither is one once a newer version is known.

The answer to the later look counts, higher or lower, so that a wrong number or a release that is taken back is gone
within a day. An answer counts only if its look began no earlier than the time in the file, which is read again right
before it is written. That goes for the file and for what the program knows while it runs (`later()`). A time that is
still to come is from a clock that was wrong. A file that can’t be read is not written over. There is no lock: each
program makes one look at a time, and two programs can each make one at the same moment.

An answer that can’t be written down is still known in the program that got it, until a later look is in the file or the
program ends. Appliance Classic does all this the same (`look_for_newer` in `newer.rs`), and has the button in its
Settings.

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

The app is only made if each program in it has exactly these rights, in both forms in which a signature keeps them
(`scripts/rights.mjs`). Node's own signature could not be kept: it has a right for debugging that Apple refuses.

## The oldest macOS

macOS starts a program only if it has everything that the program is linked to, whether or not that is used. So
`scripts/oldest.mjs` looks up since when there is each function, constant and class that a program in the app is linked
to. The app is only made if none came after the macOS that its program is built for, and if none of them is built for one
after 13.5, or after 11 for the launcher and Appliance Classic.

- The compiler says it for what Apple's headers have. For anything else, `scripts/undated.txt` says it. If a program
  needs a name that is in neither, the app is not made until someone looked that up and added it. A date that is too old
  lets a program through, so whoever reviews a change to that file looks it up as well, in the `.tbd` files of the SDK.
- What the libraries of C++ and Swift have is not looked at. What a program asks for by name while it runs can't be seen.

The versions from 1.76.0 to 1.78.0 were made without this check, and their new desktop does not start on macOS 15 and
older.

## Release it

`release-desktop.yml` makes the app with both desktops for each release, on Apple silicon:

```sh
node scripts/package.mjs --build app/appliance.json --inside <Appliance.app> --identity <Developer ID> --release <folder>
```

`--release` has Apple check the app and the disk image, puts Apple's answer on both, and unpacks the archive again to see
that it is still whole. It reads `APPLE_ID`, `APPLE_PASSWORD` and `APPLE_TEAM_ID`. These names stay the same in each
release:

| File                               | For                                                     |
| ---------------------------------- | ------------------------------------------------------- |
| `Appliance_aarch64.dmg`            | The download page                                       |
| `Appliance_aarch64.app.tar.gz`     | The updater of the desktop that people have from before |
| `Appliance_aarch64.app.tar.gz.sig` | The same: the signature that this updater asks for      |
| `checksums-aarch64.txt`            | Anyone who wants to compare                             |

**To try it before a release**, run the workflow by hand with `rehearsal`. It makes, signs and notarises only this app,
uploads it to the run for a day, and publishes nothing. The archive gets no signature for updates.

## Beside the released app

| Both use                                                                       | Each has its own                             |
| ------------------------------------------------------------------------------ | -------------------------------------------- |
| `~/.appliance`: machines, installed apps, projects, trusted publishers, logins | Name, identifier, icon and place in the Dock |
| Keys, in the Keychain                                                          | macOS preferences and the web view's data    |

The preview takes over no links, puts no command on the `PATH`, and does not look for updates.

**Both open at once.** They show the same machines and apps, and what one stops is stopped in the other. Saving a login
takes a lock that the released app respects from 1.69.0 on. An older one can overwrite what the preview saved.

**The engine.** The preview uses the engine inside it and never writes to `~/.appliance/bin`. So on a Mac that has
only the preview, an `appliance` command installed separately finds no engine. The released app puts its own engine
there. From the release after 1.70.0 an engine says which version it is from (`engineVersion` in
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
- The project "Appliance Desktop" is there, and what an agent changed in it can be read and not used.

People can comment on Appliance itself in every build, also without the Workspace. With it an agent can change a copy
of its source in the project "Appliance Desktop". They read the changes there. Only running them needs the switch.

With `"changeable": false`, as in the released app, there is no switch, and they are always off. That is in `build.json`
inside the app, which the signature covers, so no variable or setting changes it. An app without that file is damaged
and does not start. A checkout has no such file, and they are always on.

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

If it can't save that changes are off, for example because the settings file can't be read or another window is still
saving, Appliance says so and opens all the same. Until you quit it, it is the original, and no edited copy or code of
plugins runs in any window. The settings file stays as it was, so the next time you open Appliance without `--original`,
what that file says counts again. If changes are on in it, plugins with code run then. Turn changes off in Settings
before you quit. A file that can't be read counts as off.

## What an updater needs

The new desktop has none. Before there is:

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
