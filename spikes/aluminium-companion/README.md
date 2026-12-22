# Appliance companion v0 — native macOS menu-bar app on Aluminium

A windowless menu-bar companion for Appliance, written in Rust on
[lab255/aluminium](https://github.com/lab255/aluminium). It lists and starts or
stops Appliance VMs, streams their serial console, opens runtime apps in a
WebView and copies cluster URLs. It began as the spike recorded at the end of
this file (waves 2–4).

|                                         |                                   |
| --------------------------------------- | --------------------------------- |
| ![status menu](docs/v0-status-menu.png) | ![machines](docs/v0-machines.png) |

## Handoff (2026-12-22)

**State.** v0 is feature-complete for macOS and has been run against a real
cluster VM. It is a spike directory, not a shipped product: there is no
packaging, signing, installer or auto-start, and nothing in the repo builds or
tests it in CI. Windows and Linux compile paths exist in places but were never
run.

**Aluminium pin.** `Cargo.toml` pins lab255/aluminium main **e2b15389**
(PR #84, untagged) by `rev`. Bumping it means changing that `rev`, running
`cargo update -p aluminium`, then the checks under
[Build, run, self-test](#build-run-self-test) and the open-menu check in
[Open menus](#open-menus-2026-12-15-aluminium-e2b15389).

**Who owns what (Aluminium's decisions).**

- Appliance owns packaging, signing and distribution of the companion, not
  Aluminium.
- Form-row icons (an icon slot on `LabeledContent`/`NavigableRow`) and a
  terminal grid view are planned for Aluminium's wave 6. Until then Machines
  stay a `List` (see [`rows_keyed` vs `List`](#rows_keyed-vs-list)) and the
  Console is a plain `LogView`, not a terminal.
- V-5 (list-row subtitle truncation) is scheduled for Aluminium's phase 5b.

### Code map

- `src/main.rs` — the UI: status item and menu, Machines, Console, Runtime app
  and Stop-confirm windows, the 5 s poll and `COMPANION_SELFTEST`.
- `src/host.rs` — no UI types. VMs through the `appliance-vm` binary, clusters
  from `~/.appliance/profiles.json` (`apiUrl` only; secrets are never read),
  runtime apps, the console supervisor, the fakes, and all unit tests.
- `examples/status_menu_click.rs`, `examples/log_sender.rs` — Aluminium probes
  with no companion code, kept as repros.
- `webtest/` — a static page for the Runtime app window and its navigation lock.

### Build, run, self-test

Needs Rust stable and Xcode command-line tools on macOS. Nothing else is
installed; the build writes only `target/` (several GiB: delete it when done).

```sh
cargo test                         # host-layer unit tests
cargo run                          # the menu-bar app (no window until you use the menu)
```

`appliance-vm` is found at `$APPLIANCE_VM_BIN`, else
`~/.appliance/bin/appliance-vm`. Clusters and runtime apps are read from
`$HOME/.appliance`, so setting `HOME` points the whole app at another tree.

**Self-test.** `COMPANION_SELFTEST=1` drives everything without clicks and logs
`[companion]` lines. It opens Machines, then the first VM's Console, the first
openable Runtime app and a Stop confirm for the first running VM. It asks for
Machines again (which must raise it, not open another) and copies the active
cluster URL. `COMPANION_SELFTEST_CLOSE_CONSOLE=<ms>` also closes the console and
logs whether its child is gone.

**Fakes** (no Appliance needed; see the top of `src/host.rs`):

| Variable                                         | Effect                                                                                                                    |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `COMPANION_FAKE_VMS=1`                           | Two in-memory VMs whose Start/Stop flip state after 1.2 s.                                                                |
| `COMPANION_FAKE_PHASE=1`                         | Rewrites every running VM's phase on each poll.                                                                           |
| `COMPANION_FAKE_CONSOLE=1`, `burst:<n>`, `long`  | The console is a shell loop: a line every 200 ms, `n` lines at once, or very long lines.                                  |
| `COMPANION_FAKE_RUNTIME_URL=http://127.0.0.1:8765/` | One running "Webtest" app. Serve it with `python3 -m http.server 8765 --bind 127.0.0.1` from `webtest/`.               |
| `COMPANION_REGULAR=1`                            | Regular activation policy (a Dock icon) instead of Accessory, for probing.                                                |

```sh
COMPANION_SELFTEST=1 COMPANION_FAKE_VMS=1 COMPANION_FAKE_CONSOLE=1 \
COMPANION_FAKE_RUNTIME_URL=http://127.0.0.1:8765/ cargo run
```

**Stand-in `appliance-vm`.** To exercise the real code paths (process spawning,
`list` JSON, error text) without a VM, point `APPLIANCE_VM_BIN` at a script.
The real binary prints "already running" / "is not running" and exits 0 for a
redundant start or stop; a non-zero exit shows its stderr as the error.

```sh
mkdir -p /tmp/standin && cat > /tmp/standin/appliance-vm <<'SH'
#!/bin/sh
state=/tmp/standin/running
case "$1" in
  list) r=false; [ -f "$state" ] && r=true
        echo "[{\"name\":\"demo\",\"running\":$r,\"clusterReady\":$r,\"cluster\":true,\"phase\":$( $r && echo '"ready"' || echo null),\"hostPort\":8081,\"apiPort\":6443,\"dev\":true}]" ;;
  start) touch "$state" ;;
  stop) rm -f "$state" ;;
  console) while :; do date; sleep 1; done ;;
  *) echo "unknown: $1" >&2; exit 2 ;;
esac
SH
chmod +x /tmp/standin/appliance-vm
APPLIANCE_VM_BIN=/tmp/standin/appliance-vm cargo run
```

**Live VM in a scratch `HOME`.** This is how the live results below were
produced without touching the user's own VM or profiles. It needs about 30 GiB
free and creates nothing outside the scratch directory and the repo's build
outputs.

```sh
SH=/tmp/claude/live/home; mkdir -p $SH/.appliance/vm
# appliance-vm, built from this repo and ad-hoc signed for Virtualization.framework
(cd packages/vm && CARGO_TARGET_DIR=/tmp/claude/live/vt cargo build --locked)
VMB=/tmp/claude/live/vt/debug/appliance-vm
codesign --force --sign - --entitlements packages/vm/vz.entitlements $VMB
# reuse downloaded guest images as APFS clones (or let the VM download them)
cp -Rc ~/.appliance/vm/images $SH/.appliance/vm/images
# the CLI, for cluster VMs (Node 24 expected; add --config.engine-strict=false on newer Node)
pnpm install --frozen-lockfile --filter "@appliance.sh/cli..."
pnpm --filter "@appliance.sh/sdk" --filter "@appliance.sh/infra" --filter "@appliance.sh/bootstrap" run build
(cd packages/cli && npx --no-install tsc && bun build src/appliance.ts --compile --outfile=/tmp/claude/live/appliance)
HOME=$SH APPLIANCE_VM=$VMB /tmp/claude/live/appliance vm up --name companion-live-test --cluster
# the companion, seeing only the scratch tree
env -i PATH=/usr/bin:/bin HOME=$SH APPLIANCE_VM_BIN=$VMB ./target/debug/appliance-companion
```

Afterwards: `HOME=$SH $VMB stop companion-live-test`, delete `/tmp/claude/live`,
`target/`, and the `node_modules`/`dist` directories and `.husky/_` that the
install created. **Don't** run `appliance runtime install` this way: it writes
to the login keychain (`sh.appliance.desktop`) even under a scratch `HOME`.

### What works

Checked on macOS 27 (Apple M6) on an unlocked screen, with real clicks and AX:

- **Status item.** Title is the number of running VMs. Menu: Start/Stop per VM
  (Stop opens a small [confirm window](docs/v0-stop-confirm.png)), Show
  Machines, Console ▸ per VM, Open Runtime App ▸ per running app with a web UI,
  Copy Active Cluster URL, Open API URL in Browser, Quit. An open menu acts on
  what it showed (A-1, fixed at e2b15389).
- **Machines window.** VMs in a `List` with Start/Stop/Console buttons and a
  status line from `appliance-vm list` ("Starting — cluster api", "Running ·
  cluster ready", "Failed to start"). Runtime apps and Clusters are `Form`
  sections. Stop asks with a [sheet](docs/v0-stop-sheet.png). A failed start —
  also one the companion didn't start — shows its full reason in a banner.
- **Console window** ([screenshot](docs/v0-console.png)). `appliance-vm console
  -f` through a `LogSender`, 5,000 lines, no wrapping. Closing it kills the
  child; a small `/bin/sh` supervisor also kills it if the companion crashes or
  is SIGKILLed.
- **Runtime app window** ([screenshot](docs/v0-runtime-app-webview.png)). A
  `WebView` locked to the app's loopback port; new windows are denied.
- **Windows** come to the front from the menu, are raised instead of
  duplicated, and remember their frames (except the Stop confirm).

Live VM results (2026-12-15, [details](#live-vm-test-2026-12-15-macos-2721-apple-m6)):
Start/Stop/Cancel matched `list` within 5 s; the console matched `console.log`;
SIGKILL left no console process and the VM running; failing starts showed
their reason; the cluster URL copied, opened and was reachable. A cluster VM
started with the companion's Start **fails because of V-1**; started with
`appliance vm up` it was ready in about a minute.

### Open issues

**Until V-1 is fixed, start cluster VMs with `appliance vm up`.** The
companion's Start runs `appliance-vm start`, whose cluster bring-up never
completes. A proposed appliance-vm fix (branch `fix/vm-start-release-key`) is
with the owner for review.

| #   | Finding                                                                                                                                                                                                 | Where                                    | Severity |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | -------- |
| V-1 | `appliance-vm start` on a cluster VM doesn't pass the pinned release key (`up --release-key-id` does, from the CLI), so the guest refuses its signed api-server. The boot waits 10 minutes, then fails. | appliance-vm                             | High     |
| V-2 | The guest kernel often crashes about 5.4 s into boot, differently each time. Seen only on VMs with a cluster: at least 5 of about 22 such boots, with the Mac's load at 50–100. Cause unknown. Logs in thread storage `live-test/guest-crashes`. | guest kernel or Virtualization.framework | High     |
| V-3 | `console -f` keeps its offset when the next boot truncates `console.log`, so it skips that much of the new boot. Workaround: reopen the Console after a restart.                                       | appliance-vm                             | Medium   |
| V-4 | `console -f` exits with an error when a poll ends inside a UTF-8 character.                                                                                                                             | appliance-vm                             | Medium   |
| V-5 | A long `ListRow` subtitle isn't truncated and pushes the row's buttons out of the window. Worked around: rows say only "Failed to start", a banner has the reason. Scheduled for Aluminium phase 5b.    | Aluminium                                | Medium   |
| V-6 | Every stop takes about 11 s and ends in a hard power-off: the guest ignores the stop request.                                                                                                           | appliance-vm, guest                      | Low      |
| V-7 | `console -f` holds back a last line with no newline when its output is a pipe.                                                                                                                          | appliance-vm                             | Low      |
| V-8 | Just after `start`, `list` can show `clusterReady: true` with `phase: media`, left over from the last boot.                                                                                             | appliance-vm                             | Low      |
| V-9 | Withdrawn: the list-row subtitle is exposed to accessibility as AXHelp; the original check read only AXRole, AXTitle, AXDescription and AXValue.                                                       | —                                        | —        |

Older findings (W5-x, L-x, A-1) are fixed in Aluminium; W5-3 (WebView/LogView
default width, worked around with `.width_percent(100.0)`), W5-6 (`Text`
padding) and W5-7 (naming) are still open — see the records below.

### Not tested

- A real runtime app (installing one writes to the login keychain); only
  `webtest/` in the Runtime app window.
- `Open API URL in Browser` (`open_url` would open the user's browser) and
  `on_reopen` (an unbundled accessory app has no Dock icon to click).
- Several VMs at once in real use, non-cluster VMs on a real `appliance-vm`, and
  long-running sessions (sleep/wake, a VM running for days).
- Windows and Linux, a packaged/signed `.app`, login-item start, and macOS
  versions other than 27.
- VoiceOver use beyond reading attributes through AX.
- Killing the console supervisor shell itself with SIGKILL (the child would
  outlive it).

---

# Records

Dated results, newest first. Earlier sections describe behaviour since fixed.

## Open menus (2026-12-15, Aluminium e2b15389)

A-1 (below) is fixed: an open menu keeps what it opened with, and changes show
the next time it opens. The companion compiled unchanged. Checked on macOS with
real mouse clicks, not counting tries where another app's window closed the menu:

| Check | Result |
|---|---|
| `status_menu_click`, a change every 100 ms | ✅ 30 of 30 ran the title clicked. |
| Items added, removed or disabled before the click or just after it | ✅ 56 of 56 ran the item shown. |
| Next open after changes | ✅ Shows the latest state. |
| Companion: a VM starts or stops while its menu is open | ✅ 8 of 8 did what the menu said. |
| Status item removed while its menu is open | Only through Aluminium's own tests: the public API has no way to remove one. Quitting closes the menu. |

A stale Start runs `appliance-vm start`, which leaves a running VM alone. A stale
Stop opens Machines instead of asking about a VM that has already stopped.

## Live VM test (2026-12-15, macOS 27.2.1, Apple M6)

Run against a throwaway VM in a scratch `HOME`, with `appliance-vm` and the CLI
built from this repo. The UI was compared with `appliance-vm list` at each step.

| Check                                                     | Result                                                                            |
| --------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Start, Stop, Cancel (sheet and menu confirm), Start again | ✅ Matches `list`, up to 5 s behind it.                                           |
| Start of a cluster VM                                     | ❌ V-1. Through `appliance vm up`, ✅ ready and reachable in about a minute.      |
| Console during boot, long lines, close and reopen         | ✅ Same lines as `console.log`; 40 of 40 live long lines while scrolled sideways. |
| Console left open across Stop and Start                   | ❌ V-3. Reopen the window.                                                        |
| SIGKILL with a live console open                          | ✅ No console process left; the VM and its API keep running.                      |
| Failing starts                                            | ✅ After fixes: the reason shows, also when the VM fails after `start` returned.  |
| Copy and open the cluster URL, reachability               | ✅                                                                                |
| Real Runtime app                                          | Not tested: `appliance runtime install` writes to the login keychain.             |

Fixed in the companion, all hidden by the fakes: a ready VM read "Starting —
ready"; a VM without a cluster would have read "cluster ready"; failures after
`start` returned were silent; an old error outlived a good start; errors from the
status menu were invisible with Machines closed; serial `\r`s showed as blank
lines; a cluster was "reachable" while only its port forward was up.

## Workarounds removed (2026-12-15, Aluminium 87314f8b)

The LogSender-era code compiled unchanged. `src/macos.rs` (forgetting saved
frames, activating, raising by title) and its `objc2` dependencies are gone.
`Changed<T>`, which skips setting equal values, stays: without it every 5 s
poll would rebuild the status item, lists and rows for nothing.

| Was                                 | Now                   | Checked on macOS                                                                                                                                               |
| ----------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W5-1 frames keyed by open order     | ✅ Fixed              | Old `aluminium-window-<n>` keys planted, windows opened in a different order in each of two launches: every window at its `.size()`, or at its own saved size. |
| W5-2 no focus or activation         | ✅ Fixed              | Windows opened from the status menu come up in front of Terminal; asking again raises the same window.                                                         |
| W5-4 clicks lost to a menu rebuild  | ✅ Fixed, but see A-1 | 30 of 30 presses handled with a change every 5 s (2 of 12 lost before).                                                                                        |
| W5-5 an alert kills the status menu | ✅ Fixed              | Items ran under a sheet and under an alert with no window. Escape closes an alert with or without a Cancel button.                                             |
| L-1 following resets the column     | ✅ Fixed              | Horizontal position stayed at 1 and at 0.5 as lines arrived.                                                                                                   |
| L-2 late-mounted log not followed   | ✅ Fixed              | `log_sender -- held 100` opens at the end, and stays there with `MORE=1`.                                                                                      |

**The console child.** macOS can't tie a child's life to its parent's, and
`appliance-vm console -f` writes only when there is new text, so on a quiet VM
it never noticed that its reader had died. The companion now starts it through
a short shell script that blocks reading a pipe only the companion holds. The
kernel closes that pipe however the companion ends, and the script then kills
the child. Checked with the real `appliance-vm` (on a scratch `HOME` with a
`console.log`) and with a silent fake: neither the child nor the shell is left
after SIGKILL; with the real one also after SIGTERM, Ctrl-C, closing the window and
Quit. Not covered: killing the shell itself with SIGKILL, and Windows, which
would need a job object.

| #   | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Severity for us               | Repro                                                                                                                                |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| A-1 | Fixed at e2b15389. An open status menu is updated in place, and that goes on between the click and its action, which AppKit sends about 0.5 s later, after the menu closes. The handler that runs is the newest one for that position, not the one for the title clicked, although the contract says a click runs the item the user saw. For us, a poll that lands in that half second can turn a click on "Stop x" into "Start x". Adding or removing items should be safe, as that menu waits for the close (from the code, not tested). Wanted: resolve the item at the click, or hold in-place updates once an item is chosen. | Medium (rare with a 5 s poll) | `cargo run --example status_menu_click`: in 15 of 15 real mouse clicks the handler was 5–6 updates (of 100 ms) newer than the title. |

## v0 verification (2026-12-14, macOS, unlocked screen)

Results from v0; the workarounds and `COMPANION_NO_ACTIVATE` they mention are gone.

The screen was checked first: `CGSSessionScreenIsLocked` was absent from
`CGSessionCopyCurrentDictionary()`. Windows were captured with
`screencapture -x -o -l<CGWindowNumber>`. The status menu was read and driven
through `AXExtrasMenuBar`, and window buttons through AX.

This Mac has `~/.appliance/vm/appliance`, but no `appliance-vm` binary and no
`~/.appliance/runtime`. **Start/Stop were exercised only against the fakes**,
and the Runtime app window only against `webtest/`.

| Check                   | Result                                                                                                                                                                                                                                                                                                          |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windowless start        | ✅ No windows; the status item shows `1` and its tooltip says "Appliance — 1 of 2 machines running".                                                                                                                                                                                                            |
| Status menu via AX      | ✅ Every item is present and fires. Show Machines a second time raises the open window instead of opening another.                                                                                                                                                                                              |
| Stop from the menu      | ✅ Confirm window → Stop → VM stopped. The count drops to empty and the item reads "Start appliance".                                                                                                                                                                                                           |
| Stop from Machines      | ✅ The sheet alert answers Cancel with `Some(1)`.                                                                                                                                                                                                                                                               |
| Start                   | ✅ The fake VM starts and the count goes back to `1`.                                                                                                                                                                                                                                                           |
| Console                 | ✅ Streams. After the window is closed through its AX close button, the child pid no longer exists (`kill -0` fails).                                                                                                                                                                                           |
| Copy Active Cluster URL | ✅ `pbpaste` shows the URL about 1 s after the press (it lands after menu tracking ends).                                                                                                                                                                                                                       |
| Quit                    | ✅ The process exits.                                                                                                                                                                                                                                                                                           |
| WebView nav lock        | ✅ `window.open` external → DENY, external `location.href` → DENY, same-origin `/page2.html` → ALLOW.                                                                                                                                                                                                           |
| **WebView paints**      | ✅ **Yes, on an unlocked screen, with or without activation.** With `COMPANION_NO_ACTIVATE=1` the frontmost app stayed Activity Monitor and the page still painted (including after same-origin navigation). Aluminium's own `screenshots` scene painted too. The wave-4 blank captures were the locked screen. |
| Window sizes            | ✅ Every window opened at its `.size()`, once autosaved frames are forgotten at launch (W5-1).                                                                                                                                                                                                                  |
| AppKit warnings         | ✅ None on stderr in any run (W3-2's `unhandled Prop AccessibilitySelected` is gone).                                                                                                                                                                                                                           |

Not exercised: real Start/Stop and a real `appliance-vm console -f` (no
binary here), a real Runtime app (none installed), `open_url` (it would open
the user's browser), `on_reopen` (an accessory, unbundled binary has no Dock
icon to click), and Windows and Linux.

### `rows_keyed` vs `List`

`Section::rows_keyed` fits Runtime apps and Clusters well. It gives the
grouped System Settings look, inset separators and a `NavigableRow` chevron.
Machines stay a `List`. The form rows (`LabeledContent`, `NavigableRow`) have
no icon or subtitle slot, and a machine row needs both plus two trailing
buttons. `rows_keyed` rows are built from a `&T` snapshot, so the keys include
every displayed field (state, URL, reachability) to rebuild changed rows.

### New findings (wave 4, macOS)

W5-1, W5-2, W5-4 and W5-5 are fixed at 87314f8b (above).

| #    | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Severity for us          | Minimal repro                                                                                                                                                                                                                          |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- | ------------------------------------------------------------------------------ |
| W5-1 | Autosaved window frames are keyed by **open order** (`NSWindow Frame aluminium-window-<n>`) and restored over `Window::size`. In a menu-bar app, where the order varies, a window opens in another window's frame. Workaround: `macos::forget_window_frames()` at launch, which also loses position memory. Wanted: autosave keyed by a stable window id (`Window::autosave_name`), or no restore over an explicit `size`.                                                      | High                     | Open A `.size(1100,720)` then B `.size(380,150)`, quit. Relaunch and open B, then A. B comes up at 1100×720 (seen: Webtest at 640×592 = Machines' frame clamped to its min, and the 380×150 confirm at 760×492 = the Console's frame). |
| W5-2 | An `Accessory` app is never activated (`activate_for_first_window` returns early unless the policy is Regular), and `WindowHandle` has no `focus`/`show`. A window opened from the status menu comes up behind the frontmost app, and asking again can't raise it. Workaround: `activateIgnoringOtherApps` plus `makeKeyAndOrderFront` found by title (`src/macos.rs`). Wanted: `WindowHandle::focus()` (activates the app), and activation for windows an accessory app opens. | High                     | `App::new().activation_policy(Accessory).status_item(…menu item → open_window(w))`: the window opens inactive with grey traffic lights, and another app stays frontmost.                                                               |
| W5-3 | `WebView` and `LogView` keep their 320 pt default width (`ControlMetrics::fixed(320, …)`) even as a window's root with `.grow()`, or with `.align_self(Align::Stretch)` in a `VStack`. Aluminium's own `screenshots` `web-view.png` shows the same 320 pt page in a 520 pt window. Workaround: `.width_percent(100.0)`.                                                                                                                                                         | Medium                   | `Window::new("w",                                                                                                                                                                                                                      |     | WebView::new(url).grow().into()).size(720.0, 560.0)`: the page is 320 pt wide. |
| W5-4 | The status item's menu is rebuilt by its effect even while it is open. A press that lands across a rebuild is dropped: 2 of 12 AX presses were lost with one data change per 5 s, against 0 of 10 with no changes. Our 5 s poll also re-set equal values, so every poll rebuilt the menu. Workaround: setters that skip equal values (`Changed<T>`). Wanted: defer the menu swap while it is tracking, or diff items in place.                                                  | Medium                   | A status item reading a signal that an `interval(1000)` bumps: open the menu and choose an item. Selections that land around a rebuild do nothing.                                                                                     |
| W5-5 | `AlertOptions` defaults to `DialogPresentation::Modal` (`runModal`). In a menu-bar app that silently kills the status menu (Copy and Quit did nothing) until the alert is answered. Use `.presentation(DialogPresentation::Sheet)`. Suggest: default to `Sheet` when the window can host one, or document it on `show_alert`.                                                                                                                                                   | Low (our bug, easy trap) | `show_alert(AlertOptions::new("x").button(…), …)` from a window button, then use the status menu: nothing fires.                                                                                                                       |
| W5-6 | `.padding(..)` on a `Text` leaf isn't applied. The text sits flush at x=0. Workaround: pad an `HStack` around it.                                                                                                                                                                                                                                                                                                                                                               | Low                      | `VStack::new().child(Text::new("x").padding(Insets::all(6.0)))`                                                                                                                                                                        |
| W5-7 | `HStack`/`VStack` spell gap `spacing`, while `List` spells it `gap` (`.gap()` on a stack doesn't compile).                                                                                                                                                                                                                                                                                                                                                                      | Nit                      | —                                                                                                                                                                                                                                      |

W4-1 (`LogHandle` isn't `Send`) and W4-3 (LogView soft-wraps) are fixed by
`LogSender` and `wrap(false)` (next section). W4-2 is answered (the locked screen; the WebView
paints, see above). W4-4 is W5-1.

## LogSender port (2026-12-15, Aluminium f35ae70a)

v0 compiled unchanged against f35ae70a. The Console's signal-and-effect relay
is gone: the worker appends straight to a `LogSender`. Log contents were read
in full through AX and checked for order, gaps and U+FFFD.

| Check                               | Result                                                                                              |
| ----------------------------------- | --------------------------------------------------------------------------------------------------- |
| Fake console stream; close, reopen  | ✅ From line 0, no gaps; the child dies on close; the reopened Console starts a new one at line 0.  |
| Burst                               | ✅ 4,000 of 4,000 lines; of 200,000, exactly the last 5,000. A silent child is killed on close too. |
| Sent before the mount               | ✅ All of it, in order. Of 2 MiB, the newest lines up to 1 MiB, with no gaps.                       |
| Unmount, remount the same handle    | ✅ Text sent while unmounted is dropped, then delivery resumes.                                     |
| Flood: 400,000 lines from 4 threads | ✅ Longest gap between UI ticks 37–70 ms in release (25–31 ms idle), 208–253 ms in debug.           |
| Long lines                          | ⚠️ One row each, and they scroll sideways, but see L-1.                                             |

`examples/log_sender.rs` is a probe with no companion code in it. L-1 and L-2
are fixed at 87314f8b (above).

| #   | Finding                                                                                                                                                                                                                                                                         | Severity for us        | Repro                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------- |
| L-1 | With `wrap(false)` and follow-tail, every append scrolls back to column 0 (`follow_log` calls `scrollRangeToVisible` on the end of the text). The right side of a live log can't be read unless you first scroll up, which stops following. Wanted: keep the horizontal offset. | Medium                 | `COMPANION_FAKE_CONSOLE=long`, open the Console, scroll right.                                             |
| L-2 | Text held before the mount isn't followed when the view mounts later in an open window (through `show`): the log opens at the top and stays there as more arrives. It is followed when the view mounts with its window, as our Console does.                                    | Medium (not hit in v0) | `cargo run --example log_sender -- held 100`, against the same with `MOUNT_NOW=1`. `MORE=1` keeps sending. |
| L-3 | The `LogView` docs example stops its worker on `!is_alive()`, checked once per line. A silent child then outlives its window, and the `is_alive` docs advise against stopping on false. Wanted: an example that kills the child from `on_cleanup`.                              | Low (docs)             | Run the docs example with `sleep 1000` as the child and close the window.                                  |

---

# History: the spike (waves 2–4)

Throwaway spike (2026-12-12, re-run 2026-12-13): a native Appliance window on
[lab255/aluminium](https://github.com/lab255/aluminium), at the time at tag `wave3-done`
(first run: `wave2-done`), to surface API friction before the Bun bindings
(Aluminium wave 4) make TypeScript on Bun the real native-client language.
The code described in these sections has been replaced by v0 above; the
probe switches they mention (`COMPANION_WEB_ONLY` …) are gone.

![companion at wave 3](docs/companion-macos-wave3.png)

Wave-2 version: [docs/companion-macos.png](docs/companion-macos.png).

## Wave-4 run (2026-12-14, `wave4-done` = lab255 main d834827, macOS only)

Owner-approved test of the macOS Appliance kinds (#48). It started as an early
run, but the pinned commit turned out to be exactly what `wave4-done` points to. With no way to click inside the app (no computer-use), a
`COMPANION_SELFTEST=1` mode drives each feature on its own. Serve the test
page with `python3 -m http.server 8765 --bind 127.0.0.1` from `webtest/`. The
status-item menu was read and triggered through the macOS accessibility API.

| Feature                                                               | Result                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `App::on_start` + `SignalSetter`s before any window                   | ✅ The refresh loop, status item and windows all start from `on_start`; the shared-slot workaround is gone.                                                                                                                                                                                                                                                                                                                      |
| Status item (menu-bar extra)                                          | ✅ Present (`Icon::Power`, tooltip "Appliance"). Its menu is rebuilt from the VM signal: "Start appliance", "Start appliance-runtime", Show Machines, Copy Active Cluster URL, Quit.                                                                                                                                                                                                                                             |
| Clipboard                                                             | ✅ `set_clipboard_text` works at start and from the tray menu item (checked with `pbpaste`).                                                                                                                                                                                                                                                                                                                                     |
| LogView ([screenshot](docs/console-logview-wave4-early.png))          | ✅ `appliance-vm console appliance` (4.2 MiB, ~92k lines) was read in 9 ms and appended in 68 chunks. `max_lines(5000)` caps it and `follow_tail` stays on the newest line. Long lines soft-wrap.                                                                                                                                                                                                                                |
| WebView behaviour                                                     | ✅ Load, title change, and the navigation lock (same origin only, new windows denied): `window.open` external → DENY (`window.open` returns null); external `location.href` → DENY; same-origin `/page2.html` → ALLOW. Messages flow both ways. A 2,000-message burst from host to page took 1 ms to post and 38–44 ms to arrive, all acknowledged.                                                                              |
| WebView painting ([screenshot](docs/runtime-webview-wave4-early.png)) | ⚠️ Unverified. Page content never appeared in a window capture across six setups, including Aluminium's own screenshot-test app shape with this URL and a `file://` URL. The screen was locked the whole time (`CGSSessionScreenIsLocked=1`), which also refused activation. But Aluminium's own `screenshots` scenario painted on the same machine under the same lock, so this needs a check by them or on an unlocked screen. |
| `Icon::Play` / `Icon::Stop` in List rows                              | ✅ Row-sized now. Nit: the outlined `Stop` square reads like a checkbox.                                                                                                                                                                                                                                                                                                                                                         |

New findings:

| #    | Finding                                                                                                                                                                                                                                                                                                                                                                    | Severity for us     |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| W4-1 | `LogHandle` is `Rc` (`!Send`) and has no `Send` appender. A worker streaming console output has to queue chunks into a `SignalSetter<Vec<String>>` and drain them with an `effect` that appends and clears. We want `LogHandle::sender()` (`Send + Clone`, appending in the drain), the same shape as `SignalSetter`. It's the pattern for logs, build output and the PTY. | High                |
| W4-2 | WebView content didn't paint in our window captures (above). Likely the locked screen, but unexplained, since their harness painted.                                                                                                                                                                                                                                       | Medium (unverified) |
| W4-3 | LogView soft-wraps long lines. Logs usually want no-wrap with horizontal scrolling, as an option.                                                                                                                                                                                                                                                                          | Low                 |
| W4-4 | In later runs, a window built with `.size(720, 560)` came up 560 pt wide. A restored frame or autosave may be silently overriding `size()`. Not isolated.                                                                                                                                                                                                                  | Low (unconfirmed)   |

Probe switches kept in `src/main.rs`: `COMPANION_WEB_ONLY`, `COMPANION_WEB_BARE`,
`COMPANION_WEB_PLAIN_APP`, `COMPANION_WEB_MIN_HEIGHT`, `COMPANION_ACTIVATE`.

Not exercised: Start/Stop on a live VM, `on_reopen` (needs a Dock click),
`request_quit` veto, popover, `open_url` (it would open the browser), and
Windows and Linux (#52 and #58 are still in review).

## Wave-3 re-run (2026-12-13, `wave3-done` 3fb05a7)

The port replaced the mpsc channel and the 150 ms poll with `SignalSetter`s
(workers write, the native waker drains): no `unsafe`, no polling. Machines use
the design-system `List`, clusters use `list_keyed_with` rows, and errors use
`Banner` inside a `Page`. It compiled first time against the public git dependency.

Wave-2 findings now fixed: 1 (the native menu bar works:
[screenshot](docs/menubar-macos-wave3.png)), 2 and 3 (`SignalSetter`), 4
(`list_keyed_with`; `List` rows also re-render under a stable key:
[screenshot](docs/list-rows-update-wave3.png)), 5, 8 (the window opens active)
and 10.

New at wave 3:

| #    | Finding                                                                                                                                                                                                  | Severity for us |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| W3-1 | `ListRow::icon("play.circle")` draws a blurry raster about 80 pt across, which makes every row about 100 pt tall. The icon isn't clamped to the row's icon size, whether the name resolved or fell back. | High (visual)   |
| W3-2 | AppKit prints `unhandled Prop AccessibilitySelected ignored`, so VoiceOver isn't told about the `List` selection.                                                                                        | Medium (a11y)   |
| W3-3 | `Form`/`Section` rows are fixed when the form is built. There's no keyed, data-driven section, so a varying set of machines can't use the grouped System Settings look. The spike uses `List` instead.   | Medium          |
| W3-4 | A growing `List` fills the `Page`, so two machines take about 350 pt and push Clusters to the bottom. We want a fit-content or max-rows option.                                                          | Medium          |
| W3-5 | An unbundled binary's app menu shows the process name, not the first `Menu`'s title (macOS takes it from the bundle). Expected until `alu package`.                                                      | Low             |
| W3-6 | `list_keyed_with` rows have no spacing; you need your own stack around them.                                                                                                                             | Low             |

## Wave-2 findings (sent to the Aluminium manager thread)

| #   | Finding                                                                                                                                                                                                                                                                                                                        | Severity for us                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| 1   | AppKit ignores `SetMenuBar` at wave2-done (`unhandled Mutation SetMenuBar ignored` on stderr). `App::menu_bar` is accepted silently, so the Cmd-R Refresh item never appears.                                                                                                                                                  | High: menus are most of the native feel                 |
| 2   | No macOS waker, so `UiHandle` posts never drain. Timer `Tick` events don't drain the queue either; only `Event::Wake` does. With `COMPANION_USE_UI_HANDLE=1` the window stays empty forever. Workaround: an mpsc channel polled from `interval(150ms)`. A cheap stopgap would be to drain the queue after every backend event. | High until wave 3b                                      |
| 3   | `run_on_ui` needs a `Send` closure, but signals are `!Send`, so a worker can't capture the signal it wants to update. The spike needs `unsafe impl Send` wrappers. Wanted: a Send-safe signal token (for example `signal.sender()`, checked on the UI thread).                                                                 | High: it's the core pattern for every async data source |
| 4   | `list_keyed` passes `render` a `&T` snapshot. Rows whose key is stable don't re-render, so every mutable field must be looked up again by key through closures (`live()` cloned four times per row). Wanted: a per-row `Memo<T>` accessor, like Solid's `<For>`.                                                               | Medium: boilerplate on every list                       |
| 5   | `UiHandle` and `ui_handle` aren't in the prelude.                                                                                                                                                                                                                                                                              | Low                                                     |
| 6   | The column `list_keyed` creates has no gap or styling, so rows sit cramped. WS-10A `List` should cover this.                                                                                                                                                                                                                   | Low                                                     |
| 7   | No column alignment for label/value tables (the cluster URLs are ragged). WS-9B `Grid` should cover this.                                                                                                                                                                                                                      | Low                                                     |
| 8   | Launched from a terminal, the window opens inactive (grey traffic lights, app not frontmost); there's no activation on launch.                                                                                                                                                                                                 | Low                                                     |
| 9   | `ALUMINIUM_HEADLESS=1` builds the tree and exits before any worker result arrives, so it can't smoke-test async flows from the binary. The testkit wasn't tried.                                                                                                                                                               | Low                                                     |
| 10  | A git dependency on the private repo can't be overridden with `[patch]` without a fetch. We need published crates or a public repo.                                                                                                                                                                                            | Low                                                     |

What worked well: the first compile failed only on naming. Text roles and
colour tokens render correctly in native dark mode. `list_keyed`, `show`,
`interval` and `show_alert` are pleasant to use, and the host half
(`src/host.rs`) is UI-free std Rust that ports directly to Bun as `Bun.spawn`.

Not exercised: Start/Stop on a real VM (deliberately; it would boot VMs on the
dev machine), the alert presentation, Windows and Linux.
