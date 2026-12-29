//! 可选系统托盘与桌面偏好状态（默认全部关闭，Opt-in）。
//!
//! 行为契约（BVT 2.0 §6.1.9 / §11 #11）：
//! - `tray_enabled` / `close_to_tray` / `clipboard_enabled` 默认均为 `false`；
//! - 仅在 `tray_enabled == true` 时创建系统托盘，关闭即销毁；
//! - 彻底退出一律走 `app.exit(0)`（触发单实例锁清理，严禁 `std::process::exit`）。

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_window_state::{AppHandleExt, StateFlags};

use crate::clipboard_monitor::{self, ClipboardToastPayload};
use crate::commands::TaskRegistry;

pub const TRAY_ID: &str = "bvt-main-tray";

const MENU_OPEN: &str = "tray_open_main";
const MENU_TOGGLE_CLIPBOARD: &str = "tray_toggle_clipboard";
const MENU_DOWNLOAD_STATUS: &str = "tray_download_status";
const MENU_QUIT: &str = "tray_quit";

const SELF_COPY_TTL: Duration = Duration::from_secs(15);
const DEDUP_COOLDOWN: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPrefsSnapshot {
    pub tray_enabled: bool,
    pub close_to_tray: bool,
    pub clipboard_enabled: bool,
    pub clipboard_paused: bool,
}

#[derive(Default)]
struct PrefsInner {
    tray_enabled: bool,
    close_to_tray: bool,
    clipboard_enabled: bool,
    clipboard_paused: bool,
    self_copied: Option<(String, Instant)>,
    recent_dedup: HashMap<String, Instant>,
    pending_toast: Option<ClipboardToastPayload>,
    pending_toast_deeplink_raw: Option<String>,
}

#[derive(Default)]
pub struct DesktopPrefsState(Mutex<PrefsInner>);

impl DesktopPrefsState {
    fn lock(&self) -> MutexGuard<'_, PrefsInner> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn snapshot(&self) -> DesktopPrefsSnapshot {
        let g = self.lock();
        DesktopPrefsSnapshot {
            tray_enabled: g.tray_enabled,
            close_to_tray: g.close_to_tray,
            clipboard_enabled: g.clipboard_enabled,
            clipboard_paused: g.clipboard_paused,
        }
    }

    pub fn update_prefs(
        &self,
        tray_enabled: bool,
        close_to_tray: bool,
        clipboard_enabled: bool,
    ) -> DesktopPrefsSnapshot {
        let mut g = self.lock();
        g.tray_enabled = tray_enabled;
        g.close_to_tray = close_to_tray;
        if clipboard_enabled && !g.clipboard_enabled {
            g.clipboard_paused = false;
        }
        g.clipboard_enabled = clipboard_enabled;
        DesktopPrefsSnapshot {
            tray_enabled: g.tray_enabled,
            close_to_tray: g.close_to_tray,
            clipboard_enabled: g.clipboard_enabled,
            clipboard_paused: g.clipboard_paused,
        }
    }

    pub fn toggle_clipboard_paused(&self) -> DesktopPrefsSnapshot {
        let mut g = self.lock();
        g.clipboard_paused = !g.clipboard_paused;
        DesktopPrefsSnapshot {
            tray_enabled: g.tray_enabled,
            close_to_tray: g.close_to_tray,
            clipboard_enabled: g.clipboard_enabled,
            clipboard_paused: g.clipboard_paused,
        }
    }

    pub fn should_close_to_tray(&self) -> bool {
        let g = self.lock();
        g.tray_enabled && g.close_to_tray
    }

    pub fn is_clipboard_active(&self) -> bool {
        let g = self.lock();
        g.clipboard_enabled && !g.clipboard_paused
    }

    pub fn mark_self_copy(&self, text: String) {
        let trimmed = text.trim().to_string();
        if trimmed.is_empty() {
            return;
        }
        let mut g = self.lock();
        g.self_copied = Some((trimmed, Instant::now()));
    }

    pub fn is_self_copy(&self, text: &str) -> bool {
        let trimmed = text.trim();
        let mut g = self.lock();
        let Some((ref saved, ts)) = g.self_copied else {
            return false;
        };
        if ts.elapsed() > SELF_COPY_TTL {
            g.self_copied = None;
            return false;
        }
        saved == trimmed
    }

    pub fn check_and_record_dedup(&self, key: &str) -> bool {
        let now = Instant::now();
        let mut g = self.lock();
        g.recent_dedup
            .retain(|_, ts| now.saturating_duration_since(*ts) < DEDUP_COOLDOWN);
        if g.recent_dedup.contains_key(key) {
            return true;
        }
        g.recent_dedup.insert(key.to_string(), now);
        false
    }

    pub fn set_pending_toast(&self, payload: ClipboardToastPayload, deeplink_raw: Option<String>) {
        let mut g = self.lock();
        g.pending_toast = Some(payload);
        g.pending_toast_deeplink_raw = deeplink_raw;
    }

    pub fn get_pending_toast(&self) -> Option<ClipboardToastPayload> {
        self.lock().pending_toast.clone()
    }

    pub fn clear_pending_toast(&self) -> Option<String> {
        let mut g = self.lock();
        g.pending_toast = None;
        g.pending_toast_deeplink_raw.take()
    }
}

fn build_tray_menu(
    app: &AppHandle,
    snap: &DesktopPrefsSnapshot,
    active_tasks: usize,
) -> Result<Menu<tauri::Wry>, String> {
    let open_item = MenuItem::with_id(
        app,
        MENU_OPEN,
        engine::i18n::pick("打开主窗口", "メインウィンドウを開く", "Open main window"),
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let clip_label = if !snap.clipboard_enabled {
        engine::i18n::pick(
            "剪贴板识别（未开启）",
            "クリップボード検出（オフ）",
            "Clipboard detection (Off)",
        )
    } else if snap.clipboard_paused {
        engine::i18n::pick(
            "恢复剪贴板识别",
            "クリップボード検出を再開",
            "Resume clipboard detection",
        )
    } else {
        engine::i18n::pick(
            "暂停剪贴板识别",
            "クリップボード検出を一時停止",
            "Pause clipboard detection",
        )
    };
    let clip_item = MenuItem::with_id(
        app,
        MENU_TOGGLE_CLIPBOARD,
        clip_label,
        snap.clipboard_enabled,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let status_label = if active_tasks > 0 {
        match engine::i18n::current_locale() {
            engine::i18n::Locale::ZhCn => {
                format!("当前下载状态（{active_tasks} 个任务进行中）")
            }
            engine::i18n::Locale::Ja => {
                format!("ダウンロード状況（{active_tasks} 件実行中）")
            }
            engine::i18n::Locale::En => format!("Download status ({active_tasks} active)"),
        }
    } else {
        engine::i18n::pick("当前下载状态", "ダウンロード状況", "Download status").to_string()
    };
    let status_item =
        MenuItem::with_id(app, MENU_DOWNLOAD_STATUS, &status_label, true, None::<&str>)
            .map_err(|e| e.to_string())?;
    let sep = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let quit_item = MenuItem::with_id(
        app,
        MENU_QUIT,
        engine::i18n::pick("彻底退出", "完全に終了", "Quit"),
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;

    Menu::with_items(
        app,
        &[&open_item, &clip_item, &status_item, &sep, &quit_item],
    )
    .map_err(|e| e.to_string())
}

pub fn sync_tray(app: &AppHandle, prefs: &DesktopPrefsState) -> Result<(), String> {
    let snap = prefs.snapshot();
    if !snap.tray_enabled {
        let _ = app.remove_tray_by_id(TRAY_ID);
        return Ok(());
    }

    let active_tasks = app
        .try_state::<TaskRegistry>()
        .map(|reg| reg.active_count())
        .unwrap_or(0);
    let menu = build_tray_menu(app, &snap, active_tasks)?;

    if let Some(existing) = app.tray_by_id(TRAY_ID) {
        existing.set_menu(Some(menu)).map_err(|e| e.to_string())?;
        let _ = existing.set_tooltip(Some(engine::i18n::pick(
            "展位库 · BOOTH Vault",
            "BOOTH Vault Toolhub",
            "BOOTH Vault Toolhub",
        )));
        return Ok(());
    }

    let icon = app.default_window_icon().cloned().ok_or_else(|| {
        engine::i18n::pick(
            "缺少默认托盘图标",
            "既定のトレイアイコンがありません",
            "Missing default tray icon",
        )
        .to_string()
    })?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip(engine::i18n::pick(
            "展位库 · BOOTH Vault",
            "BOOTH Vault Toolhub",
            "BOOTH Vault Toolhub",
        ))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                crate::deeplink::focus_main_window(tray.app_handle());
            }
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_OPEN => {
                crate::deeplink::focus_main_window(app);
            }
            MENU_TOGGLE_CLIPBOARD => {
                if let Some(state) = app.try_state::<DesktopPrefsState>() {
                    let next = state.toggle_clipboard_paused();
                    clipboard_monitor::sync_monitor(
                        app,
                        next.clipboard_enabled && !next.clipboard_paused,
                    );
                    let _ = sync_tray(app, &state);
                    let _ = app.emit_to("main", "desktop-prefs://changed", &next);
                }
            }
            MENU_DOWNLOAD_STATUS => {
                crate::deeplink::focus_main_window(app);
                let _ = app.emit_to("main", "tray://open-transfers", ());
            }
            MENU_QUIT => {
                perform_clean_exit(app);
            }
            _ => {}
        })
        .build(app)
        .map_err(|e| match engine::i18n::current_locale() {
            engine::i18n::Locale::ZhCn => format!("创建系统托盘失败: {e}"),
            engine::i18n::Locale::Ja => format!("システムトレイの作成に失敗しました: {e}"),
            engine::i18n::Locale::En => format!("Failed to create system tray: {e}"),
        })?;

    Ok(())
}

/// 彻底退出：取消全部任务、停止剪贴板监听、保存窗口位置并走 `app.exit(0)` 释放单实例锁。
pub fn perform_clean_exit(app: &AppHandle) {
    if let Some(reg) = app.try_state::<TaskRegistry>() {
        reg.cancel_all();
    }
    clipboard_monitor::stop_monitor();
    if let Some(toast) = app.get_webview_window("toast") {
        let _ = toast.destroy();
    }
    let flags =
        StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN;
    let _ = app.save_window_state(flags);
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_prefs_defaults_all_off() {
        let state = DesktopPrefsState::default();
        let snap = state.snapshot();
        assert!(!snap.tray_enabled);
        assert!(!snap.close_to_tray);
        assert!(!snap.clipboard_enabled);
        assert!(!snap.clipboard_paused);
        assert!(!state.should_close_to_tray());
        assert!(!state.is_clipboard_active());
    }

    #[test]
    fn close_to_tray_requires_both_flags() {
        let state = DesktopPrefsState::default();
        state.update_prefs(false, true, false);
        assert!(!state.should_close_to_tray());
        state.update_prefs(true, false, false);
        assert!(!state.should_close_to_tray());
        state.update_prefs(true, true, false);
        assert!(state.should_close_to_tray());
    }

    #[test]
    fn self_copy_and_dedup_guard_work() {
        let state = DesktopPrefsState::default();
        state.mark_self_copy("https://booth.pm/ja/items/7437723".to_string());
        assert!(state.is_self_copy("https://booth.pm/ja/items/7437723"));
        assert!(!state.is_self_copy("https://booth.pm/ja/items/9999999"));

        assert!(!state.check_and_record_dedup("item:7437723"));
        assert!(state.check_and_record_dedup("item:7437723"));
        assert!(!state.check_and_record_dedup("item:8888888"));
    }
}
