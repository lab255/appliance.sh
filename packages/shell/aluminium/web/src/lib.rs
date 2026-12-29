//! A browser backend for Aluminium.
//!
//! The core (signals, view tree, layout, focus rules) runs unchanged in
//! WebAssembly. The app itself is JavaScript: `host.js` passes its batches
//! of `Op`s in and hands it the core's `AppEvent`s, as the Node host does.
//! `dom.js` is the screen: it applies the core's `Mutation`s to the page
//! and sends back `Event`s.
//!
//! There is no wasm-bindgen: the seam is the imports below and the
//! `alu_*` exports, all JSON.
//!
//! Nothing here knows about Appliance; the crate is meant to move upstream.
#![cfg(target_arch = "wasm32")]

use aluminium_core::metrics::{ControlMetrics, DefaultMetrics, PlatformMetrics};
use aluminium_core::protocol::{
    Appearance, Capabilities, DateTime, Event, FontFamily, Mutation, SystemColor, TextMeasurer,
    TextStyle, WidgetKind,
};
use aluminium_core::runtime::tree::Op;
use aluminium_core::runtime::UiCore;
use aluminium_core::theme::{ColorToken, Platform};
use aluminium_core::{App, ControlSize, Rgba, Size};
use std::cell::RefCell;

#[link(wasm_import_module = "aluminium")]
extern "C" {
    fn apply(ptr: *const u8, len: usize);
    fn measure(
        ptr: *const u8,
        len: usize,
        size: f32,
        weight: u32,
        family: u32,
        max_width: f32,
        line_height: f32,
        out: *mut f32,
    );
    fn wake();
    /// One JSON batch of `AppEvent`s for the app.
    fn events(ptr: *const u8, len: usize);
    /// What this backend can do, as JSON, once: while the core is made.
    fn capable(ptr: *const u8, len: usize);
    fn log(ptr: *const u8, len: usize);
    /// Milliseconds since 1970, UTC.
    fn now() -> f64;
    /// Minutes to add to UTC for local time.
    fn offset() -> f64;
}

thread_local! {
    static CORE: RefCell<Option<UiCore>> = const { RefCell::new(None) };
}

/// Write a line to the browser console.
pub fn console(message: &str) {
    unsafe { log(message.as_ptr(), message.len()) }
}

struct DomMeasurer;

impl TextMeasurer for DomMeasurer {
    fn measure(&self, text: &str, style: &TextStyle, max_width: Option<f32>) -> Size {
        let mut out = [0.0f32; 2];
        let family = match style.family {
            FontFamily::Mono => 1,
            _ => 0,
        };
        unsafe {
            measure(
                text.as_ptr(),
                text.len(),
                style.size,
                u32::from(style.weight.0),
                family,
                max_width.unwrap_or(-1.0),
                style.line_height.unwrap_or(1.0),
                out.as_mut_ptr(),
            )
        }
        Size::new(out[0], out[1])
    }

    fn supports_family(&self, family: FontFamily) -> bool {
        !matches!(family, FontFamily::Named(_))
    }
}

struct DomMetrics {
    platform: Platform,
    body_size: f32,
}

impl PlatformMetrics for DomMetrics {
    fn control_metrics(&self, kind: WidgetKind, size: ControlSize) -> ControlMetrics {
        DefaultMetrics.control_metrics(kind, size)
    }
    fn body_font(&self) -> TextStyle {
        let mut font = DefaultMetrics.body_font();
        font.size = self.body_size;
        font
    }
    fn system_color(&self, color: SystemColor, appearance: Appearance) -> Rgba {
        DefaultMetrics.system_color(color, appearance)
    }
    fn platform(&self) -> Platform {
        self.platform
    }
    fn local_now(&self) -> DateTime {
        let seconds = unsafe { now() / 1000.0 + offset() * 60.0 };
        DateTime::from_unix_seconds(seconds as i64).unwrap_or(DateTime::UNIX_EPOCH)
    }
}

/// What `dom.js` implements. Everything left `false` is composed by the core
/// from these (toolbars, split views, icons), or reported as missing.
fn capabilities() -> Capabilities {
    let mut c = Capabilities::default();
    c.window_appearance_reports = true;
    c.window_appearance_override = true;
    c.surface_corner_radius = true;
    c.surface_alpha = true;
    c.surface_pointer = true;
    c.timers = true;
    c.sibling_order = true;
    c.hidden = true;
    c.accessibility = true;
    c.focus = true;
    c.key_events = true;
    c.key_equivalents = true;
    c.button_roles = true;
    c.button_styles = true;
    c.tooltips = true;
    c.alerts = true;
    c.in_window_alerts = true;
    c.text_truncation = true;
    c.selectable_text = true;
    c.pointer_events = true;
    c.cursors = true;
    c.surface_shadow = true;
    c.surface_opacity = true;
    c.surface_corner_radii = true;
    c.shapes = true;
    c.font_weights = true;
    c.line_height = true;
    c.web_view = true;
    c.log_view = true;
    c.clipboard_write = true;
    c.open_url = true;
    c.surface_button_roles = true;
    c.surface_key_equivalents = true;
    c.surface_accessibility_state = true;
    c.announcements = true;
    c.modal_surfaces = true;
    c.borderless_text = true;
    c.slider_step = true;
    c
}

fn send(batch: &[Mutation]) {
    if batch.is_empty() {
        return;
    }
    match serde_json::to_vec(batch) {
        Ok(json) => unsafe { apply(json.as_ptr(), json.len()) },
        Err(e) => console(&format!("aluminium web: a batch did not encode: {e}")),
    }
}

/// Make the core. Ops may be applied from here on; nothing shows until
/// `alu_run`. `platform` is what `dom.js` detected: 0 macOS, 1 Windows,
/// else Linux. It decides ⌘ or Ctrl, button order and the like. `body_size` is
/// what `dom.js` draws text at that has no size of its own, and `sidebar` the
/// background of one as 0xRRGGBB, which the theme has no system colour for.
#[no_mangle]
pub extern "C" fn alu_create(platform: u32, body_size: f32, sidebar: u32) {
    std::panic::set_hook(Box::new(|info| console(&format!("aluminium web: {info}"))));
    let platform = match platform {
        0 => Platform::MacOS,
        1 => Platform::Windows,
        _ => Platform::Linux,
    };
    let [_, r, g, b] = sidebar.to_be_bytes();
    let core = UiCore::new(App::new().map_theme(move |mut theme| {
        // The accent is for focus too, so one that is right for text on it may not be for that.
        theme.components.badge.rest.background =
            Some(SystemColor::SelectedContentBackground.into());
        theme.with_color(ColorToken::SidebarBackground, Rgba::rgb(r, g, b))
    }));
    let capabilities = capabilities();
    match serde_json::to_vec(&capabilities) {
        Ok(json) => unsafe { capable(json.as_ptr(), json.len()) },
        Err(e) => console(&format!(
            "aluminium web: the capabilities did not encode: {e}"
        )),
    }
    core.set_capabilities(capabilities);
    core.set_measurer(DomMeasurer);
    core.set_metrics(DomMetrics {
        platform,
        body_size,
    });
    core.set_keyboard_platform(platform);
    core.set_waker(|| unsafe { wake() });
    // The page queues these: a sink must not call back into the core.
    core.set_app_event_sink(|batch| match serde_json::to_vec(&batch) {
        Ok(json) => unsafe { events(json.as_ptr(), json.len()) },
        Err(e) => console(&format!("aluminium web: app events did not encode: {e}")),
    });
    CORE.with(|slot| *slot.borrow_mut() = Some(core));
}

/// Show what has been applied so far.
#[no_mangle]
pub extern "C" fn alu_run() {
    with_core(|core| send(&core.init()));
}

/// Apply one JSON batch of `Op`s from the app.
///
/// # Safety
/// `ptr` and `len` must come from one `alu_alloc` call, filled by the caller.
#[no_mangle]
pub unsafe extern "C" fn alu_ops(ptr: *mut u8, len: usize, running: u32) {
    let json = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let ops: Vec<Op> = match serde_json::from_slice(&json) {
        Ok(ops) => ops,
        Err(e) => return console(&format!("aluminium web: ops did not decode: {e}")),
    };
    with_core(|core| {
        if let Err(e) = core.apply_ops(&ops) {
            console(&format!("aluminium web: the core refused an op: {e}"));
        }
        if running != 0 {
            send(&core.flush());
        }
    });
}

fn with_core(f: impl FnOnce(&UiCore)) {
    CORE.with(|slot| {
        if let Some(core) = slot.borrow().as_ref() {
            f(core);
        }
    });
}

/// Memory for `dom.js` to write an event into; `alu_event` frees it.
#[no_mangle]
pub extern "C" fn alu_alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()).cast()
}

/// # Safety
/// `ptr` and `len` must come from one `alu_alloc` call.
#[no_mangle]
pub unsafe extern "C" fn alu_free(ptr: *mut u8, len: usize) {
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
}

/// Handle one JSON `Event`. Returns 1 if it was a key the app consumed.
///
/// # Safety
/// `ptr` and `len` must come from one `alu_alloc` call, filled by the caller.
#[no_mangle]
pub unsafe extern "C" fn alu_event(ptr: *mut u8, len: usize) -> u32 {
    let json = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let event: Event = match serde_json::from_slice(&json) {
        Ok(event) => event,
        Err(e) => {
            console(&format!("aluminium web: unknown event: {e}"));
            return 0;
        }
    };
    CORE.with(|slot| {
        let core = slot.borrow();
        let Some(core) = core.as_ref() else { return 0 };
        let batch = core.handle_event(event);
        let consumed = core.key_consumed();
        send(&batch);
        consumed as u32
    })
}
