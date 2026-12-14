//! What Aluminium (wave4-done) has no API for yet, done directly in AppKit.
//!
//! - An accessory (menu-bar) app is never activated by Aluminium
//!   (`activate_for_first_window` skips non-Regular apps), so a window it
//!   opens from the status menu comes up behind the frontmost app, inactive.
//! - There is no way to bring an already-open window to the front:
//!   `WindowHandle` has `close` and `set_title`, but no `focus`/`show`.
//! - Window frames are autosaved as `NSWindow Frame aluminium-window-<n>`,
//!   `n` being the order windows were opened in, and restored over
//!   `Window::size`. In a menu-bar app the order varies, so one window
//!   comes up in another's frame (a 380×150 confirm at the Console's
//!   760×460). Until frames are keyed by window identity, forget them all
//!   at launch.
//!
//! All main-thread only; Aluminium calls our menu handlers there.

#[cfg(target_os = "macos")]
pub fn activate() {
    if std::env::var_os("COMPANION_NO_ACTIVATE").is_some() {
        return;
    }
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        return;
    };
    #[allow(deprecated)]
    objc2_app_kit::NSApplication::sharedApplication(mtm).activateIgnoringOtherApps(true);
}

/// Remove every autosaved `aluminium-window-<n>` frame from the app's
/// defaults domain. Returns how many were removed.
#[cfg(target_os = "macos")]
pub fn forget_window_frames() -> usize {
    use objc2_foundation::NSUserDefaults;
    let defaults = NSUserDefaults::standardUserDefaults();
    let keys = defaults.dictionaryRepresentation().allKeys();
    let mut removed = 0;
    for key in keys.iter() {
        if key.to_string().starts_with("NSWindow Frame aluminium-window-") {
            defaults.removeObjectForKey(&key);
            removed += 1;
        }
    }
    removed
}

/// Bring the app's window titled `title` to the front. Returns whether one
/// was found.
#[cfg(target_os = "macos")]
pub fn raise_window(title: &str) -> bool {
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        return false;
    };
    let app = objc2_app_kit::NSApplication::sharedApplication(mtm);
    for w in app.windows().iter() {
        if w.title().to_string() == title {
            w.makeKeyAndOrderFront(None);
            return true;
        }
    }
    false
}

#[cfg(not(target_os = "macos"))]
pub fn activate() {}
#[cfg(not(target_os = "macos"))]
pub fn forget_window_frames() -> usize {
    0
}
#[cfg(not(target_os = "macos"))]
pub fn raise_window(_title: &str) -> bool {
    false
}
