//! Appliance companion — Aluminium spike, re-run at `wave3-done`.
//!
//! A native window that lists this machine's microVMs and cluster profiles,
//! starts/stops VMs, and refreshes in the background. Purpose: find API
//! friction early (see README.md), not ship.
//!
//! Threading (wave 3): workers hold `SignalSetter`s made on the UI thread and
//! write through them; the core applies the writes in its drain, which the
//! native waker now triggers. No channel, no polling, no `unsafe`.

mod host;

use aluminium::prelude::*;
use host::{Cluster, Vm};

/// UI-thread state. Signals are `!Send`; workers get `Setters`.
#[derive(Clone, Copy)]
struct State {
    vms: Signal<Vec<Vm>>,
    clusters: Signal<Vec<Cluster>>,
    error: Signal<Option<String>>,
    busy: Signal<Vec<String>>,
    refreshing: Signal<bool>,
    refreshes: Signal<u64>,
    selected: Signal<Option<String>>,
}

/// The worker-side half: `Send + Sync + Clone`.
#[derive(Clone)]
struct Setters {
    vms: SignalSetter<Vec<Vm>>,
    clusters: SignalSetter<Vec<Cluster>>,
    error: SignalSetter<Option<String>>,
    busy: SignalSetter<Vec<String>>,
    refreshing: SignalSetter<bool>,
    refreshes: SignalSetter<u64>,
}

impl State {
    fn new() -> Self {
        State {
            vms: signal(Vec::new()),
            clusters: signal(Vec::new()),
            error: signal(None),
            busy: signal(Vec::new()),
            refreshing: signal(true),
            refreshes: signal(0),
            selected: signal(None),
        }
    }

    fn setters(&self) -> Setters {
        Setters {
            vms: self.vms.setter(),
            clusters: self.clusters.setter(),
            error: self.error.setter(),
            busy: self.busy.setter(),
            refreshing: self.refreshing.setter(),
            refreshes: self.refreshes.setter(),
        }
    }
}

fn refresh(s: &Setters) {
    let s = s.clone();
    std::thread::spawn(move || {
        match host::list_vms() {
            // COMPANION_FAKE_PHASE: mutate a field under a stable key each refresh,
            // to check that List rows re-render (spike-only test hook).
            Ok(mut v) if std::env::var_os("COMPANION_FAKE_PHASE").is_some() => {
                let n = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs() % 1000)
                    .unwrap_or(0);
                for vm in &mut v {
                    vm.running = true;
                    vm.phase = Some(format!("fake phase t={n}"));
                }
                s.vms.set(v)
            }
            Ok(v) => s.vms.set(v),
            Err(e) => s.error.set(Some(e)),
        }
        s.refreshing.set(false);
        s.refreshes.update(|n| *n += 1);
        match host::list_clusters() {
            Ok(cs) => s.clusters.set(
                cs.into_iter()
                    .map(|mut c| {
                        c.reachable = Some(host::probe(&c.api_url));
                        c
                    })
                    .collect(),
            ),
            Err(e) => s.error.set(Some(e)),
        }
    });
}

fn toggle(s: &Setters, state: State, vm: Vm) {
    state.busy.update(|b| b.push(vm.name.clone()));
    let s = s.clone();
    std::thread::spawn(move || {
        let result = if vm.running {
            host::stop_vm(&vm.name)
        } else {
            host::start_vm(&vm.name)
        };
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

fn main() -> Result<(), aluminium::AluError> {
    // The menu bar is built outside the window, before any setter exists, so
    // its Refresh item reaches the window through a shared slot.
    let slot: std::rc::Rc<std::cell::RefCell<Option<(Setters, State)>>> = Default::default();
    let menu_slot = slot.clone();
    App::new()
        .menu_bar(move || {
            let slot = menu_slot.clone();
            MenuBar::new()
                .menu(
                    Menu::new("Appliance Companion")
                        .item(MenuItem::role(MenuRole::About))
                        .separator()
                        .item(MenuItem::role(MenuRole::Hide))
                        .item(MenuItem::role(MenuRole::Quit)),
                )
                .menu(Menu::new("View").item(
                    MenuItem::new("Refresh", move || {
                        if let Some((s, state)) = slot.borrow().as_ref() {
                            state.refreshing.set(true);
                            refresh(s)
                        }
                    })
                    .shortcut(Shortcut::primary('r')),
                ))
        })
        .window(
            Window::new("Appliance", move || {
                let state = State::new();
                let setters = state.setters();
                *slot.borrow_mut() = Some((setters.clone(), state));
                let periodic = setters.clone();
                interval(5000, move || refresh(&periodic)).detach();
                refresh(&setters);
                ui(state, setters)
            })
            .size(560.0, 560.0)
            .min_size(420.0, 380.0),
        )
        .run()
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
                    Text::dynamic(move || {
                        if state.refreshing.get() {
                            "Refreshing…".into()
                        } else {
                            format!("Refreshed ×{}", state.refreshes.get())
                        }
                    })
                    .text_style(TextRole::Footnote)
                    .color(ColorToken::SecondaryLabel),
                )
                .child(Button::new("Refresh").on_click(move || {
                    state.refreshing.set(true);
                    refresh(&refresh_setters)
                })),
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
        .child(Text::new("Clusters").text_style(TextRole::Headline))
        .child(cluster_list(state))
        .into()
}

/// Machines: the design-system `List` (WS-10A). Its row builder gets a `&Vm`
/// snapshot; the accessory button looks the VM up again by key when clicked.
fn vm_list(state: State, setters: Setters) -> View {
    List::new(
        move || state.vms.get(),
        |vm: &Vm| vm.name.clone(),
        move |vm: &Vm| {
            let name = vm.name.clone();
            let busy = state.busy.with(|b| b.contains(&name));
            let setters = setters.clone();
            let label = if busy {
                "Working…"
            } else if vm.running {
                "Stop"
            } else {
                "Start"
            };
            ListRow::new(vm.name.clone())
                .subtitle(status_line(vm))
                .icon(if vm.running { "play.circle" } else { "stop.circle" })
                .accessory(
                    Button::new(label)
                        .enabled(!busy)
                        .on_click(move || {
                            let Some(vm) = state
                                .vms
                                .with(|vms| vms.iter().find(|v| v.name == name).cloned())
                            else {
                                return;
                            };
                            confirm_toggle(&setters, state, vm)
                        }),
                )
        },
    )
    .label("Machines")
    .selection(state.selected)
    .empty(|| EmptyState::new("No machines").message("Create one with `appliance vm create`."))
    .into()
}

fn confirm_toggle(setters: &Setters, state: State, vm: Vm) {
    if !vm.running {
        return toggle(setters, state, vm);
    }
    let setters = setters.clone();
    let target = vm.clone();
    show_alert(
        AlertOptions::new(format!("Stop “{}”?", vm.name))
            .message("Running apps and agent sessions in this machine will stop.")
            .style(AlertStyle::Warning)
            .button(AlertButton::new("Stop").role(ButtonRole::Destructive))
            .button(AlertButton::new("Cancel").role(ButtonRole::Cancel)),
        move |choice| {
            if choice == Some(0) {
                toggle(&setters, state, target)
            }
        },
    );
}

fn status_line(v: &Vm) -> String {
    let state = if !v.running {
        "Stopped".to_string()
    } else if let Some(p) = &v.phase {
        format!("Starting — {p}")
    } else if v.cluster_ready {
        "Running · cluster ready".into()
    } else {
        "Running".into()
    };
    let kind = if v.dev { "Dev Machine" } else { "Runtime" };
    format!("{state} · {kind} · :{} / api :{}", v.host_port, v.api_port)
}

/// Clusters: `list_keyed_with` (WS-3A2) — each row gets a `Memo<Cluster>`.
fn cluster_list(state: State) -> View {
    list_keyed_with(
        move || state.clusters.get(),
        |c: &Cluster| c.id.clone(),
        |c: Memo<Cluster>| {
            HStack::new()
                .align(Align::Center)
                .child(Text::dynamic(move || c.with(|c| c.id.clone())).bold())
                .child(
                    Text::dynamic(move || c.with(|c| c.api_url.clone()))
                        .text_style(TextRole::Footnote)
                        .font_family(FontFamily::Mono)
                        .color(ColorToken::SecondaryLabel)
                        .grow(),
                )
                .child(
                    Text::dynamic(move || {
                        c.with(|c| {
                            let reach = match c.reachable {
                                Some(true) => "reachable",
                                Some(false) => "unreachable",
                                None => "…",
                            };
                            if c.active {
                                format!("active · {reach}")
                            } else {
                                reach.into()
                            }
                        })
                    })
                    .text_style(TextRole::Footnote),
                )
                .into()
        },
    )
}
