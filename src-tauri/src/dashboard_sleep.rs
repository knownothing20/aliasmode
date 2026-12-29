//! An untouched local roster can be rebuilt from the still-running sidecar.
//! Other screens keep their original WebView and its in-memory state.
use super::{show_window, TrayState};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering::*},
        Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Manager, WebviewWindow};

#[derive(Default)]
enum Phase {
    #[default]
    Present,
    Releasing {
        reopen: bool,
    },
    Sleeping,
    Opening,
}

#[derive(Default)]
struct State {
    phase: Phase,
    bounds: Option<(tauri::PhysicalSize<u32>, tauri::PhysicalPosition<i32>, bool)>,
}

pub(crate) struct DashboardSleep {
    port: u16,
    data_dir: PathBuf,
    safe_epoch: AtomicU64,
    pub(super) quitting: AtomicBool,
    state: Mutex<State>,
}

impl DashboardSleep {
    pub(crate) fn new(port: u16, data_dir: PathBuf) -> Self {
        Self {
            port,
            data_dir,
            safe_epoch: AtomicU64::new(0),
            quitting: AtomicBool::new(false),
            state: Mutex::default(),
        }
    }
}

fn still_hidden(window: &WebviewWindow, epoch: u64) -> bool {
    let tray = window.state::<TrayState>();
    tray.available()
        && epoch != 0
        && tray.visibility_epoch.load(Acquire) == epoch
        && !window.is_visible().unwrap_or(true)
}

// Read a boolean only, before WebView2 suspension. No response means no teardown.
pub(super) fn check_restorable(window: &WebviewWindow, epoch: u64) {
    let window = window.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(3)).await;
        if !still_hidden(&window, epoch) {
            return;
        }
        let app = window.app_handle().clone();
        let _ = window.eval_with_callback(
            r#"document.hidden && location.pathname === '/' &&
                !!document.querySelector('.app[data-tray-restorable="yes"]') &&
                !document.querySelector('[data-tray-draft]') &&
                !Array.from(document.querySelectorAll('dialog[open], [role="dialog"], .modal, .overlay, [contenteditable="true"], textarea'))
                  .some(el => el.getClientRects().length || el.value || el.isContentEditable && el.textContent)"#,
            move |result| {
                if result == "true" && app.state::<TrayState>().visibility_epoch.load(Acquire) == epoch {
                    app.state::<DashboardSleep>().safe_epoch.store(epoch, Release);
                }
            },
        );
    });
}

// A matching idle acknowledgement comes from the owned sidecar. Recheck the
// generation on the UI thread so a quick restore always wins over an old ack.
pub(crate) fn release_idle_dashboard(app: &AppHandle, epoch: u64) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(dash) = handle.try_state::<DashboardSleep>() else {
            return;
        };
        if dash.quitting.load(Acquire) || dash.safe_epoch.load(Acquire) != epoch {
            return;
        }
        let Some(window) = handle.get_webview_window("main") else {
            return;
        };
        if !still_hidden(&window, epoch) {
            return;
        }
        let bounds = window
            .inner_size()
            .ok()
            .zip(window.outer_position().ok())
            .map(|(s, p)| (s, p, window.is_maximized().unwrap_or(false)));
        {
            let mut state = dash.state.lock().unwrap();
            if !matches!(state.phase, Phase::Present) {
                return;
            }
            state.bounds = bounds;
            state.phase = Phase::Releasing { reopen: false };
        }
        if window.destroy().is_err() {
            dash.state.lock().unwrap().phase = Phase::Present;
        }
    });
}

// Tauri requests exit when the last native window disappears. Only intercept
// that implicit request for our own release, never an explicit Quit or restart.
pub(crate) fn did_release(app: &AppHandle) -> bool {
    let Some(dash) = app.try_state::<DashboardSleep>() else {
        return false;
    };
    let reopen = {
        let mut state = dash.state.lock().unwrap();
        let Phase::Releasing { reopen } = state.phase else {
            return false;
        };
        state.phase = Phase::Sleeping;
        reopen
    };
    if reopen {
        wake(app);
    }
    true
}

pub(super) fn wake(app: &AppHandle) -> bool {
    let Some(dash) = app.try_state::<DashboardSleep>() else {
        return false;
    };
    if dash.quitting.load(Acquire) {
        return true;
    }
    let bounds = {
        let mut state = dash.state.lock().unwrap();
        match &mut state.phase {
            Phase::Present => return false,
            Phase::Releasing { reopen } => {
                *reopen = true;
                return true;
            }
            Phase::Opening => return true,
            Phase::Sleeping => state.phase = Phase::Opening,
        }
        state.bounds
    };
    // WebView2 creation must not block the Windows event loop.
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let dash = app.state::<DashboardSleep>();
        if dash.quitting.load(Acquire) {
            return;
        }
        match crate::build_dashboard(&app, dash.port, dash.data_dir.clone(), true) {
            Ok(window) => {
                if let Some((size, pos, maximized)) = bounds {
                    if maximized {
                        let _ = window.maximize();
                    } else if app
                        .monitor_from_point(pos.x as f64, pos.y as f64)
                        .ok()
                        .flatten()
                        .is_some()
                    {
                        let _ = window.set_size(size);
                        let _ = window.set_position(pos);
                    }
                }
                if !dash.quitting.load(Acquire) {
                    show_window(&window);
                }
                dash.state.lock().unwrap().phase = Phase::Present;
            }
            Err(error) => {
                eprintln!("AliasMode could not restore the dashboard: {error}");
                dash.state.lock().unwrap().phase = Phase::Sleeping;
            }
        }
    });
    true
}
