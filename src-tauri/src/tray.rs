//! 锐唐阁系统托盘图标与菜单管理（参考 Codeg 实现）。
//!
//! 行为约定：
//! - 左键单击托盘图标：恢复/聚焦当前工作台或项目窗口；若所有主窗口均已关闭，则重新拉起一个主窗口（按启动模式进入工作台）。
//! - 右键托盘菜单：
//!   - `打开锐唐阁` / `Show TangWorks`：同左键，显示或重新拉起主窗口。
//!   - `退出锐唐阁` / `Quit TangWorks`：真正退出整个应用进程（包含隐藏窗口与桌宠窗口）。
//! - Linux 平台由于现代 GNOME 默认无 StatusNotifierWatcher，`can_hide_to_tray()` 返回 false，避免隐藏后用户无法找回。

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{MenuBuilder, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

use crate::state::AppState;
use crate::windows::{self, WindowsState};

pub const TRAY_ICON_ID: &str = "tangworks-tray";
pub const TRAY_MENU_ID_PREFIX: &str = "tray:";
pub const TRAY_MENU_ID_SHOW: &str = "tray:show";
pub const TRAY_MENU_ID_QUIT: &str = "tray:quit";

static TRAY_AVAILABLE: AtomicBool = AtomicBool::new(false);

/// 当前平台与会话下是否可以安全隐藏到系统托盘。
pub fn can_hide_to_tray() -> bool {
    if cfg!(target_os = "linux") {
        return false;
    }
    TRAY_AVAILABLE.load(Ordering::Relaxed)
}

/// 根据应用设置或系统语言判断是否使用中文托盘菜单。
fn is_zh_locale(app: &AppHandle) -> bool {
    if let Some(state) = app.try_state::<AppState>() {
        let settings = ide_host::ops::project::settings_get(&state.host, "main");
        if !settings.appearance.locale.is_empty() {
            return settings.appearance.locale.to_ascii_lowercase().starts_with("zh");
        }
    }
    // 兜底检测环境变量
    for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(val) = std::env::var(key)
            && val.to_ascii_lowercase().starts_with("zh")
        {
            return true;
        }
    }
    // Windows 下默认中文用户较多，若未显式设置则返回英文保持一致，前端设置持久化后会命中上方分支
    false
}

/// 安装系统托盘图标与右键菜单。
pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let zh = is_zh_locale(app);
    let show_label = if zh { "打开锐唐阁" } else { "Show TangWorks" };
    let quit_label = if zh { "退出锐唐阁" } else { "Quit TangWorks" };

    let show_item = MenuItem::with_id(app, TRAY_MENU_ID_SHOW, show_label, true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, TRAY_MENU_ID_QUIT, quit_label, true, None::<&str>)?;
    let menu = MenuBuilder::new(app).items(&[&show_item, &separator, &quit_item]).build()?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ICON_ID)
        .tooltip(windows::APP_TITLE)
        .menu(&menu)
        // 设为 false 确保左键点击触发 on_tray_icon_event::Click（右键仍由系统弹出菜单）
        .show_menu_on_left_click(false);

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_or_reopen_window(tray.app_handle());
            }
        })
        .build(app)?;

    TRAY_AVAILABLE.store(true, Ordering::Relaxed);
    Ok(())
}

/// 恢复并聚焦已隐藏或最小化的主窗口；若当前无任何项目/工作台窗口，则重新拉起一个主窗口。
pub fn show_or_reopen_window(app: &AppHandle) {
    // 优先恢复全局工作台窗口，其次恢复最近聚焦的窗口，最后任意项目窗口
    if let Some(workbench) = app.get_webview_window(windows::TANGWORKS_WORKBENCH_LABEL) {
        windows::focus(&workbench);
        return;
    }
    if let Some(target) = windows::target_window(app) {
        windows::focus(&target);
        return;
    }
    if let Some(label) = windows::project_window_labels(app).into_iter().next()
        && let Some(window) = app.get_webview_window(&label)
    {
        windows::focus(&window);
        return;
    }
    windows::spawn_window(app, None);
}

/// 处理托盘菜单点击事件；若属于托盘菜单返回 true，否则返回 false 交给常规菜单分发。
pub fn handle_menu_event(app: &AppHandle, id: &str) -> bool {
    if !id.starts_with(TRAY_MENU_ID_PREFIX) {
        return false;
    }
    match id {
        TRAY_MENU_ID_SHOW => show_or_reopen_window(app),
        TRAY_MENU_ID_QUIT => {
            if let Some(state) = app.try_state::<WindowsState>() {
                state.set_quitting(true);
            }
            windows::start_quit(app);
        }
        _ => {}
    }
    true
}
