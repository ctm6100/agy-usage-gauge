use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use tauri::Manager;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PinMode {
    Antigravity,
    All,
}

impl PinMode {
    fn from_str(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "antigravity" => Some(Self::Antigravity),
            "all" => Some(Self::All),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Antigravity => "antigravity",
            Self::All => "all",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct WindowAnchorState {
    expanded: bool,
    expand_upward: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct RectI32 {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

fn compute_widget_rect(
    current: RectI32,
    new_w: i32,
    new_h: i32,
    work_area: RectI32,
    prev_anchor: WindowAnchorState,
    is_expanded: bool,
) -> (RectI32, WindowAnchorState) {
    let (raw_y, next_anchor) = if !prev_anchor.expanded && is_expanded {
        let overflows_bottom = current.y + new_h > work_area.y + work_area.h;
        let in_bottom_half = current.y + current.h / 2 > work_area.y + work_area.h / 2;
        let expand_upward = overflows_bottom || in_bottom_half;
        let y = if expand_upward {
            (current.y + current.h) - new_h
        } else {
            current.y
        };
        (
            y,
            WindowAnchorState {
                expanded: true,
                expand_upward,
            },
        )
    } else if prev_anchor.expanded && is_expanded {
        let y = if prev_anchor.expand_upward {
            (current.y + current.h) - new_h
        } else {
            current.y
        };
        (y, prev_anchor)
    } else if prev_anchor.expanded && !is_expanded {
        let y = if prev_anchor.expand_upward {
            (current.y + current.h) - new_h
        } else {
            current.y
        };
        (
            y,
            WindowAnchorState {
                expanded: false,
                expand_upward: false,
            },
        )
    } else {
        (current.y, prev_anchor)
    };

    let raw_x = current.x + (current.w - new_w) / 2;
    let max_x = work_area.x + (work_area.w - new_w).max(0);
    let max_y = work_area.y + (work_area.h - new_h).max(0);

    let target = RectI32 {
        x: raw_x.clamp(work_area.x, max_x),
        y: raw_y.clamp(work_area.y, max_y),
        w: new_w,
        h: new_h,
    };

    (target, next_anchor)
}

struct AppState {
    data_dir: PathBuf,
    repo_root: Option<PathBuf>,
    pid_file: PathBuf,
    pin_mode: Arc<Mutex<PinMode>>,
    anchor: Mutex<WindowAnchorState>,
}

fn non_flag_value(value: &str) -> Option<PathBuf> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        None
    } else {
        Some(PathBuf::from(trimmed))
    }
}

fn resolve_data_dir() -> PathBuf {
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--data_dir" {
            if let Some(next) = args.next() {
                if let Some(path) = non_flag_value(&next) {
                    return path;
                }
            }
        } else if let Some(rest) = arg.strip_prefix("--data_dir=") {
            if let Some(path) = non_flag_value(rest) {
                return path;
            }
        }
    }

    if let Ok(val) = std::env::var("USAGE_GAUGE_DATA_DIR") {
        if !val.trim().is_empty() {
            return PathBuf::from(val.trim());
        }
    }

    if let Ok(val) = std::env::var("PLUGIN_DATA") {
        if !val.trim().is_empty() {
            return PathBuf::from(val.trim());
        }
    }

    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());

    PathBuf::from(home)
        .join(".gemini")
        .join("antigravity")
        .join("plugin_data")
        .join("agy-usage-gauge")
}

fn is_repo_root(dir: &Path) -> bool {
    dir.join("dist/src/cli/usage-gauge.js").exists() || dir.join("bin/usage-gauge").exists()
}

fn resolve_repo_root() -> Option<PathBuf> {
    if let Ok(val) = std::env::var("USAGE_GAUGE_REPO_ROOT") {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors() {
            if is_repo_root(ancestor) {
                return Some(ancestor.to_path_buf());
            }
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors() {
            if is_repo_root(ancestor) {
                return Some(ancestor.to_path_buf());
            }
        }
    }

    None
}

fn write_pid_file(pid_file: &Path) {
    if let Some(parent) = pid_file.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(pid_file, std::process::id().to_string());
}

fn cleanup_pid_file(pid_file: &Path) {
    if !pid_file.exists() {
        return;
    }
    let my_pid = std::process::id().to_string();
    match fs::read_to_string(pid_file) {
        Ok(contents) if contents.trim() == my_pid || contents.trim().is_empty() => {
            let _ = fs::remove_file(pid_file);
        }
        Ok(_) => {}
        Err(_) => {
            let _ = fs::remove_file(pid_file);
        }
    }
}

fn spawn_node_cli(
    cli_js: &Path,
    data_dir_arg: &str,
    extra_args: &[String],
) -> Result<std::process::Output, String> {
    let candidates = ["node", "/opt/homebrew/bin/node", "/usr/local/bin/node"];
    let mut last_err = None;

    for bin in candidates {
        let mut cmd = Command::new(bin);
        cmd.arg(cli_js).arg("--json").arg(data_dir_arg);
        for arg in extra_args {
            cmd.arg(arg);
        }
        match cmd.output() {
            Ok(output) => return Ok(output),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                last_err = Some(err);
            }
            Err(err) => return Err(format!("Failed to execute {bin}: {err}")),
        }
    }

    Err(format!(
        "Could not find Node.js binary: {}",
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "not found".to_string())
    ))
}

fn run_usage_cli(
    repo_root: &Path,
    data_dir: &Path,
    extra_args: &[String],
) -> Result<serde_json::Value, String> {
    let data_dir_arg = format!("--data_dir={}", data_dir.display());
    let cli_js = repo_root.join("dist/src/cli/usage-gauge.js");
    let bin_sh = repo_root.join("bin/usage-gauge");

    let output = if cli_js.exists() {
        spawn_node_cli(&cli_js, &data_dir_arg, extra_args)?
    } else if bin_sh.exists() {
        let mut cmd = Command::new(&bin_sh);
        cmd.arg("--json").arg(&data_dir_arg);
        for arg in extra_args {
            cmd.arg(arg);
        }
        cmd.output()
            .map_err(|e| format!("Failed to execute {}: {e}", bin_sh.display()))?
    } else {
        return Err(format!(
            "Usage Gauge CLI not found under {}. Run npm run build:server.",
            repo_root.display()
        ));
    };

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("Usage Gauge CLI exited with status {}", output.status)
        } else {
            stderr
        });
    }

    serde_json::from_slice::<serde_json::Value>(&output.stdout)
        .map_err(|e| format!("Failed to parse Usage Gauge JSON output: {e}"))
}

#[tauri::command]
async fn fetch_usage_payload(
    state: tauri::State<'_, AppState>,
    cached: Option<bool>,
) -> Result<serde_json::Value, String> {
    let repo_root = state
        .repo_root
        .clone()
        .ok_or_else(|| "Could not locate agy-usage-gauge repository root".to_string())?;
    let data_dir = state.data_dir.clone();
    let extra_args = if cached.unwrap_or(false) {
        vec!["--cached".to_string()]
    } else {
        Vec::new()
    };

    tauri::async_runtime::spawn_blocking(move || run_usage_cli(&repo_root, &data_dir, &extra_args))
        .await
        .map_err(|e| format!("Refresh task failed: {e}"))?
}

#[tauri::command]
async fn save_usage_config(
    state: tauri::State<'_, AppState>,
    patch: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let repo_root = state
        .repo_root
        .clone()
        .ok_or_else(|| "Could not locate agy-usage-gauge repository root".to_string())?;
    let data_dir = state.data_dir.clone();
    let serialized = serde_json::to_string(&patch).map_err(|e| e.to_string())?;
    let extra_args = vec![format!("--save-config={serialized}")];

    tauri::async_runtime::spawn_blocking(move || run_usage_cli(&repo_root, &data_dir, &extra_args))
        .await
        .map_err(|e| format!("Save config task failed: {e}"))?
}

#[tauri::command]
fn set_widget_size(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AppState>,
    width: f64,
    height: f64,
    expanded: Option<bool>,
) -> Result<(), String> {
    let is_expanded = expanded.unwrap_or(height > 80.0);
    let scale = window.scale_factor().unwrap_or(1.0);
    let new_w = (width * scale).round().max(1.0) as i32;
    let new_h = (height * scale).round().max(1.0) as i32;

    if let (Ok(cur_pos), Ok(cur_size), Ok(Some(monitor))) = (
        window.outer_position(),
        window.outer_size(),
        window.current_monitor(),
    ) {
        let current = RectI32 {
            x: cur_pos.x,
            y: cur_pos.y,
            w: cur_size.width as i32,
            h: cur_size.height as i32,
        };
        let wa = monitor.work_area();
        let work_area = RectI32 {
            x: wa.position.x,
            y: wa.position.y,
            w: wa.size.width as i32,
            h: wa.size.height as i32,
        };
        let mut anchor_guard = state.anchor.lock().unwrap_or_else(|e| e.into_inner());
        let (target, next_anchor) =
            compute_widget_rect(current, new_w, new_h, work_area, *anchor_guard, is_expanded);
        *anchor_guard = next_anchor;
        drop(anchor_guard);

        let phys_pos = tauri::PhysicalPosition::new(target.x, target.y);
        let phys_size = tauri::PhysicalSize::new(target.w as u32, target.h as u32);
        if target.h > current.h {
            let _ = window.set_position(phys_pos);
            window.set_size(phys_size).map_err(|e| e.to_string())?;
        } else {
            window.set_size(phys_size).map_err(|e| e.to_string())?;
            let _ = window.set_position(phys_pos);
        }
        return Ok(());
    }

    window
        .set_size(tauri::Size::Logical(tauri::LogicalSize { width, height }))
        .map_err(|e| e.to_string())
}

fn show_floating_window(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        if let Ok(ns_ptr) = window.ns_window() {
            unsafe {
                let ns_win = &*(ns_ptr as *const objc2_app_kit::NSWindow);
                ns_win.orderFrontRegardless();
            }
            return;
        }
    }
    let _ = window.show();
}

#[cfg(target_os = "macos")]
fn hide_floating_window(window: &tauri::WebviewWindow) {
    if let Ok(ns_ptr) = window.ns_window() {
        unsafe {
            let ns_win = &*(ns_ptr as *const objc2_app_kit::NSWindow);
            ns_win.orderOut(None);
        }
    }
}

#[cfg(target_os = "macos")]
fn is_antigravity_or_self_active() -> bool {
    let workspace = objc2_app_kit::NSWorkspace::sharedWorkspace();
    let Some(frontmost) = workspace.frontmostApplication() else {
        return false;
    };
    if frontmost.processIdentifier() == std::process::id() as i32 {
        return true;
    }
    if let Some(bundle_id) = frontmost.bundleIdentifier() {
        if bundle_id
            .to_string()
            .to_ascii_lowercase()
            .starts_with("com.google.antigravity")
        {
            return true;
        }
    }
    if let Some(name) = frontmost.localizedName() {
        if name.to_string().to_ascii_lowercase().contains("antigravity") {
            return true;
        }
    }
    false
}

#[cfg(target_os = "macos")]
fn apply_pin_visibility(app_handle: &tauri::AppHandle, pin_mode: PinMode) {
    let should_show = match pin_mode {
        PinMode::All => true,
        PinMode::Antigravity => is_antigravity_or_self_active(),
    };
    let handle = app_handle.clone();
    let _ = app_handle.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window("main") {
            if should_show {
                show_floating_window(&window);
            } else {
                hide_floating_window(&window);
            }
        }
    });
}

#[cfg(target_os = "macos")]
fn setup_antigravity_only_observer(app_handle: tauri::AppHandle, pin_mode: Arc<Mutex<PinMode>>) {
    use std::ptr::NonNull;
    use objc2_app_kit::{NSWorkspace, NSWorkspaceDidActivateApplicationNotification};
    use objc2_foundation::NSNotification;

    let workspace = NSWorkspace::sharedWorkspace();
    let center = workspace.notificationCenter();
    let block = block2::RcBlock::new(move |_notif: NonNull<NSNotification>| {
        let mode = *pin_mode.lock().unwrap_or_else(|e| e.into_inner());
        apply_pin_visibility(&app_handle, mode);
    });
    let observer = unsafe {
        center.addObserverForName_object_queue_usingBlock(
            Some(NSWorkspaceDidActivateApplicationNotification),
            None,
            None,
            &block,
        )
    };
    std::mem::forget(observer);
}

#[tauri::command]
fn set_pin_mode(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AppState>,
    mode: String,
) -> Result<String, String> {
    let next = PinMode::from_str(&mode)
        .ok_or_else(|| format!("Invalid pin mode '{mode}': expected 'antigravity' or 'all'"))?;
    *state.pin_mode.lock().unwrap_or_else(|e| e.into_inner()) = next;
    window.set_always_on_top(true).map_err(|e| e.to_string())?;
    if next == PinMode::All {
        show_floating_window(&window);
    }
    Ok(next.as_str().to_string())
}

#[tauri::command]
fn set_always_on_top(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AppState>,
    enabled: bool,
) -> Result<(), String> {
    if enabled {
        *state.pin_mode.lock().unwrap_or_else(|e| e.into_inner()) = PinMode::All;
        window.set_always_on_top(true).map_err(|e| e.to_string())?;
        show_floating_window(&window);
    } else {
        window.set_always_on_top(false).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn start_dragging(window: tauri::WebviewWindow) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
fn close_widget(app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> Result<(), String> {
    cleanup_pid_file(&state.pid_file);
    app.exit(0);
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let data_dir = resolve_data_dir();
    let repo_root = resolve_repo_root();
    let pid_file = data_dir.join("floating.pid");
    let pin_mode = Arc::new(Mutex::new(PinMode::Antigravity));

    let state = AppState {
        data_dir,
        repo_root,
        pid_file,
        pin_mode: Arc::clone(&pin_mode),
        anchor: Mutex::new(WindowAnchorState::default()),
    };

    let app = tauri::Builder::default()
        .manage(state)
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            {
                let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
                setup_antigravity_only_observer(app.handle().clone(), Arc::clone(&pin_mode));
            }
            let state = app.state::<AppState>();
            write_pid_file(&state.pid_file);
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(
                event,
                tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
            ) {
                let state = window.state::<AppState>();
                cleanup_pid_file(&state.pid_file);
            }
        })
        .invoke_handler(tauri::generate_handler![
            fetch_usage_payload,
            save_usage_config,
            set_widget_size,
            set_pin_mode,
            set_always_on_top,
            start_dragging,
            close_widget,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            let state = app_handle.state::<AppState>();
            cleanup_pid_file(&state.pid_file);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const WORK_AREA: RectI32 = RectI32 {
        x: 0,
        y: 30,
        w: 1440,
        h: 820,
    };

    #[test]
    fn expands_upward_near_bottom_and_keeps_bottom_anchor_on_resize_and_collapse() {
        let pill = RectI32 {
            x: 500,
            y: 780,
            w: 348,
            h: 48,
        };
        let (expanded, anchor) =
            compute_widget_rect(pill, 368, 420, WORK_AREA, WindowAnchorState::default(), true);
        assert!(anchor.expanded);
        assert!(anchor.expand_upward);
        assert_eq!(expanded.y + expanded.h, pill.y + pill.h);
        assert_eq!(expanded.y, 408);
        assert_eq!(expanded.x, 490);

        // Opening settings grows further upward while keeping bottom edge pinned
        let (taller, anchor2) = compute_widget_rect(expanded, 368, 520, WORK_AREA, anchor, true);
        assert!(anchor2.expand_upward);
        assert_eq!(taller.y + taller.h, pill.y + pill.h);
        assert_eq!(taller.y, 308);

        // Collapsing back to pill restores original bottom edge and clears anchor
        let (collapsed, anchor3) = compute_widget_rect(taller, 348, 48, WORK_AREA, anchor2, false);
        assert!(!anchor3.expanded);
        assert!(!anchor3.expand_upward);
        assert_eq!(collapsed, pill);
    }

    #[test]
    fn expands_downward_near_top_preserving_top_edge() {
        let pill = RectI32 {
            x: 200,
            y: 60,
            w: 348,
            h: 48,
        };
        let (expanded, anchor) =
            compute_widget_rect(pill, 368, 400, WORK_AREA, WindowAnchorState::default(), true);
        assert!(anchor.expanded);
        assert!(!anchor.expand_upward);
        assert_eq!(expanded.y, pill.y);
        assert_eq!(expanded.x, 190);
    }

    #[test]
    fn clamps_horizontally_near_right_edge() {
        let pill = RectI32 {
            x: 1090,
            y: 780,
            w: 348,
            h: 48,
        };
        let (expanded, anchor) =
            compute_widget_rect(pill, 368, 400, WORK_AREA, WindowAnchorState::default(), true);
        assert!(anchor.expand_upward);
        assert_eq!(expanded.x + expanded.w, WORK_AREA.x + WORK_AREA.w);
    }
}
