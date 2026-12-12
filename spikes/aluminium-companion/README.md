# Appliance companion — Aluminium wave-2 spike

Throwaway spike (2026-12-12): a native Appliance window on
[lab255/aluminium](https://github.com/lab255/aluminium) at tag `wave2-done`,
to surface API friction before the Bun bindings (Aluminium wave 4) make
TypeScript on Bun the real native-client language.

What it does: lists this machine's microVMs (`appliance-vm list`) and the
cluster profiles in `~/.appliance/profiles.json` (`apiUrl` only — secrets are
never read out), probes each cluster URL, refreshes every 5 s on worker
threads, and offers Start/Stop per VM (Stop asks via a native alert).

![companion](docs/companion-macos.png)

## Build & run

`lab255/aluminium` is public (since 2026-12-12), so a plain `cargo run` resolves
the pinned `wave2-done` git dependency.

`COMPANION_USE_UI_HANDLE=1` routes worker results through `UiHandle::run_on_ui`
instead of the polled channel (see finding 2).

## Findings (sent to the Aluminium manager thread)

Aluminium's answers (2026-12-12): native menus and wakers were never in wave 2
(core + headless only); they land in wave 3b backend phases (#19 Windows, #20
macOS, #22 GTK). WS-3A2 adds drain-after-every-event, `UiHandle::setter` /
`signal.setter()` (`SignalSetter<T>`, Send+Sync for `T: Send`),
`list_keyed_with(items, key, |row: Memo<T>| …)` and the prelude exports;
WS-10A `List` / WS-9B `Grid` cover 6–7; activation-on-first-window in #20;
testkit `run_until` in WS-7C. All expected in `wave3-done`.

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
