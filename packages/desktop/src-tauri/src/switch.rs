//! The way from this app to the other desktop app of its package. The package
//! asks the user and does the switch. This app only says what would be cut off.

use std::sync::Mutex;

/// Work that can stop in the middle when this app ends. What runs in a VM goes on.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Work {
    Deploy,
    SandboxStart,
    SandboxDelete,
    ClusterChange,
    Install,
    AppStart,
    AppChange,
    Package,
    SignIn,
}

static UNDER_WAY: Mutex<Vec<Work>> = Mutex::new(Vec::new());

fn under_way() -> std::sync::MutexGuard<'static, Vec<Work>> {
    UNDER_WAY.lock().unwrap_or_else(|error| error.into_inner())
}

/// The work is under way until this is dropped, however it ends.
#[must_use]
pub struct UnderWay(Work);

impl Work {
    pub fn begin(self) -> UnderWay {
        under_way().push(self);
        UnderWay(self)
    }
}

impl Drop for UnderWay {
    fn drop(&mut self) {
        let mut all = under_way();
        if let Some(index) = all.iter().position(|work| *work == self.0) {
            all.swap_remove(index);
        }
    }
}

/// Tauri refuses all commands of a page from elsewhere. The windows of apps show
/// such pages, so a command that is only for the console refuses them too.
#[cfg_attr(windows, allow(dead_code))]
pub fn main_window<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) -> Result<(), String> {
    match window.label() {
        "main" => Ok(()),
        _ => Err("only for the main window".into()),
    }
}

#[cfg(all(target_os = "macos", any(feature = "inside", test)))]
mod command {
    use super::*;
    use crate::start;

    #[derive(serde::Serialize)]
    pub struct SwitchState {
        /// There is no other desktop app to switch to on an old macOS.
        offered: bool,
        work: Vec<Work>,
    }

    #[tauri::command]
    pub fn desktop_switch_state<R: tauri::Runtime>(
        window: tauri::WebviewWindow<R>,
    ) -> Result<SwitchState, String> {
        main_window(&window)?;
        let mut work = under_way().clone();
        work.sort_by_key(|work| *work as u8);
        work.dedup();
        Ok(SwitchState {
            offered: start::other_desktop_runs_here(),
            work,
        })
    }

    /// Asks the package for the switch. That asks the user, and changes nothing before.
    #[tauri::command]
    pub fn desktop_switch_ask<R: tauri::Runtime>(
        window: tauri::WebviewWindow<R>,
    ) -> Result<(), String> {
        main_window(&window)?;
        if !start::other_desktop_runs_here() {
            return Err("there is no other desktop app for this macOS".into());
        }
        start::ask_starter()
    }
}

#[cfg(all(target_os = "macos", any(feature = "inside", test)))]
pub use command::*;

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use tauri::ipc::{CallbackFn, InvokeBody};
    use tauri::test::{get_ipc_response, mock_builder, mock_context, noop_assets, INVOKE_KEY};
    use tauri::webview::InvokeRequest;

    #[test]
    fn work_counts_until_each_piece_ends() {
        let first = Work::ClusterChange.begin();
        let second = Work::ClusterChange.begin();
        drop(first);
        assert!(under_way().contains(&Work::ClusterChange));
        let failed = std::thread::spawn(move || {
            let _second = second;
            panic!("on purpose");
        });
        assert!(failed.join().is_err());
        assert!(!under_way().contains(&Work::ClusterChange));
    }

    #[test]
    fn only_the_own_page_in_the_main_window_can_ask() {
        let _work = [Work::Install.begin(), Work::Install.begin()];
        let app = mock_builder()
            .invoke_handler(tauri::generate_handler![
                desktop_switch_state,
                desktop_switch_ask
            ])
            .build(mock_context(noop_assets()))
            .unwrap();
        let call = |label: &str, url: &str, cmd: &str| {
            use tauri::Manager;
            let window = app.get_webview_window(label).unwrap_or_else(|| {
                tauri::WebviewWindowBuilder::new(&app, label, Default::default())
                    .build()
                    .unwrap()
            });
            get_ipc_response(
                &window,
                InvokeRequest {
                    cmd: cmd.into(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: url.parse().unwrap(),
                    body: InvokeBody::default(),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.to_string(),
                },
            )
            .map(|body| body.deserialize::<serde_json::Value>().unwrap())
            .map_err(|error| error.to_string())
        };
        let own = "tauri://localhost";
        let state = call("main", own, "desktop_switch_state").unwrap();
        assert!(state["offered"].is_boolean());
        let work = state["work"].as_array().unwrap();
        assert_eq!(work.iter().filter(|work| *work == "install").count(), 1);

        for cmd in ["desktop_switch_state", "desktop_switch_ask"] {
            let other_window = call("app-notes", own, cmd).unwrap_err();
            assert!(other_window.contains("main window"), "{other_window}");
            let elsewhere = call("main", "http://127.0.0.1:18080", cmd).unwrap_err();
            assert!(elsewhere.contains("not allowed"), "{elsewhere}");
        }
        // This test is in no package, and its parent is not the program of one.
        let nobody = call("main", own, "desktop_switch_ask").unwrap_err();
        assert!(!nobody.contains("main window"), "{nobody}");
    }
}
