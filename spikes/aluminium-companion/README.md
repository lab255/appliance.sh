# Appliance companion — Aluminium spike (waves 2, 3 and 4)

Throwaway spike (2026-12-12, re-run 2026-12-13): a native Appliance window on
[lab255/aluminium](https://github.com/lab255/aluminium), now at tag `wave3-done`
(first run: `wave2-done`),
to surface API friction before the Bun bindings (Aluminium wave 4) make
TypeScript on Bun the real native-client language.

What it does: lists this machine's microVMs (`appliance-vm list`) and the
cluster profiles in `~/.appliance/profiles.json` (`apiUrl` only — secrets are
never read out), probes each cluster URL, refreshes every 5 s on worker
threads, and offers Start/Stop per VM (Stop asks via a native alert).

![companion at wave 3](docs/companion-macos-wave3.png)

Wave-2 version: [docs/companion-macos.png](docs/companion-macos.png).

## Build & run

The dependency is the private `lab255/aluminium` repo at `wave2-done`. With a
local clone at `$ALU`:

```sh
GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=url.$ALU.insteadOf \
GIT_CONFIG_VALUE_0=https://github.com/lab255/aluminium \
CARGO_NET_GIT_FETCH_WITH_CLI=true cargo run
```

`COMPANION_FAKE_PHASE=1` rewrites every VM's phase and running state on each
refresh (keys unchanged), to check that `List` rows re-render.

## Wave-4 run (2026-12-14, `wave4-done` = lab255 main d834827, macOS only)

Owner-approved test of the macOS Appliance kinds (#48). It started as an early
run, but the pinned commit turned out to be exactly what `wave4-done` points to. With no way to click inside the app (no computer-use), a
`COMPANION_SELFTEST=1` mode drives each feature on its own. Serve the test
page with `python3 -m http.server 8765 --bind 127.0.0.1` from `webtest/`. The
status-item menu was read and triggered through the macOS accessibility API.

| Feature | Result |
|---|---|
| `App::on_start` + `SignalSetter`s before any window | ✅ The refresh loop, status item and windows all start from `on_start`; the shared-slot workaround is gone. |
| Status item (menu-bar extra) | ✅ Present (`Icon::Power`, tooltip "Appliance"). Its menu is rebuilt from the VM signal: "Start appliance", "Start appliance-runtime", Show Machines, Copy Active Cluster URL, Quit. |
| Clipboard | ✅ `set_clipboard_text` works at start and from the tray menu item (checked with `pbpaste`). |
| LogView ([screenshot](docs/console-logview-wave4-early.png)) | ✅ `appliance-vm console appliance` (4.2 MiB, ~92k lines) was read in 9 ms and appended in 68 chunks. `max_lines(5000)` caps it and `follow_tail` stays on the newest line. Long lines soft-wrap. |
| WebView behaviour | ✅ Load, title change, and the navigation lock (same origin only, new windows denied): `window.open` external → DENY (`window.open` returns null); external `location.href` → DENY; same-origin `/page2.html` → ALLOW. Messages flow both ways. A 2,000-message burst from host to page took 1 ms to post and 38–44 ms to arrive, all acknowledged. |
| WebView painting ([screenshot](docs/runtime-webview-wave4-early.png)) | ⚠️ Unverified. Page content never appeared in a window capture across six setups, including Aluminium's own screenshot-test app shape with this URL and a `file://` URL. The screen was locked the whole time (`CGSSessionScreenIsLocked=1`), which also refused activation. But Aluminium's own `screenshots` scenario painted on the same machine under the same lock, so this needs a check by them or on an unlocked screen. |
| `Icon::Play` / `Icon::Stop` in List rows | ✅ Row-sized now. Nit: the outlined `Stop` square reads like a checkbox. |

New findings:

| # | Finding | Severity for us |
|---|---|---|
| W4-1 | `LogHandle` is `Rc` (`!Send`) and has no `Send` appender. A worker streaming console output has to queue chunks into a `SignalSetter<Vec<String>>` and drain them with an `effect` that appends and clears. We want `LogHandle::sender()` (`Send + Clone`, appending in the drain), the same shape as `SignalSetter`. It's the pattern for logs, build output and the PTY. | High |
| W4-2 | WebView content didn't paint in our window captures (above). Likely the locked screen, but unexplained, since their harness painted. | Medium (unverified) |
| W4-3 | LogView soft-wraps long lines. Logs usually want no-wrap with horizontal scrolling, as an option. | Low |
| W4-4 | In later runs, a window built with `.size(720, 560)` came up 560 pt wide. A restored frame or autosave may be silently overriding `size()`. Not isolated. | Low (unconfirmed) |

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

| # | Finding | Severity for us |
|---|---|---|
| W3-1 | `ListRow::icon("play.circle")` draws a blurry raster about 80 pt across, which makes every row about 100 pt tall. The icon isn't clamped to the row's icon size, whether the name resolved or fell back. | High (visual) |
| W3-2 | AppKit prints `unhandled Prop AccessibilitySelected ignored`, so VoiceOver isn't told about the `List` selection. | Medium (a11y) |
| W3-3 | `Form`/`Section` rows are fixed when the form is built. There's no keyed, data-driven section, so a varying set of machines can't use the grouped System Settings look. The spike uses `List` instead. | Medium |
| W3-4 | A growing `List` fills the `Page`, so two machines take about 350 pt and push Clusters to the bottom. We want a fit-content or max-rows option. | Medium |
| W3-5 | An unbundled binary's app menu shows the process name, not the first `Menu`'s title (macOS takes it from the bundle). Expected until `alu package`. | Low |
| W3-6 | `list_keyed_with` rows have no spacing; you need your own stack around them. | Low |

## Wave-2 findings (sent to the Aluminium manager thread)

| # | Finding | Severity for us |
|---|---|---|
| 1 | AppKit ignores `SetMenuBar` at wave2-done (`unhandled Mutation SetMenuBar ignored` on stderr). `App::menu_bar` is accepted silently, so the Cmd-R Refresh item never appears. | High: menus are most of the native feel |
| 2 | No macOS waker, so `UiHandle` posts never drain. Timer `Tick` events don't drain the queue either; only `Event::Wake` does. With `COMPANION_USE_UI_HANDLE=1` the window stays empty forever. Workaround: an mpsc channel polled from `interval(150ms)`. A cheap stopgap would be to drain the queue after every backend event. | High until wave 3b |
| 3 | `run_on_ui` needs a `Send` closure, but signals are `!Send`, so a worker can't capture the signal it wants to update. The spike needs `unsafe impl Send` wrappers. Wanted: a Send-safe signal token (for example `signal.sender()`, checked on the UI thread). | High: it's the core pattern for every async data source |
| 4 | `list_keyed` passes `render` a `&T` snapshot. Rows whose key is stable don't re-render, so every mutable field must be looked up again by key through closures (`live()` cloned four times per row). Wanted: a per-row `Memo<T>` accessor, like Solid's `<For>`. | Medium: boilerplate on every list |
| 5 | `UiHandle` and `ui_handle` aren't in the prelude. | Low |
| 6 | The column `list_keyed` creates has no gap or styling, so rows sit cramped. WS-10A `List` should cover this. | Low |
| 7 | No column alignment for label/value tables (the cluster URLs are ragged). WS-9B `Grid` should cover this. | Low |
| 8 | Launched from a terminal, the window opens inactive (grey traffic lights, app not frontmost); there's no activation on launch. | Low |
| 9 | `ALUMINIUM_HEADLESS=1` builds the tree and exits before any worker result arrives, so it can't smoke-test async flows from the binary. The testkit wasn't tried. | Low |
| 10 | A git dependency on the private repo can't be overridden with `[patch]` without a fetch. We need published crates or a public repo. | Low |

What worked well: the first compile failed only on naming. Text roles and
colour tokens render correctly in native dark mode. `list_keyed`, `show`,
`interval` and `show_alert` are pleasant to use, and the host half
(`src/host.rs`) is UI-free std Rust that ports directly to Bun as `Bun.spawn`.

Not exercised: Start/Stop on a real VM (deliberately; it would boot VMs on the
dev machine), the alert presentation, Windows and Linux.
