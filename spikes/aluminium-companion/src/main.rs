//! Appliance companion v0 — a windowless macOS menu-bar app on Aluminium
//! (`wave4-done`).
//!
//! - The status item shows how many VMs are running; its menu starts and
//!   stops VMs (stop asks first, in a small confirm window), opens the
//!   Machines window, a Console per VM and a window per running Runtime
//!   app with a web UI, copies or opens the active cluster's API URL, and
//!   quits.
//! - Machines: VMs in a design-system `List`, Runtime apps and Clusters in
//!   grouped `Form` sections (`Section::rows_keyed`).
//! - Console: a `LogView` fed by `appliance-vm console -f <vm>` on a worker
//!   thread; the child is killed when the window closes.
//! - Runtime app: a `WebView` locked to the app's loopback origin with new
//!   windows denied (the Tauri shell's `runtime_app_navigation_allowed`).
//!
//! `COMPANION_SELFTEST=1` exercises all of it without clicks; see
//! `selftest()` and the README. Fakes for machines without Appliance are
//! in `host.rs`.

mod host;
mod macos;

use aluminium::components::content::{ListSizing, NavigableRow};
use aluminium::prelude::*;
use host::{Cluster, RuntimeApp, Vm};
use std::cell::{OnceCell, RefCell};
use std::collections::HashMap;
use std::io::Read;
use std::process::Child;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Clone, Copy)]
struct State {
    vms: Signal<Vec<Vm>>,
    clusters: Signal<Vec<Cluster>>,
    apps: Signal<Vec<RuntimeApp>>,
    error: Signal<Option<String>>,
    busy: Signal<Vec<String>>,
    refreshes: Signal<u64>,
}

/// A setter that skips values equal to the last one it set: every set
/// re-runs the status-item builder, which replaces the menu, even while it
/// is open. Workers poll every 5 s, and most polls change nothing.
#[derive(Clone)]
struct Changed<T: Clone + PartialEq + Send + 'static> {
    setter: SignalSetter<T>,
    last: Arc<Mutex<Option<T>>>,
}

impl<T: Clone + PartialEq + Send + 'static> Changed<T> {
    fn new(setter: SignalSetter<T>) -> Self {
        Changed { setter, last: Arc::new(Mutex::new(None)) }
    }
    fn set(&self, value: T) {
        let mut last = self.last.lock().unwrap();
        if last.as_ref() != Some(&value) {
            *last = Some(value.clone());
            self.setter.set(value);
        }
    }
}

#[derive(Clone)]
struct Setters {
    vms: Changed<Vec<Vm>>,
    clusters: Changed<Vec<Cluster>>,
    apps: Changed<Vec<RuntimeApp>>,
    error: SignalSetter<Option<String>>,
    busy: SignalSetter<Vec<String>>,
    refreshes: SignalSetter<u64>,
}

impl State {
    fn new() -> Self {
        State {
            vms: signal(Vec::new()),
            clusters: signal(Vec::new()),
            apps: signal(Vec::new()),
            error: signal(None),
            busy: signal(Vec::new()),
            refreshes: signal(0),
        }
    }
    fn setters(&self, h: &UiHandle) -> Setters {
        Setters {
            vms: Changed::new(h.setter(&self.vms)),
            clusters: Changed::new(h.setter(&self.clusters)),
            apps: Changed::new(h.setter(&self.apps)),
            error: h.setter(&self.error),
            busy: h.setter(&self.busy),
            refreshes: h.setter(&self.refreshes),
        }
    }
}

/// What every handler needs, made once in `on_start` (setters need the
/// running core). UI thread only.
struct Ctx {
    state: State,
    setters: Setters,
    ui: UiHandle,
    /// Open windows by role (`machines`, `console:<vm>`, `app:<id>`,
    /// `stop:<vm>`), so a second request raises the window instead of
    /// opening another.
    windows: RefCell<HashMap<String, (WindowHandle, String)>>,
}

thread_local! {
    static CTX: OnceCell<Rc<Ctx>> = const { OnceCell::new() };
}

fn ctx() -> Rc<Ctx> {
    CTX.with(|c| c.get().cloned()).expect("used before on_start")
}

fn flag(name: &str) -> bool {
    std::env::var_os(name).is_some_and(|v| !v.is_empty() && v != "0")
}

fn log(msg: impl AsRef<str>) {
    println!("[companion] {}", msg.as_ref());
}

// ---------------------------------------------------------------- data

fn refresh(s: &Setters) {
    let s = s.clone();
    std::thread::spawn(move || {
        match host::list_vms() {
            Ok(v) => s.vms.set(v),
            Err(e) => s.error.set(Some(e)),
        }
        match host::list_runtime_apps() {
            Ok(a) => s.apps.set(a),
            Err(e) => s.error.set(Some(e)),
        }
        s.refreshes.update(|n| *n += 1);
        if let Ok(cs) = host::list_clusters() {
            s.clusters.set(
                cs.into_iter()
                    .map(|mut c| {
                        c.reachable = Some(host::probe(&c.api_url));
                        c
                    })
                    .collect(),
            );
        }
    });
}

/// Start or stop `vm` on a worker (no confirmation here: callers ask).
fn toggle(vm: &Vm) {
    let cx = ctx();
    if cx.state.busy.with(|b| b.contains(&vm.name)) {
        return;
    }
    cx.state.busy.update(|b| b.push(vm.name.clone()));
    let (s, name, stop) = (cx.setters.clone(), vm.name.clone(), vm.running);
    log(format!("{} {name}", if stop { "stopping" } else { "starting" }));
    std::thread::spawn(move || {
        let result = if stop { host::stop_vm(&name) } else { host::start_vm(&name) };
        log(format!("{} {name}: {result:?}", if stop { "stop" } else { "start" }));
        if let Err(e) = result {
            s.error.set(Some(e));
        }
        if let Ok(v) = host::list_vms() {
            s.vms.set(v);
        }
        s.busy.update(move |b| b.retain(|n| n != &name));
    });
}

fn active_cluster(state: State) -> Option<Cluster> {
    state.clusters.with(|cs| cs.iter().find(|c| c.active).cloned())
}

// ---------------------------------------------------------------- windows

/// Open the window for `key`, or raise it if it is already open. An
/// accessory app is never activated by Aluminium, so activate it here.
fn show_window(key: &str, build: impl FnOnce() -> Window) {
    let cx = ctx();
    macos::activate();
    let existing = cx.windows.borrow().get(key).filter(|(h, _)| h.is_open()).cloned();
    if let Some((_, title)) = existing {
        let raised = macos::raise_window(&title);
        log(format!("window {key}: already open, raised={raised}"));
        return;
    }
    let window = build();
    let title = window.title.clone();
    let handle = open_window(window);
    log(format!("window {key}: opened \"{title}\""));
    cx.windows.borrow_mut().insert(key.to_string(), (handle, title));
}

fn close_window(key: &str) {
    if let Some((h, _)) = ctx().windows.borrow_mut().remove(key) {
        h.close();
    }
}

fn show_machines() {
    show_window("machines", machines_window);
}

fn show_console(vm: &str) {
    let vm = vm.to_string();
    show_window(&format!("console:{vm}"), move || console_window(vm));
}

fn show_runtime_app(app: &RuntimeApp) {
    let app = app.clone();
    show_window(&format!("app:{}", app.app_id), move || runtime_app_window(app));
}

/// Stop from the status menu: confirm in a small window (an alert needs a
/// window to hang off).
fn confirm_stop(vm: &Vm) {
    let vm = vm.clone();
    show_window(&format!("stop:{}", vm.name), move || stop_confirm_window(vm));
}

// ---------------------------------------------------------------- app

fn main() -> Result<(), aluminium::AluError> {
    let forgot = macos::forget_window_frames();
    if forgot > 0 {
        log(format!("forgot {forgot} autosaved window frames"));
    }
    let state = State::new();
    App::new()
        .activation_policy(if flag("COMPANION_REGULAR") {
            ActivationPolicy::Regular
        } else {
            ActivationPolicy::Accessory
        })
        .quit_on_last_window_closed(false)
        .status_item(move || status_item(state))
        .on_reopen(|visible| {
            log(format!("reopen (windows visible: {visible})"));
            if !visible {
                show_machines();
            }
        })
        .on_start(move |start| {
            let ui = start.ui_handle();
            let setters = state.setters(&ui);
            CTX.with(|c| {
                let _ = c.set(Rc::new(Ctx {
                    state,
                    setters: setters.clone(),
                    ui,
                    windows: RefCell::new(HashMap::new()),
                }));
            });
            let periodic = setters.clone();
            interval(5000, move || refresh(&periodic)).detach();
            refresh(&setters);
            if flag("COMPANION_SELFTEST") {
                selftest();
            }
        })
        .run()
}

fn status_item(state: State) -> StatusItem {
    let vms = state.vms.get();
    let apps = state.apps.get();
    let busy = state.busy.get();
    let active = active_cluster(state);
    let running = vms.iter().filter(|v| v.running).count();

    let mut menu = Menu::new("");
    for vm in &vms {
        let working = busy.contains(&vm.name);
        let title = if working {
            format!("{} — working…", vm.name)
        } else if vm.running {
            format!("Stop {}…", vm.name)
        } else {
            format!("Start {}", vm.name)
        };
        let vm = vm.clone();
        menu = menu.item(
            MenuItem::new(title, move || {
                if vm.running {
                    confirm_stop(&vm)
                } else {
                    toggle(&vm)
                }
            })
            .enabled(!working),
        );
    }
    if vms.is_empty() {
        menu = menu.item(MenuItem::new("No machines", || {}).enabled(false));
    }

    let mut consoles = Menu::new("Console");
    for vm in &vms {
        let name = vm.name.clone();
        consoles = consoles.item(MenuItem::new(vm.name.clone(), move || show_console(&name)));
    }
    let mut runtime = Menu::new("Open Runtime App");
    let openable: Vec<&RuntimeApp> = apps.iter().filter(|a| a.openable()).collect();
    for app in &openable {
        let a = (*app).clone();
        runtime = runtime.item(MenuItem::new(app.name.clone(), move || show_runtime_app(&a)));
    }
    if openable.is_empty() {
        runtime = runtime.item(MenuItem::new("No running apps with a web UI", || {}).enabled(false));
    }

    let (copy_url, open_api) = (active.clone(), active.clone());
    menu = menu
        .separator()
        .item(MenuItem::new("Show Machines", show_machines))
        .submenu(consoles)
        .submenu(runtime)
        .separator()
        .item(
            MenuItem::new("Copy Active Cluster URL", move || {
                if let Some(c) = &copy_url {
                    let ok = set_clipboard_text(c.api_url.clone());
                    log(format!("copied {} to the clipboard: {ok}", c.api_url));
                }
            })
            .enabled(active.is_some()),
        )
        .item(
            MenuItem::new("Open API URL in Browser", move || {
                if let Some(c) = &open_api {
                    let ok = open_url(c.api_url.clone());
                    log(format!("open_url {}: {ok}", c.api_url));
                }
            })
            .enabled(active.is_some()),
        )
        .separator()
        .item(MenuItem::role(MenuRole::Quit));

    StatusItem::new(if running > 0 { running.to_string() } else { String::new() })
        .icon(Icon::Power)
        .tooltip(format!("Appliance — {running} of {} machines running", vms.len()))
        .menu(menu)
}

// ---------------------------------------------------------------- Machines

fn machines_window() -> Window {
    Window::new("Appliance", move || machines_ui(ctx().state))
        .size(600.0, 560.0)
        .min_size(460.0, 380.0)
}

fn machines_ui(state: State) -> View {
    Page::new()
        .child(
            HStack::new()
                .align(Align::Center)
                .child(Text::new("This Mac").text_style(TextRole::Title2))
                .child(Spacer::new())
                .child(
                    Text::dynamic(move || format!("Refreshed ×{}", state.refreshes.get()))
                        .text_style(TextRole::Footnote)
                        .color(ColorToken::SecondaryLabel),
                )
                .child(Button::new("Refresh").on_click(|| refresh(&ctx().setters))),
        )
        .child(show(
            move || state.error.get().is_some(),
            move || {
                Banner::new(Severity::Error, "Something went wrong")
                    .message(state.error.get().unwrap_or_default())
                    .on_dismiss(move || state.error.set(None))
                    .into()
            },
        ))
        .child(Text::new("Machines").text_style(TextRole::Headline))
        .child(vm_list(state))
        .child(
            Form::new()
                .section(
                    Section::new("Runtime apps")
                        .footer("Running apps with a web UI open in their own window.")
                        .rows_keyed(
                            move || state.apps.get(),
                            // Rows are built from a snapshot: key on everything shown.
                            |a: &RuntimeApp| (a.app_id.clone(), a.state.clone(), a.url.clone()),
                            |a: &RuntimeApp| {
                                let app = a.clone();
                                NavigableRow::new(a.name.clone(), move || {
                                    if app.openable() {
                                        show_runtime_app(&app)
                                    }
                                })
                                .value(app_status(a))
                                .into()
                            },
                        ),
                )
                .section(Section::new("Clusters").rows_keyed(
                    move || state.clusters.get(),
                    |c: &Cluster| (c.id.clone(), c.api_url.clone(), c.active, c.reachable),
                    |c: &Cluster| {
                        let label = if c.active { format!("{} (active)", c.id) } else { c.id.clone() };
                        let (url, reach) = (c.api_url.clone(), c.reachable);
                        LabeledContent::new(label, move || {
                            HStack::new()
                                .align(Align::Center)
                                .child(
                                    Text::new(url.clone())
                                        .font_family(FontFamily::Mono)
                                        .text_style(TextRole::Footnote),
                                )
                                .child(
                                    Text::new(match reach {
                                        Some(true) => "reachable",
                                        Some(false) => "unreachable",
                                        None => "checking…",
                                    })
                                    .text_style(TextRole::Footnote)
                                    .color(ColorToken::SecondaryLabel),
                                )
                        })
                        .into()
                    },
                )),
        )
        .into()
}

fn app_status(a: &RuntimeApp) -> String {
    match (a.state.as_str(), a.ui_type.as_str()) {
        (_, "web") if a.openable() => format!("{} · {}", a.state, a.url.as_deref().unwrap_or("")),
        (_, "web") => a.state.clone(),
        (s, "native") => format!("{s} · native UI"),
        (s, _) => format!("{s} · no UI"),
    }
}

fn vm_list(state: State) -> View {
    List::new(
        move || state.vms.get(),
        |vm: &Vm| vm.name.clone(),
        move |vm: &Vm| {
            let busy = state.busy.with(|b| b.contains(&vm.name));
            let (v1, v2) = (vm.clone(), vm.name.clone());
            ListRow::new(vm.name.clone())
                .subtitle(status_line(vm))
                .icon(if vm.dev { Icon::Code } else { Icon::Grid })
                .accessory(
                    HStack::new()
                        .child(Button::new("Console").on_click(move || show_console(&v2)))
                        .child(
                            Button::new(if busy {
                                "Working…"
                            } else if vm.running {
                                "Stop"
                            } else {
                                "Start"
                            })
                            .enabled(!busy)
                            .on_click(move || {
                                if v1.running {
                                    ask_stop_in_window(v1.clone())
                                } else {
                                    toggle(&v1)
                                }
                            }),
                        ),
                )
        },
    )
    .sizing(ListSizing::FitContent)
    .label("Machines")
    .empty(|| Text::new("No machines on this Mac").color(ColorToken::SecondaryLabel))
    .into()
}

/// Stop asked from the Machines window: a sheet on it.
fn ask_stop_in_window(vm: Vm) {
    show_alert(stop_alert(&vm.name), move |choice| {
        log(format!("stop {} alert: {choice:?}", vm.name));
        if choice == Some(0) {
            toggle(&vm)
        }
    });
}

fn stop_alert(name: &str) -> AlertOptions {
    AlertOptions::new(format!("Stop {name}?"))
        .message("Apps and clusters running in this machine stop with it.")
        .style(AlertStyle::Warning)
        // The default, `Modal`, runs `runModal`: the status menu would be
        // dead until the alert is answered.
        .presentation(DialogPresentation::Sheet)
        .button(AlertButton::new("Stop").role(ButtonRole::Destructive))
        .button(AlertButton::new("Cancel").role(ButtonRole::Cancel))
}

fn status_line(v: &Vm) -> String {
    let st = if !v.running {
        "Stopped".to_string()
    } else if let Some(p) = &v.phase {
        format!("Starting — {p}")
    } else if v.cluster_ready {
        "Running · cluster ready".into()
    } else {
        "Running".into()
    };
    let kind = if v.dev { "Dev Machine" } else { "Runtime" };
    format!("{st} · {kind} · :{} / api :{}", v.host_port, v.api_port)
}

// ---------------------------------------------------------------- Stop confirm

fn stop_confirm_window(vm: Vm) -> Window {
    let title = format!("Stop {}?", vm.name);
    Window::new(title, move || {
        let (stop, cancel) = (vm.clone(), vm.name.clone());
        VStack::new()
            .padding(Insets::all(20.0))
            .spacing(12.0)
            .child(Text::new(format!("Stop {}?", vm.name)).text_style(TextRole::Headline))
            .child(
                Text::new("Apps and clusters running in this machine stop with it.")
                    .color(ColorToken::SecondaryLabel),
            )
            .child(Spacer::new())
            .child(
                HStack::new()
                    .spacing(8.0)
                    .child(Spacer::new())
                    .child(
                        Button::new("Cancel")
                            .role(ButtonRole::Cancel)
                            .on_click(move || close_window(&format!("stop:{cancel}"))),
                    )
                    .child(
                        Button::new("Stop")
                            .role(ButtonRole::Destructive)
                            .on_click(move || {
                                toggle(&stop);
                                close_window(&format!("stop:{}", stop.name));
                            }),
                    ),
            )
            .into()
    })
    .size(380.0, 150.0)
    .min_size(320.0, 140.0)
}

// ---------------------------------------------------------------- Console

/// The console child, shared by the reader thread and the window's cleanup.
#[derive(Clone, Default)]
struct ConsoleProc {
    child: Arc<Mutex<Option<Child>>>,
    closed: Arc<AtomicBool>,
}

impl ConsoleProc {
    /// Kill and reap the child (window closed). Returns its pid if it was
    /// still running.
    fn kill(&self) -> Option<u32> {
        self.closed.store(true, Ordering::SeqCst);
        let mut child = self.child.lock().unwrap().take()?;
        let pid = child.id();
        let _ = child.kill();
        let _ = child.wait();
        Some(pid)
    }
}

fn console_window(vm: String) -> Window {
    Window::new(format!("Console — {vm}"), move || {
        let cx = ctx();
        let log_handle = LogHandle::new();
        // `LogHandle` is `Rc`: the worker queues chunks into a signal and
        // this effect appends them (wave-5 request: `LogHandle::sender()`).
        let pending = signal(Vec::<String>::new());
        let status = signal(String::from("starting…"));
        let appended = signal(0usize);
        let (pending_set, status_set) = (cx.ui.setter(&pending), cx.ui.setter(&status));
        let feed = log_handle.clone();
        effect(move || {
            let chunks = pending.get();
            if chunks.is_empty() {
                return;
            }
            let n = chunks.len();
            for c in chunks {
                feed.append(c);
            }
            untrack(|| appended.update(|a| *a += n));
            pending.set(Vec::new());
        });

        let proc = ConsoleProc::default();
        let reader = proc.clone();
        let name = vm.clone();
        std::thread::spawn(move || {
            let t0 = Instant::now();
            let mut child = match host::spawn_console(&name) {
                Ok(c) => c,
                Err(e) => return status_set.set(e),
            };
            let pid = child.id();
            let mut out = child.stdout.take().expect("piped stdout");
            *reader.child.lock().unwrap() = Some(child);
            if reader.closed.load(Ordering::SeqCst) {
                reader.kill();
                return;
            }
            log(format!("console {name}: pid {pid}"));
            status_set.set(format!("following (pid {pid})"));
            let (mut bytes, mut buf) = (0usize, vec![0u8; 64 * 1024]);
            loop {
                match out.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        bytes += n;
                        let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                        pending_set.update(move |q| q.push(text));
                    }
                }
            }
            if reader.closed.load(Ordering::SeqCst) {
                return;
            }
            let code = reader.child.lock().unwrap().take().and_then(|mut c| c.wait().ok());
            status_set.set(format!(
                "ended ({}) after {:.1} KiB in {:.1}s",
                code.map_or("?".into(), |c| c.to_string()),
                bytes as f64 / 1024.0,
                t0.elapsed().as_secs_f64()
            ));
        });

        let closing = vm.clone();
        on_cleanup(move || {
            match proc.kill() {
                Some(pid) => log(format!(
                    "console {closing}: window closed, killed pid {pid} (still alive: {})",
                    host::pid_alive(pid)
                )),
                None => log(format!("console {closing}: window closed, no child running")),
            }
        });

        VStack::new()
            .grow()
            .child(
                // `.padding` on the `Text` itself is not applied; pad a stack.
                HStack::new().padding(Insets::all(6.0)).child(
                    Text::dynamic(move || format!("{} chunks · {}", appended.get(), status.get()))
                        .text_style(TextRole::Footnote)
                        .color(ColorToken::SecondaryLabel),
                ),
            )
            .child(
                LogView::new(&log_handle)
                    .max_lines(5000)
                    .follow_tail(true)
                    .grow()
                    // Without this it keeps its 320 pt default width.
                    .width_percent(100.0),
            )
            .into()
    })
    .size(760.0, 460.0)
    .min_size(420.0, 240.0)
}

// ---------------------------------------------------------------- Runtime app

/// `open_runtime_app_window` in the Tauri shell: one window per app,
/// titled "<name> — Appliance", 1100×720 (min 640×480), navigation locked
/// to the app's loopback port, new windows denied.
fn runtime_app_window(app: RuntimeApp) -> Window {
    let name = if app.name.trim().is_empty() { "App" } else { app.name.trim() };
    let title = format!("{name} — Appliance");
    let url = app.url.clone().expect("openable app has a URL");
    let port = app.host_port.expect("openable app has a host port");
    let id = app.app_id.clone();
    Window::new(title, move || {
        let (id1, id2, id3) = (id.clone(), id.clone(), id.clone());
        WebView::new(url.clone())
            .on_navigation(move |req| {
                let ok = !req.new_window && host::runtime_app_navigation_allowed(&req.url, port);
                log(format!(
                    "app {id1}: nav {}{} -> {}",
                    req.url,
                    if req.new_window { " (new window)" } else { "" },
                    if ok { "ALLOW" } else { "DENY" }
                ));
                ok
            })
            .on_navigated(move |u| log(format!("app {id2}: navigated {u}")))
            .on_title_changed(move |t| log(format!("app {id3}: page title \"{t}\"")))
            .grow()
            // Without this it keeps its 320 pt default width.
            .width_percent(100.0)
            .into()
    })
    .size(1100.0, 720.0)
    .min_size(640.0, 480.0)
}

// ---------------------------------------------------------------- self-test

/// Run `f` on the UI thread after `ms`.
fn after(ms: u64, f: impl FnOnce() + Send + 'static) {
    let ui = ctx().ui.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(ms));
        let _ = ui.run_on_ui(f);
    });
}

/// `COMPANION_SELFTEST=1`: drive every feature without clicks, logging
/// `[companion]` lines. Pair with the host fakes when there is no
/// Appliance install (`COMPANION_FAKE_VMS=1 COMPANION_FAKE_CONSOLE=1
/// COMPANION_FAKE_RUNTIME_URL=http://127.0.0.1:8765/`).
///
/// t=0 Machines; t=1.5s console for the first VM, the first openable
/// Runtime app, and (for the first running VM) the stop confirm window;
/// t=2s a second "Show Machines" (must raise, not open); t=2.5s copy the
/// active cluster URL; `COMPANION_SELFTEST_CLOSE_CONSOLE=<ms>` closes the
/// console then (its cleanup kills the child and logs whether it is gone).
fn selftest() {
    show_machines();
    after(1500, move || {
        let cx = ctx();
        let vms = cx.state.vms.get();
        log(format!("selftest: {} VMs, {} apps", vms.len(), cx.state.apps.with(|a| a.len())));
        if let Some(vm) = vms.first() {
            show_console(&vm.name);
        }
        if let Some(app) = cx.state.apps.with(|a| a.iter().find(|a| a.openable()).cloned()) {
            show_runtime_app(&app);
        }
        if let Some(vm) = vms.iter().find(|v| v.running) {
            confirm_stop(vm);
        }
    });
    after(2000, show_machines);
    after(2500, || match active_cluster(ctx().state) {
        Some(c) => log(format!("selftest: clipboard {}: {}", c.api_url, set_clipboard_text(c.api_url.clone()))),
        None => log("selftest: no active cluster"),
    });
    if let Some(ms) = std::env::var("COMPANION_SELFTEST_CLOSE_CONSOLE").ok().and_then(|v| v.parse().ok()) {
        after(ms, || {
            let cx = ctx();
            let Some(vm) = cx.state.vms.with(|v| v.first().map(|v| v.name.clone())) else {
                return;
            };
            let key = format!("console:{vm}");
            let open = cx.windows.borrow().get(&key).is_some_and(|(h, _)| h.is_open());
            log(format!("selftest: closing {key} (open: {open})"));
            close_window(&key);
        });
    }
}
