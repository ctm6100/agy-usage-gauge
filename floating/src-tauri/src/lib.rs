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

struct AppState {
    data_dir: PathBuf,
    repo_root: Option<PathBuf>,
    pid_file: PathBuf,
    pin_mode: Arc<Mutex<PinMode>>,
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
fn set_widget_size(window: tauri::WebviewWindow, width: f64, height: f64) -> Result<(), String> {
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
