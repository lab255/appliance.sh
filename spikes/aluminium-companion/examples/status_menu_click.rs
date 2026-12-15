//! Status menu probe, Aluminium only (no companion code): does a click run
//! the item the user saw when the menu changes between the click and its
//! action?
//!
//! `cargo run --example status_menu_click`, open "Probe" in the menu bar and
//! click its item. The title is a counter that changes every 100 ms; an open
//! menu must keep the one it opened with, and the click must run it. Before
//! Aluminium e2b15389 the handler was 5 or 6 counts newer than the title.

use aluminium::prelude::*;

fn main() -> Result<(), aluminium::AluError> {
    let n = signal(0u32);
    App::new()
        .activation_policy(ActivationPolicy::Accessory)
        .quit_on_last_window_closed(false)
        .status_item(move || {
            let i = n.get();
            let item = MenuItem::new(format!("Item {i}"), move || println!("ran {i}"));
            StatusItem::new("Probe").menu(Menu::new("").item(item))
        })
        .on_start(move |_| interval(100, move || n.update(|n| *n += 1)).detach())
        .run()
}
