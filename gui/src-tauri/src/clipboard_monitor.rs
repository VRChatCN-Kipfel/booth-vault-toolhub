//! 事件驱动剪贴板 BOOTH 链接识别与右下角无焦点 Mini Toast（默认关闭，Opt-in）。
//!
//! 安全与性能契约（BVT 2.0 §6.1.9 / §8 #7）：
//! - 仅在用户显式启用 `clipboard_enabled && !clipboard_paused` 时运行监听线程；
//! - Windows 使用 `HWND_MESSAGE` + `AddClipboardFormatListener` + `WM_CLIPBOARDUPDATE`（空载 0% CPU）；
//! - 文本仅在内存中经 `engine::download_input` 解析：非 BOOTH 链接立刻丢弃，零落盘、零日志、零联网；
//! - 绝不静默自动下载，必须由用户点击 Toast 按钮显式触发；含敏感 query 的深链不向 Toast IPC 泄漏原始 URL。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter, LogicalPosition, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::tray::DesktopPrefsState;

pub const TOAST_WINDOW_LABEL: &str = "toast";
pub const TOAST_SHOW_EVENT: &str = "clipboard-toast://show";
pub const TOAST_OPEN_ITEM_EVENT: &str = "clipboard-toast://open-item";
pub const TOAST_DOWNLOAD_EVENT: &str = "clipboard-toast://download";
pub const DEEPLINK_RAW_SENTINEL: &str = "__bvt_clipboard_deeplink__";

const MAX_CLIPBOARD_BYTES: usize = 8 * 1024;
const TOAST_WIDTH: f64 = 360.0;
const TOAST_HEIGHT: f64 = 128.0;
const TOAST_MARGIN: f64 = 16.0;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardToastPayload {
    pub id: String,
    pub kind: String,
    pub raw_input: String,
    pub item_id: Option<String>,
    pub title: String,
    pub shop_name: Option<String>,
    pub cover_url: Option<String>,
    pub price: Option<i64>,
    pub url: String,
    pub has_cookie: bool,
    pub is_free: Option<bool>,
    pub detected_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DetectedClipboard {
    Item {
        item_id: String,
        url: String,
    },
    Shop {
        subdomain: String,
        url: String,
    },
    Deeplink {
        label: String,
        item_id: Option<String>,
        raw_for_rust_only: String,
    },
}

fn contains_booth_hint(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("booth.pm")
        || lower.contains("booth-vault-toolhub://")
        || lower.contains("booth-library-manager://")
}

fn is_reserved_booth_subdomain(sub: &str) -> bool {
    matches!(
        sub.to_ascii_lowercase().as_str(),
        "" | "www" | "accounts" | "manage" | "asset" | "assets" | "s2" | "s6" | "booth"
    )
}

/// 纯内存解析剪贴板文本：仅放行合法 BOOTH 商品 / 店铺 / deeplink 链接，非 BOOTH 内容立即丢弃。
pub fn detect_booth_clipboard(text: &str) -> Option<DetectedClipboard> {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_CLIPBOARD_BYTES {
        return None;
    }
    if !contains_booth_hint(trimmed) {
        return None;
    }

    let parsed = engine::download_input::parse_download_input(trimmed);
    if let Some(first_id) = parsed.targets.into_iter().next() {
        return Some(DetectedClipboard::Item {
            url: format!("https://booth.pm/ja/items/{first_id}"),
            item_id: first_id,
        });
    }
    if let Some(dl) = parsed.deeplinks.into_iter().next() {
        let item_id = match &dl.target {
            engine::deeplink::DeeplinkTarget::Handoff(h) => h.item_id.clone(),
            engine::deeplink::DeeplinkTarget::Https(_) => None,
        };
        return Some(DetectedClipboard::Deeplink {
            label: dl.label,
            item_id,
            raw_for_rust_only: trimmed.to_string(),
        });
    }

    let sub = engine::id::extract_shop_id_from_url(trimmed);
    if !sub.is_empty() && !is_reserved_booth_subdomain(&sub) {
        return Some(DetectedClipboard::Shop {
            url: format!("https://{sub}.booth.pm/"),
            subdomain: sub,
        });
    }

    None
}

fn dedup_key_for(detected: &DetectedClipboard) -> String {
    match detected {
        DetectedClipboard::Item { item_id, .. } => format!("item:{item_id}"),
        DetectedClipboard::Shop { subdomain, .. } => {
            format!("shop:{}", subdomain.to_ascii_lowercase())
        }
        DetectedClipboard::Deeplink { label, item_id, .. } => match item_id {
            Some(id) => format!("dl:item:{id}"),
            None => format!("dl:{label}"),
        },
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn build_toast_payload(detected: &DetectedClipboard) -> (ClipboardToastPayload, Option<String>) {
    let cfg = engine::config::load_config();
    let cookie = engine::config::resolve_cookie(None, &cfg);
    let has_cookie = cookie.as_deref().is_some_and(|c| !c.trim().is_empty());
    let rate_limit = cfg
        .rate_limit_secs
        .unwrap_or_else(engine::config::default_rate_limit_secs);
    let detected_at = now_secs();

    match detected {
        DetectedClipboard::Item { item_id, url } => {
            let fetched = fetch_item_with_rate_guard(&cfg, cookie.as_deref(), item_id, rate_limit);
            match fetched {
                Ok(item) => {
                    let thumb = engine::fetch::thumb_from_json(&item);
                    let price = engine::fetch::parse_price(&item.price);
                    let has_free = !engine::fetch::free_downloads(&item).is_empty();
                    let payload = ClipboardToastPayload {
                        id: format!("toast-{item_id}-{detected_at}"),
                        kind: "item".to_string(),
                        raw_input: url.clone(),
                        item_id: Some(item_id.clone()),
                        title: item.name,
                        shop_name: (!item.shop.name.trim().is_empty()).then_some(item.shop.name),
                        cover_url: (!thumb.is_empty()).then_some(thumb),
                        price: (price >= 0).then_some(price),
                        url: url.clone(),
                        has_cookie,
                        is_free: Some(has_free),
                        detected_at,
                    };
                    (payload, None)
                }
                Err(_) => {
                    let payload = ClipboardToastPayload {
                        id: format!("toast-{item_id}-{detected_at}"),
                        kind: "item".to_string(),
                        raw_input: url.clone(),
                        item_id: Some(item_id.clone()),
                        title: match engine::i18n::current_locale() {
                            engine::i18n::Locale::ZhCn => format!("BOOTH 商品 #{item_id}"),
                            engine::i18n::Locale::Ja => format!("BOOTH 商品 #{item_id}"),
                            engine::i18n::Locale::En => format!("BOOTH Item #{item_id}"),
                        },
                        shop_name: Some("booth.pm".to_string()),
                        cover_url: None,
                        price: None,
                        url: url.clone(),
                        has_cookie,
                        is_free: None,
                        detected_at,
                    };
                    (payload, None)
                }
            }
        }
        DetectedClipboard::Shop { subdomain, url } => {
            let payload = ClipboardToastPayload {
                id: format!("toast-shop-{subdomain}-{detected_at}"),
                kind: "shop".to_string(),
                raw_input: url.clone(),
                item_id: None,
                title: match engine::i18n::current_locale() {
                    engine::i18n::Locale::ZhCn => format!("BOOTH 店铺 · {subdomain}"),
                    engine::i18n::Locale::Ja => format!("BOOTH ショップ · {subdomain}"),
                    engine::i18n::Locale::En => format!("BOOTH Shop · {subdomain}"),
                },
                shop_name: Some(format!("{subdomain}.booth.pm")),
                cover_url: None,
                price: None,
                url: url.clone(),
                has_cookie,
                is_free: None,
                detected_at,
            };
            (payload, None)
        }
        DetectedClipboard::Deeplink {
            label,
            item_id,
            raw_for_rust_only,
        } => {
            let safe_url = item_id
                .as_deref()
                .map(|id| format!("https://booth.pm/ja/items/{id}"))
                .unwrap_or_else(|| label.clone());
            let mut title = match engine::i18n::current_locale() {
                engine::i18n::Locale::ZhCn => format!("BOOTH 深链 · {label}"),
                engine::i18n::Locale::Ja => format!("BOOTH ディープリンク · {label}"),
                engine::i18n::Locale::En => format!("BOOTH Deeplink · {label}"),
            };
            let mut shop_name = Some("booth.pm".to_string());
            let mut cover_url = None;
            let mut price = None;
            let mut is_free = None;

            if let Some(id) = item_id.as_deref()
                && let Ok(item) =
                    fetch_item_with_rate_guard(&cfg, cookie.as_deref(), id, rate_limit)
            {
                let thumb = engine::fetch::thumb_from_json(&item);
                let p = engine::fetch::parse_price(&item.price);
                is_free = Some(!engine::fetch::free_downloads(&item).is_empty());
                if !thumb.is_empty() {
                    cover_url = Some(thumb);
                }
                if p >= 0 {
                    price = Some(p);
                }
                title = item.name;
                if !item.shop.name.trim().is_empty() {
                    shop_name = Some(item.shop.name);
                }
            }

            let payload = ClipboardToastPayload {
                id: format!("toast-dl-{detected_at}"),
                kind: "deeplink".to_string(),
                raw_input: DEEPLINK_RAW_SENTINEL.to_string(),
                item_id: item_id.clone(),
                title,
                shop_name,
                cover_url,
                price,
                url: safe_url,
                has_cookie,
                is_free,
                detected_at,
            };
            (payload, Some(raw_for_rust_only.clone()))
        }
    }
}

fn fetch_item_with_rate_guard(
    cfg: &engine::config::AppConfig,
    cookie: Option<&str>,
    item_id: &str,
    rate_limit: f64,
) -> Result<engine::fetch::ItemJson, String> {
    let client = engine::session::make_session(cfg, cookie);
    let url = engine::fetch::ITEM_JSON_URL.replace("{id}", item_id);
    let scope = engine::cache::scope_of(engine::session::session_cookie().as_deref());
    let cached = engine::daemon::try_cached_get(scope, &url, engine::cache::TTL_ITEM).is_some();
    if !cached {
        engine::download::sleep_rate_limit(rate_limit);
    }
    engine::fetch::fetch_item(&client, item_id)
}

fn toast_position(app: &AppHandle) -> (f64, f64) {
    if let Ok(Some(monitor)) = app.primary_monitor() {
        let scale = monitor.scale_factor().max(1.0);
        let work = monitor.work_area();
        let work_x = f64::from(work.position.x) / scale;
        let work_y = f64::from(work.position.y) / scale;
        let work_w = f64::from(work.size.width) / scale;
        let work_h = f64::from(work.size.height) / scale;
        let x = (work_x + work_w - TOAST_WIDTH - TOAST_MARGIN).max(work_x);
        let y = (work_y + work_h - TOAST_HEIGHT - TOAST_MARGIN).max(work_y);
        return (x, y);
    }
    (40.0, 40.0)
}

fn show_toast_window(app: &AppHandle, payload: &ClipboardToastPayload) {
    let (x, y) = toast_position(app);
    if let Some(win) = app.get_webview_window(TOAST_WINDOW_LABEL) {
        let _ = win.set_position(LogicalPosition::new(x, y));
        let _ = win.show();
        let _ = app.emit_to(TOAST_WINDOW_LABEL, TOAST_SHOW_EVENT, payload);
        return;
    }

    let mut builder = WebviewWindowBuilder::new(
        app,
        TOAST_WINDOW_LABEL,
        WebviewUrl::App("index.html?window=toast".into()),
    )
    .title(engine::i18n::pick(
        "展位库提示",
        "BOOTH Vault 通知",
        "BOOTH Vault Notice",
    ))
    .inner_size(TOAST_WIDTH, TOAST_HEIGHT)
    .position(x, y)
    .resizable(false)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(false)
    .visible(true);

    if let Some(data_dir) = crate::portable::portable_webview_dir() {
        let _ = std::fs::create_dir_all(&data_dir);
        builder = builder.data_directory(data_dir);
    }

    if builder.build().is_ok() {
        let _ = app.emit_to(TOAST_WINDOW_LABEL, TOAST_SHOW_EVENT, payload);
    }
}

pub fn hide_toast_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(TOAST_WINDOW_LABEL) {
        let _ = win.hide();
    }
}

fn handle_clipboard_text(app: &AppHandle, text: &str) {
    let Some(prefs) = app.try_state::<DesktopPrefsState>() else {
        return;
    };
    if !prefs.is_clipboard_active() {
        return;
    }
    if prefs.is_self_copy(text) {
        return;
    }
    let Some(detected) = detect_booth_clipboard(text) else {
        return;
    };
    let key = dedup_key_for(&detected);
    if prefs.check_and_record_dedup(&key) {
        return;
    }
    let (payload, deeplink_raw) = build_toast_payload(&detected);
    if !prefs.is_clipboard_active() {
        return;
    }
    prefs.set_pending_toast(payload.clone(), deeplink_raw);
    show_toast_window(app, &payload);
}

struct MonitorRuntime {
    stop_flag: Arc<AtomicBool>,
    #[cfg(windows)]
    hwnd: Arc<std::sync::atomic::AtomicIsize>,
}

fn runtime_cell() -> &'static Mutex<Option<MonitorRuntime>> {
    static CELL: OnceLock<Mutex<Option<MonitorRuntime>>> = OnceLock::new();
    CELL.get_or_init(|| Mutex::new(None))
}

pub fn sync_monitor(app: &AppHandle, active: bool) {
    if active {
        start_monitor(app);
    } else {
        stop_monitor();
    }
}

pub fn stop_monitor() {
    let prev = {
        let Ok(mut guard) = runtime_cell().lock() else {
            return;
        };
        guard.take()
    };
    let Some(rt) = prev else {
        return;
    };
    rt.stop_flag.store(true, Ordering::Release);
    #[cfg(windows)]
    win_listener::request_close(&rt.hwnd);
}

fn start_monitor(app: &AppHandle) {
    let mut guard = match runtime_cell().lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    if guard.is_some() {
        return;
    }
    let stop_flag = Arc::new(AtomicBool::new(false));
    let (tx, rx) = mpsc::sync_channel::<String>(4);

    let worker_app = app.clone();
    let worker_stop = Arc::clone(&stop_flag);
    let _ = std::thread::Builder::new()
        .name("bvt-clipboard-worker".to_string())
        .spawn(move || {
            while let Ok(text) = rx.recv() {
                if worker_stop.load(Ordering::Acquire) {
                    break;
                }
                handle_clipboard_text(&worker_app, &text);
            }
        });

    #[cfg(windows)]
    {
        let hwnd = Arc::new(std::sync::atomic::AtomicIsize::new(0));
        let listener_hwnd = Arc::clone(&hwnd);
        let listener_stop = Arc::clone(&stop_flag);
        let _ = std::thread::Builder::new()
            .name("bvt-clipboard-win32".to_string())
            .spawn(move || {
                win_listener::run_message_loop(tx, listener_hwnd, listener_stop);
            });
        *guard = Some(MonitorRuntime { stop_flag, hwnd });
    }

    #[cfg(not(windows))]
    {
        let poll_stop = Arc::clone(&stop_flag);
        let _ = std::thread::Builder::new()
            .name("bvt-clipboard-poll".to_string())
            .spawn(move || {
                unix_listener::run_poll_loop(tx, poll_stop);
            });
        *guard = Some(MonitorRuntime { stop_flag });
    }
}

#[cfg(windows)]
mod win_listener {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
    use std::sync::{Arc, Mutex, OnceLock, mpsc};
    use std::time::Duration;

    use windows::Win32::Foundation::{HGLOBAL, HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::DataExchange::{
        AddClipboardFormatListener, CloseClipboard, GetClipboardData, IsClipboardFormatAvailable,
        OpenClipboard, RemoveClipboardFormatListener,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Memory::{GlobalLock, GlobalUnlock};
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
        HWND_MESSAGE, MSG, PostMessageW, PostQuitMessage, RegisterClassExW, TranslateMessage,
        WINDOW_EX_STYLE, WINDOW_STYLE, WM_CLIPBOARDUPDATE, WM_CLOSE, WM_DESTROY, WNDCLASSEXW,
    };
    use windows::core::PCWSTR;

    const CF_UNICODETEXT: u32 = 13;
    const MAX_UTF16_UNITS: usize = 16_384;

    fn tx_cell() -> &'static Mutex<Option<mpsc::SyncSender<String>>> {
        static CELL: OnceLock<Mutex<Option<mpsc::SyncSender<String>>>> = OnceLock::new();
        CELL.get_or_init(|| Mutex::new(None))
    }

    fn wide_class_name() -> Vec<u16> {
        "bvt_clipboard_listener_v1\0".encode_utf16().collect()
    }

    fn read_clipboard_text() -> Option<String> {
        unsafe {
            if IsClipboardFormatAvailable(CF_UNICODETEXT).is_err() {
                return None;
            }
            let mut opened = false;
            for _ in 0..3 {
                if OpenClipboard(None).is_ok() {
                    opened = true;
                    break;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            if !opened {
                return None;
            }
            let out = (|| -> Option<String> {
                let handle = GetClipboardData(CF_UNICODETEXT).ok()?;
                let hglobal = HGLOBAL(handle.0);
                let ptr = GlobalLock(hglobal) as *const u16;
                if ptr.is_null() {
                    return None;
                }
                let mut len = 0usize;
                while len < MAX_UTF16_UNITS && *ptr.add(len) != 0 {
                    len += 1;
                }
                let slice = std::slice::from_raw_parts(ptr, len);
                let text = String::from_utf16_lossy(slice);
                let _ = GlobalUnlock(hglobal);
                Some(text)
            })();
            let _ = CloseClipboard();
            out
        }
    }

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_CLIPBOARDUPDATE => {
                if let Some(text) = read_clipboard_text()
                    && let Ok(guard) = tx_cell().lock()
                    && let Some(tx) = guard.as_ref()
                {
                    let _ = tx.try_send(text);
                }
                LRESULT(0)
            }
            WM_CLOSE => {
                unsafe {
                    let _ = RemoveClipboardFormatListener(hwnd);
                    let _ = DestroyWindow(hwnd);
                }
                LRESULT(0)
            }
            WM_DESTROY => {
                if let Ok(mut guard) = tx_cell().lock() {
                    *guard = None;
                }
                unsafe { PostQuitMessage(0) };
                LRESULT(0)
            }
            _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
        }
    }

    pub fn request_close(hwnd_slot: &AtomicIsize) {
        let raw = hwnd_slot.swap(0, Ordering::AcqRel);
        if raw != 0 {
            let hwnd = HWND(raw as *mut c_void);
            unsafe {
                let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
            }
        }
    }

    pub fn run_message_loop(
        tx: mpsc::SyncSender<String>,
        hwnd_slot: Arc<AtomicIsize>,
        stop_flag: Arc<AtomicBool>,
    ) {
        if stop_flag.load(Ordering::Acquire) {
            return;
        }
        let class_name = wide_class_name();
        let hmodule = unsafe { GetModuleHandleW(None) }.ok();
        let hinstance = hmodule.map(|m| HINSTANCE(m.0)).unwrap_or_default();

        let wc = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            lpfnWndProc: Some(wnd_proc),
            hInstance: hinstance,
            lpszClassName: PCWSTR(class_name.as_ptr()),
            ..Default::default()
        };
        unsafe {
            let _ = RegisterClassExW(&wc);
        }

        let hwnd = match unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                PCWSTR(class_name.as_ptr()),
                PCWSTR::null(),
                WINDOW_STYLE(0),
                0,
                0,
                0,
                0,
                Some(HWND_MESSAGE),
                None,
                Some(hinstance),
                None,
            )
        } {
            Ok(h) if !h.0.is_null() => h,
            _ => return,
        };

        if let Ok(mut guard) = tx_cell().lock() {
            *guard = Some(tx);
        }

        if unsafe { AddClipboardFormatListener(hwnd) }.is_err() {
            if let Ok(mut guard) = tx_cell().lock() {
                *guard = None;
            }
            unsafe {
                let _ = DestroyWindow(hwnd);
            }
            return;
        }

        hwnd_slot.store(hwnd.0 as isize, Ordering::Release);
        if stop_flag.load(Ordering::Acquire) {
            request_close(&hwnd_slot);
        }

        let mut msg = MSG::default();
        loop {
            let rc = unsafe { GetMessageW(&mut msg, None, 0, 0) };
            if rc.0 <= 0 {
                break;
            }
            unsafe {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }

        hwnd_slot.store(0, Ordering::Release);
        if let Ok(mut guard) = tx_cell().lock() {
            *guard = None;
        }
    }
}

#[cfg(not(windows))]
mod unix_listener {
    use std::process::{Command, Stdio};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use std::time::Duration;

    fn read_clipboard_text() -> Option<String> {
        #[cfg(target_os = "macos")]
        {
            let out = Command::new("pbpaste")
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
                .ok()?;
            if !out.status.success() {
                return None;
            }
            return String::from_utf8(out.stdout).ok();
        }
        #[cfg(not(target_os = "macos"))]
        {
            for (bin, args) in [
                ("wl-paste", &["--no-newline"][..]),
                ("xclip", &["-o", "-selection", "clipboard"][..]),
            ] {
                if let Ok(out) = Command::new(bin)
                    .args(args)
                    .stdin(Stdio::null())
                    .stderr(Stdio::null())
                    .output()
                    && out.status.success()
                    && let Ok(text) = String::from_utf8(out.stdout)
                {
                    return Some(text);
                }
            }
            None
        }
    }

    pub fn run_poll_loop(tx: mpsc::SyncSender<String>, stop_flag: Arc<AtomicBool>) {
        let mut last = read_clipboard_text().unwrap_or_default();
        while !stop_flag.load(Ordering::Acquire) {
            for _ in 0..6 {
                if stop_flag.load(Ordering::Acquire) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(150));
            }
            if let Some(cur) = read_clipboard_text()
                && cur != last
            {
                last = cur.clone();
                let _ = tx.try_send(cur);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detect_drops_non_booth_and_bare_numbers() {
        assert_eq!(detect_booth_clipboard(""), None);
        assert_eq!(detect_booth_clipboard("hello world"), None);
        assert_eq!(detect_booth_clipboard("7437723"), None);
        assert_eq!(
            detect_booth_clipboard("https://example.com/items/7437723"),
            None
        );
    }

    #[test]
    fn detect_parses_booth_item_shop_and_deeplink() {
        assert_eq!(
            detect_booth_clipboard("推荐这个 https://booth.pm/ja/items/7437723 超好看"),
            Some(DetectedClipboard::Item {
                item_id: "7437723".to_string(),
                url: "https://booth.pm/ja/items/7437723".to_string(),
            })
        );
        assert_eq!(
            detect_booth_clipboard("https://muffin.booth.pm/"),
            Some(DetectedClipboard::Shop {
                subdomain: "muffin".to_string(),
                url: "https://muffin.booth.pm/".to_string(),
            })
        );
        assert_eq!(detect_booth_clipboard("https://www.booth.pm/"), None);

        let dl = "booth-vault-toolhub://deeplink?url=https%3A%2F%2Fbooth.pm%2Fdownloadables%2F12345678%2Fdeeplink%3Fclient%3Dbooth-library-manager%26variation_id%3D9988";
        assert!(matches!(
            detect_booth_clipboard(dl),
            Some(DetectedClipboard::Deeplink { .. })
        ));
    }
}
