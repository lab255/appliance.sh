//! Appliance companion — Aluminium spike, early wave-4 run (lab255 main
//! d834827: macOS WebView, LogView, status items, clipboard, open-url).
//!
//! - `App::on_start` makes the setters and starts refreshing before any
//!   window exists; the status item (menu-bar extra) reads the same signals.
//! - Machines list + per-VM "Console" (LogView fed by `appliance-vm
//!   console`) and a "Runtime app" window (WebView locked to one origin,
//!   like the Tauri shell's `runtime_app_navigation_allowed`).
//!
//! `COMPANION_SELFTEST=1` drives everything without clicks (for automated
//! runs): opens the console and web windows, copies a URL to the
//! clipboard, and prints every navigation decision and page message.
//! `COMPANION_WEB_URL` sets the web window's origin (default
//! http://127.0.0.1:8765/).

mod host;

use aluminium::prelude::*;
use host::{Cluster, Vm};
use std::io::Read;
use std::time::Instant;

#[derive(Clone, Copy)]
struct State {
    vms: Signal<Vec<Vm>>,
    clusters: Signal<Vec<Cluster>>,
    error: Signal<Option<String>>,
    busy: Signal<Vec<String>>,
    refreshes: Signal<u64>,
    /// Console text a worker produced and the UI hasn't appended yet.
    /// (A `LogHandle` is `Rc`: workers can't append to it directly.)
    log_pending: Signal<Vec<String>>,
    log_status: Signal<String>,
    web_title: Signal<String>,
    web_events: Signal<Vec<String>>,
}

#[derive(Clone)]
struct Setters {
    vms: SignalSetter<Vec<Vm>>,
    clusters: SignalSetter<Vec<Cluster>>,
    error: SignalSetter<Option<String>>,
    busy: SignalSetter<Vec<String>>,
    refreshes: SignalSetter<u64>,
    log_pending: SignalSetter<Vec<String>>,
    log_status: SignalSetter<String>,
}

impl State {
    fn new() -> Self {
        State {
            vms: signal(Vec::new()),
            clusters: signal(Vec::new()),
            error: signal(None),
            busy: signal(Vec::new()),
            refreshes: signal(0),
            log_pending: signal(Vec::new()),
            log_status: signal(String::new()),
            web_title: signal(String::new()),
            web_events: signal(Vec::new()),
        }
    }
    fn setters(&self, h: &UiHandle) -> Setters {
        Setters {
            vms: h.setter(&self.vms),
            clusters: h.setter(&self.clusters),
            error: h.setter(&self.error),
            busy: h.setter(&self.busy),
            refreshes: h.setter(&self.refreshes),
            log_pending: h.setter(&self.log_pending),
            log_status: h.setter(&self.log_status),
        }
    }
}

fn selftest() -> bool {
    std::env::var_os("COMPANION_SELFTEST").is_some()
}

fn web_url() -> String {
    std::env::var("COMPANION_WEB_URL").unwrap_or_else(|_| "http://127.0.0.1:8765/".into())
}

/// `scheme://host:port` of a URL, for the same-origin navigation lock.
fn origin(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    Some(format!("{scheme}://{authority}"))
}

fn refresh(s: &Setters) {
    let s = s.clone();
    std::thread::spawn(move || {
        match host::list_vms() {
            Ok(v) => s.vms.set(v),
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

fn toggle(s: &Setters, state: State, vm: Vm) {
    state.busy.update(|b| b.push(vm.name.clone()));
    let s = s.clone();
    std::thread::spawn(move || {
        let result = if vm.running { host::stop_vm(&vm.name) } else { host::start_vm(&vm.name) };
        let name = vm.name.clone();
        s.busy.update(move |b| b.retain(|n| n != &name));
        if let Err(e) = result {
            s.error.set(Some(e));
        }
        if let Ok(v) = host::list_vms() {
            s.vms.set(v);
        }
    });
}

/// Stream `appliance-vm console <vm>` on a worker, in ~64 KiB chunks.
fn stream_console(s: &Setters, vm: String) {
    let s = s.clone();
    std::thread::spawn(move || {
        let Some(bin) = host::vm_binary() else {
            s.log_status.set("appliance-vm not installed".into());
            return;
        };
        let t0 = Instant::now();
        let mut child = match std::process::Command::new(bin)
            .args(["console", &vm])
            .stdout(std::process::Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => return s.log_status.set(format!("spawn failed: {e}")),
        };
        let mut out = child.stdout.take().unwrap();
        let (mut bytes, mut chunks, mut buf) = (0usize, 0usize, vec![0u8; 64 * 1024]);
        loop {
            match out.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    bytes += n;
                    chunks += 1;
                    let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                    s.log_pending.update(move |q| q.push(text));
                }
            }
        }
        let _ = child.wait();
        let msg = format!(
            "{vm}: {:.1} MiB in {chunks} chunks, read in {} ms",
            bytes as f64 / 1048576.0,
            t0.elapsed().as_millis()
        );
        println!("[selftest] console {msg}");
        s.log_status.set(msg);
    });
}

fn main() -> Result<(), aluminium::AluError> {
    if std::env::var_os("COMPANION_WEB_PLAIN_APP").is_some() {
        // Probe: Aluminium's screenshot-test shape (App::window, no status
        // item, no on_start), with this spike's URL.
        let url = web_url();
        return App::new()
            .window(Window::new("Runtime app", move || {
                if std::env::var_os("COMPANION_ACTIVATE").is_some() {
                    interval(1500, front_all).detach();
                }
                WebView::new(url.clone()).into()
            }).size(720.0, 560.0))
            .run();
    }
    let state = State::new();
    // Setters exist only once the core runs; the status-item menu and the
    // window builders read them from here.
    let setters: std::rc::Rc<std::cell::OnceCell<Setters>> = Default::default();

    let (start_setters, menu_setters) = (setters.clone(), setters.clone());
    App::new()
        .quit_on_last_window_closed(false)
        .menu_bar(|| {
            MenuBar::new().menu(
                Menu::new("Appliance Companion")
                    .item(MenuItem::role(MenuRole::About))
                    .separator()
                    .item(MenuItem::role(MenuRole::Quit)),
            )
        })
        .status_item(move || {
            let vms = state.vms.get();
            let running = vms.iter().filter(|v| v.running).count();
            let mut menu = Menu::new("");
            for vm in &vms {
                let (vm, s) = (vm.clone(), menu_setters.clone());
                let title = format!("{} {}", if vm.running { "Stop" } else { "Start" }, vm.name);
                menu = menu.item(MenuItem::new(title, move || {
                    if let Some(s) = s.get() {
                        toggle(s, state, vm.clone())
                    }
                }));
            }
            let s2 = menu_setters.clone();
            menu = menu
                .separator()
                .item(MenuItem::new("Show Machines", move || {
                    if let Some(s) = s2.get() {
                        open_window(main_window(state, s.clone()));
                    }
                }))
                .item(MenuItem::new("Copy Active Cluster URL", move || {
                    if let Some(c) = state.clusters.with(|cs| cs.iter().find(|c| c.active).cloned()) {
                        let ok = set_clipboard_text(c.api_url.clone());
                        println!("[selftest] clipboard set from tray: {ok}");
                    }
                }))
                .separator()
                .item(MenuItem::role(MenuRole::Quit));
            StatusItem::new(if running > 0 { format!("{running} running") } else { String::new() })
                .icon(Icon::Power)
                .tooltip("Appliance")
                .menu(menu)
        })
        .on_reopen(move |visible| {
            println!("[selftest] reopen (windows visible: {visible})");
        })
        .on_start(move |cx| {
            if std::env::var_os("COMPANION_ACTIVATE").is_some() {
                activate_app();
            }
            let s = state.setters(&cx.ui_handle());
            let _ = start_setters.set(s.clone());
            let periodic = s.clone();
            interval(5000, move || refresh(&periodic)).detach();
            refresh(&s);
            if std::env::var_os("COMPANION_WEB_BARE").is_some() {
                let url = web_url();
                cx.open_window(
                    Window::new("Runtime app", move || WebView::new(url.clone()).into())
                        .size(720.0, 560.0),
                );
                return;
            }
            if std::env::var_os("COMPANION_WEB_ONLY").is_some() {
                cx.open_window(web_window(state));
                return;
            }
            cx.open_window(main_window(state, s.clone()));
            if selftest() {
                cx.open_window(console_window(state, s.clone(), "appliance".into()));
                cx.open_window(web_window(state));
                let ok = set_clipboard_text("http://api.appliance.localhost:8081");
                println!("[selftest] clipboard set at start: {ok}");
            }
        })
        .run()
}

fn main_window(state: State, s: Setters) -> Window {
    Window::new("Appliance", move || ui(state, s.clone()))
        .size(560.0, 420.0)
        .min_size(420.0, 320.0)
}

fn ui(state: State, setters: Setters) -> View {
    let refresh_setters = setters.clone();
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
                .child(Button::new("Refresh").on_click(move || refresh(&refresh_setters))),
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
        .child(vm_list(state, setters))
        .into()
}

fn vm_list(state: State, setters: Setters) -> View {
    List::new(
        move || state.vms.get(),
        |vm: &Vm| vm.name.clone(),
        move |vm: &Vm| {
            let busy = state.busy.with(|b| b.contains(&vm.name));
            let (s1, s2, v1, v2) = (setters.clone(), setters.clone(), vm.clone(), vm.name.clone());
            ListRow::new(vm.name.clone())
                .subtitle(status_line(vm))
                .icon(if vm.running { Icon::Play } else { Icon::Stop })
                .accessory(
                    HStack::new()
                        .child(Button::new("Console").on_click(move || {
                            open_window(console_window(state, s2.clone(), v2.clone()));
                        }))
                        .child(
                            Button::new(if busy { "Working…" } else if vm.running { "Stop" } else { "Start" })
                                .enabled(!busy)
                                .on_click(move || toggle(&s1, state, v1.clone())),
                        ),
                )
        },
    )
    .label("Machines")
    .into()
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

fn console_window(state: State, s: Setters, vm: String) -> Window {
    let title = format!("Console — {vm}");
    Window::new(title, move || {
        let log = LogHandle::new();
        let feed = log.clone();
        let appended = signal(0usize);
        // Drain what the worker queued into the log view.
        effect(move || {
            let chunks = state.log_pending.get();
            if chunks.is_empty() {
                return;
            }
            let n = chunks.len();
            for c in chunks {
                feed.append(c);
            }
            untrack(|| appended.update(|a| *a += n));
            state.log_pending.set(Vec::new());
        });
        stream_console(&s, vm.clone());
        VStack::new()
            .grow()
            .child(
                Text::dynamic(move || {
                    let st = state.log_status.get();
                    format!("{} chunks appended · {}", appended.get(), if st.is_empty() { "streaming…".into() } else { st })
                })
                .text_style(TextRole::Footnote)
                .color(ColorToken::SecondaryLabel),
            )
            .child(LogView::new(&log).max_lines(5000).follow_tail(true).grow())
            .into()
    })
    .size(720.0, 420.0)
}

/// Spike probe: `COMPANION_WEB_MIN_HEIGHT=<pt>` (default 0) to tell a
/// zero-height layout from a drawing problem.
fn web_min_height() -> f32 {
    std::env::var("COMPANION_WEB_MIN_HEIGHT").ok().and_then(|v| v.parse().ok()).unwrap_or(0.0)
}

fn web_window(state: State) -> Window {
    let url = web_url();
    let allowed_origin = origin(&url);
    Window::new("Runtime app", move || {
        let handle = WebViewHandle::new();
        let h2 = handle.clone();
        let allowed = allowed_origin.clone();
        let note = move |m: String| {
            println!("[selftest] web: {m}");
            state.web_events.update(|e| {
                e.push(m);
                if e.len() > 8 {
                    e.remove(0);
                }
            });
        };
        let (n1, n2, n3) = (note.clone(), note.clone(), note);
        VStack::new()
            .grow()
            .child(
                Text::dynamic(move || format!("title: {}", state.web_title.get()))
                    .text_style(TextRole::Footnote),
            )
            .child(
                Text::dynamic(move || state.web_events.get().join("\n"))
                    .text_style(TextRole::Caption)
                    .font_family(FontFamily::Mono)
                    .color(ColorToken::SecondaryLabel),
            )
            .child(
                WebView::new(url.clone())
                    .handle(&handle)
                    .on_navigation(move |req| {
                        let ok = !req.new_window && origin(&req.url) == allowed;
                        n1(format!(
                            "nav {} {}{} -> {}",
                            req.url,
                            if req.new_window { "(new window) " } else { "" },
                            format!("{:?}", req.kind),
                            if ok { "ALLOW" } else { "DENY" }
                        ));
                        ok
                    })
                    .on_title_changed(move |t| state.web_title.set(t))
                    .on_message(move |m| {
                        if m == "burst?" {
                            let t0 = Instant::now();
                            h2.post_message("burst-start");
                            for i in 0..2000 {
                                h2.post_message(format!("line {i} ........................................"));
                            }
                            h2.post_message("burst-end");
                            n3(format!("host posted 2000 msgs in {} ms", t0.elapsed().as_millis()));
                        } else {
                            n2(format!("page says: {m}"));
                        }
                    })
                    .min_height(web_min_height())
                    .grow(),
            )
            .into()
    })
    .size(720.0, 560.0)
}

/// Spike probe (`COMPANION_ACTIVATE=1`): activate the app as Aluminium's
/// screenshot test does, to check whether an inactive app's WKWebView paints.
#[cfg(target_os = "macos")]
fn activate_app() {
    let mtm = objc2::MainThreadMarker::new().expect("main thread");
    #[allow(deprecated)]
    objc2_app_kit::NSApplication::sharedApplication(mtm).activateIgnoringOtherApps(true);
}
#[cfg(not(target_os = "macos"))]
fn activate_app() {}

/// Spike probe: what Aluminium's screenshot harness does before capturing.
#[cfg(target_os = "macos")]
fn front_all() {
    let mtm = objc2::MainThreadMarker::new().expect("main thread");
    let app = objc2_app_kit::NSApplication::sharedApplication(mtm);
    #[allow(deprecated)]
    app.activateIgnoringOtherApps(true);
    for w in app.windows().iter() {
        w.makeKeyAndOrderFront(None);
    }
}
#[cfg(not(target_os = "macos"))]
fn front_all() {}
