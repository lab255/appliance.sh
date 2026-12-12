//! Appliance companion — wave-2 Aluminium spike.
//!
//! A native window that lists this machine's microVMs and cluster profiles,
//! starts/stops VMs, and refreshes in the background. Purpose: find API
//! friction early (see README.md), not ship.
//!
//! Threading: all host work runs on std threads and reports over an mpsc
//! channel. At wave2-done no native backend installs a waker, so
//! `UiHandle::run_on_ui` posts are never drained on macOS; the UI thread
//! instead polls the channel from an `interval`. Set
//! `COMPANION_USE_UI_HANDLE=1` to route results through `UiHandle` instead
//! and observe the stall.

mod host;

use aluminium::prelude::*;
use aluminium::{ui_handle, UiHandle};
use host::{Cluster, Vm};
use std::cell::RefCell;
use std::rc::Rc;
use std::sync::mpsc::{channel, Receiver, Sender};

enum Msg {
    Vms(Result<Vec<Vm>, String>),
    Clusters(Result<Vec<Cluster>, String>),
    ActionDone { vm: String, result: Result<(), String> },
}

#[derive(Clone, Copy)]
struct State {
    vms: Signal<Vec<Vm>>,
    clusters: Signal<Vec<Cluster>>,
    error: Signal<Option<String>>,
    busy: Signal<Vec<String>>,
    refreshing: Signal<bool>,
    refreshes: Signal<u64>,
}

impl State {
    fn apply(&self, msg: Msg) {
        match msg {
            Msg::Vms(Ok(v)) => {
                if self.vms.get() != v {
                    self.vms.set(v)
                }
                self.refreshing.set(false);
                self.refreshes.update(|n| *n += 1);
            }
            Msg::Vms(Err(e)) => {
                self.error.set(Some(e));
                self.refreshing.set(false);
            }
            Msg::Clusters(Ok(c)) => {
                if self.clusters.get() != c {
                    self.clusters.set(c)
                }
            }
            Msg::Clusters(Err(e)) => self.error.set(Some(e)),
            Msg::ActionDone { vm, result } => {
                self.busy.update(|b| b.retain(|n| n != &vm));
                if let Err(e) = result {
                    self.error.set(Some(e));
                }
            }
        }
    }
}

/// Where worker results go: an mpsc channel polled by the UI, or UiHandle.
#[derive(Clone)]
enum Sink {
    Channel(Sender<Msg>),
    Handle(UiHandle, State),
}

// State holds only Copy signal handles that must not cross threads; the
// Handle variant moves them into a `run_on_ui` closure that executes on the
// UI thread. This is exactly the ergonomics question the spike reports on.
unsafe impl Send for Sink {}

impl Sink {
    fn send(&self, msg: Msg) {
        match self {
            Sink::Channel(tx) => {
                let _ = tx.send(msg);
            }
            Sink::Handle(h, state) => {
                let state = SendState(*state);
                let msg = SendMsg(msg);
                let _ = h.run_on_ui(move || {
                    let (state, msg) = (state, msg);
                    state.0.apply(msg.0)
                });
            }
        }
    }
}
struct SendState(State);
unsafe impl Send for SendState {}
struct SendMsg(Msg);
unsafe impl Send for SendMsg {}

fn refresh(sink: &Sink) {
    let sink = sink.clone();
    std::thread::spawn(move || {
        sink.send(Msg::Vms(host::list_vms()));
        let clusters = host::list_clusters().map(|cs| {
            cs.into_iter()
                .map(|mut c| {
                    c.reachable = Some(host::probe(&c.api_url));
                    c
                })
                .collect()
        });
        sink.send(Msg::Clusters(clusters));
    });
}

fn toggle(sink: &Sink, state: State, vm: Vm) {
    state.busy.update(|b| b.push(vm.name.clone()));
    let sink = sink.clone();
    std::thread::spawn(move || {
        let result = if vm.running {
            host::stop_vm(&vm.name)
        } else {
            host::start_vm(&vm.name)
        };
        sink.send(Msg::ActionDone { vm: vm.name.clone(), result });
        sink.send(Msg::Vms(host::list_vms()));
    });
}

fn main() -> Result<(), aluminium::AluError> {
    // One sink + receiver per process; the window builder captures them.
    let (tx, rx) = channel::<Msg>();
    let rx: Rc<RefCell<Option<Receiver<Msg>>>> = Rc::new(RefCell::new(Some(rx)));
    let sink_slot: Rc<RefCell<Option<Sink>>> = Rc::new(RefCell::new(None));
    let use_handle = std::env::var_os("COMPANION_USE_UI_HANDLE").is_some();

    let refresh_from_menu = sink_slot.clone();
    App::new()
        .menu_bar(move || {
            let slot = refresh_from_menu.clone();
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
                        if let Some(s) = slot.borrow().as_ref() {
                            refresh(s)
                        }
                    })
                    .shortcut(Shortcut::primary('r')),
                ))
        })
        .window(
            Window::new("Appliance", move || {
                let state = State {
                    vms: signal(Vec::new()),
                    clusters: signal(Vec::new()),
                    error: signal(None),
                    busy: signal(Vec::new()),
                    refreshing: signal(true),
                    refreshes: signal(0),
                };
                let sink = if use_handle {
                    Sink::Handle(ui_handle().expect("ui handle inside window build"), state)
                } else {
                    Sink::Channel(tx.clone())
                };
                *sink_slot.borrow_mut() = Some(sink.clone());

                if let Some(rx) = rx.borrow_mut().take() {
                    interval(150, move || {
                        while let Ok(msg) = rx.try_recv() {
                            state.apply(msg);
                        }
                    })
                    .detach();
                }
                let periodic = sink.clone();
                interval(5000, move || refresh(&periodic)).detach();
                refresh(&sink);

                ui(state, sink)
            })
            .size(560.0, 520.0)
            .min_size(420.0, 360.0),
        )
        .run()
}

fn ui(state: State, sink: Sink) -> View {
    let refresh_sink = sink.clone();
    Column::new()
        .padding(20.0)
        .gap(14.0)
        .grow()
        .child(
            Row::new()
                .gap(8.0)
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
                    refresh(&refresh_sink)
                })),
        )
        .child(show(
            move || state.error.get().is_some(),
            move || Row::new()
                .gap(8.0)
                .align(Align::Center)
                .child(
                    Text::dynamic(move || state.error.get().unwrap_or_default())
                        .color(ColorToken::Danger)
                        .grow(),
                )
                .child(Button::new("Dismiss").on_click(move || state.error.set(None)))
                .into(),
        ))
        .child(Text::new("Machines").text_style(TextRole::Headline))
        .child(vm_list(state, sink))
        .child(Divider::new())
        .child(Text::new("Clusters").text_style(TextRole::Headline))
        .child(cluster_list(state))
        .into()
}

fn vm_list(state: State, sink: Sink) -> View {
    list_keyed(
        move || state.vms.get(),
        |vm: &Vm| vm.name.clone(),
        move |_, vm| {
            // Keyed rows keep their subtree while the key is stable, so every
            // field that can change must be re-read by key, not taken from `vm`.
            let name = vm.name.clone();
            let live = move || {
                state
                    .vms
                    .with(|vms| vms.iter().find(|v| v.name == name).cloned())
            };
            let (l1, l2, l3, l4) = (live.clone(), live.clone(), live.clone(), live.clone());
            let busy_name = vm.name.clone();
            let busy = move || state.busy.with(|b| b.contains(&busy_name));
            let busy2 = busy.clone();
            let sink = sink.clone();
            Row::new()
                .gap(10.0)
                .align(Align::Center)
                .child(
                    Column::new()
                        .gap(2.0)
                        .grow()
                        .child(Text::new(vm.name.clone()).text_style(TextRole::Body).bold())
                        .child(
                            Text::dynamic(move || {
                                l1().map(|v| status_line(&v)).unwrap_or_default()
                            })
                            .text_style(TextRole::Footnote)
                            .color(ColorToken::SecondaryLabel),
                        ),
                )
                .child(
                    Button::dynamic(move || {
                        if busy() {
                            "Working…".into()
                        } else if l2().is_some_and(|v| v.running) {
                            "Stop".into()
                        } else {
                            "Start".into()
                        }
                    })
                    .enabled(move || !busy2() && l3().is_some())
                    .on_click(move || {
                        let Some(vm) = l4() else { return };
                        if vm.running {
                            let sink = sink.clone();
                            let target = vm.clone();
                            show_alert(
                                AlertOptions::new(format!("Stop “{}”?", vm.name))
                                    .message("Running apps and agent sessions in this machine will stop.")
                                    .style(AlertStyle::Warning)
                                    .button(AlertButton::new("Stop").role(ButtonRole::Destructive))
                                    .button(AlertButton::new("Cancel").role(ButtonRole::Cancel)),
                                move |choice| {
                                    if choice == Some(0) {
                                        toggle(&sink, state, target)
                                    }
                                },
                            );
                        } else {
                            toggle(&sink, state, vm)
                        }
                    }),
                )
                .into()
        },
    )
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

fn cluster_list(state: State) -> View {
    list_keyed(
        move || state.clusters.get(),
        |c: &Cluster| c.id.clone(),
        move |_, c| {
            let id = c.id.clone();
            let live = move || state.clusters.with(|cs| cs.iter().find(|x| x.id == id).cloned());
            Row::new()
                .gap(10.0)
                .align(Align::Center)
                .child(Text::new(c.id.clone()).text_style(TextRole::Body).bold())
                .child(
                    Text::new(c.api_url.clone())
                        .text_style(TextRole::Footnote)
                        .font_family(FontFamily::Mono)
                        .color(ColorToken::SecondaryLabel)
                        .grow(),
                )
                .child(
                    Text::dynamic(move || match live() {
                        Some(c) => {
                            let reach = match c.reachable {
                                Some(true) => "reachable",
                                Some(false) => "unreachable",
                                None => "…",
                            };
                            if c.active { format!("active · {reach}") } else { reach.into() }
                        }
                        None => String::new(),
                    })
                    .text_style(TextRole::Footnote),
                )
                .into()
        },
    )
}
