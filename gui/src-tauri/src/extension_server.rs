use std::collections::HashSet;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use engine::config::protocol_backup_path;
use engine::deeplink::is_valid_ping_nonce;

use crate::deeplink::PendingPings;
use crate::extension_policy::BrowserTarget;

pub const USERSCRIPT_ROUTE: &str = "/booth-vault-toolhub-helper.user.js";
pub const INSTALL_ROUTE: &str = "/install";
pub const START_PING_ROUTE: &str = "/start-ping";
pub const PING_STATUS_ROUTE: &str = "/ping-status";
pub const REVEAL_ROUTE: &str = "/reveal";

const USERSCRIPT_FILENAME: &str = "booth-vault-toolhub-helper.user.js";
const CRX_FILENAME: &str = "booth-vault-toolhub-extension-chromium.crx";
const XPI_FILENAME: &str = "booth-vault-toolhub-extension-firefox.xpi";
const UNPACKED_DIRNAME: &str = "chromium-unpacked";

const IO_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_REQUEST_HEAD_BYTES: usize = 8192;
const MAX_CONCURRENT_CONNS: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstallMode {
    Crx,
    Unpacked,
    Firefox,
    Userscript,
}

impl InstallMode {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "crx" => Ok(Self::Crx),
            "unpacked" => Ok(Self::Unpacked),
            "firefox" => Ok(Self::Firefox),
            "userscript" => Ok(Self::Userscript),
            other => Err(match engine::i18n::current_locale() {
                engine::i18n::Locale::ZhCn => format!("不支持的安装模式：{other}"),
                engine::i18n::Locale::Ja => format!("未対応のインストールモード：{other}"),
                engine::i18n::Locale::En => format!("Unsupported install mode: {other}"),
            }),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Crx => "crx",
            Self::Unpacked => "unpacked",
            Self::Firefox => "firefox",
            Self::Userscript => "userscript",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AllowlistState {
    Written,
    Already,
    Skipped,
}

impl AllowlistState {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "written" => Ok(Self::Written),
            "already" => Ok(Self::Already),
            "skipped" => Ok(Self::Skipped),
            other => Err(match engine::i18n::current_locale() {
                engine::i18n::Locale::ZhCn => format!("不支持的白名单状态：{other}"),
                engine::i18n::Locale::Ja => format!("未対応の許可リスト状態：{other}"),
                engine::i18n::Locale::En => format!("Unsupported allowlist state: {other}"),
            }),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Written => "written",
            Self::Already => "already",
            Self::Skipped => "skipped",
        }
    }
}

pub struct ExtensionLoopbackServer {
    port: Mutex<Option<u16>>,
    pending_pings: PendingPings,
}

impl Default for ExtensionLoopbackServer {
    fn default() -> Self {
        Self::new(PendingPings::default())
    }
}

impl ExtensionLoopbackServer {
    pub fn new(pending_pings: PendingPings) -> Self {
        Self {
            port: Mutex::new(None),
            pending_pings,
        }
    }

    pub fn ensure_started(&self) -> Result<u16, String> {
        let mut guard = self.port.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(port) = *guard {
            return Ok(port);
        }
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("启动本地扩展辅助服务失败: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("读取本地扩展辅助服务端口失败: {e}"))?
            .port();
        let ctx = ServerContext {
            pending_pings: self.pending_pings.clone(),
            userscript_override: None,
            unpacked_dir_override: None,
        };
        std::thread::Builder::new()
            .name("bvt-ext-loopback".to_string())
            .spawn(move || accept_loop(listener, ctx))
            .map_err(|e| format!("启动本地扩展辅助服务线程失败: {e}"))?;
        *guard = Some(port);
        Ok(port)
    }

    pub fn userscript_info(&self) -> Result<(String, bool, Option<String>), String> {
        let port = self.ensure_started()?;
        let url = format!("http://127.0.0.1:{port}{USERSCRIPT_ROUTE}");
        let path = resolve_userscript_path();
        let available = path.is_some();
        let source_path = path.map(|p| p.display().to_string());
        Ok((url, available, source_path))
    }

    pub fn build_install_url(
        &self,
        browser: BrowserTarget,
        mode: InstallMode,
        allowlist: Option<AllowlistState>,
    ) -> Result<String, String> {
        let port = self.ensure_started()?;
        let mut url = format!(
            "http://127.0.0.1:{port}{INSTALL_ROUTE}?browser={}&mode={}&lang={}",
            browser.as_str(),
            mode.as_str(),
            engine::i18n::current_locale().as_tag()
        );
        if let Some(state) = allowlist {
            url.push_str("&allowlist=");
            url.push_str(state.as_str());
        }
        Ok(url)
    }
}

fn extension_asset_search_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(exe) = std::env::current_exe()
        && let Some(exe_dir) = exe.parent()
    {
        dirs.push(exe_dir.join("extension"));
        #[cfg(target_os = "macos")]
        {
            dirs.push(exe_dir.join("..").join("Resources").join("extension"));
        }
        dirs.push(exe_dir.to_path_buf());
    }
    if let Some(repo_root) = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
    {
        dirs.push(repo_root.join("extension").join("dist"));
    }
    dirs
}

pub fn resolve_userscript_path() -> Option<PathBuf> {
    extension_asset_search_dirs()
        .into_iter()
        .map(|dir| dir.join(USERSCRIPT_FILENAME))
        .find(|path| path.is_file())
}

pub fn resolve_crx_path() -> Option<PathBuf> {
    extension_asset_search_dirs()
        .into_iter()
        .map(|dir| dir.join(CRX_FILENAME))
        .find(|path| path.is_file())
}

pub fn resolve_xpi_path() -> Option<PathBuf> {
    extension_asset_search_dirs()
        .into_iter()
        .map(|dir| dir.join(XPI_FILENAME))
        .find(|path| path.is_file())
}

pub fn resolve_unpacked_source_dir() -> Option<PathBuf> {
    extension_asset_search_dirs()
        .into_iter()
        .map(|dir| dir.join(UNPACKED_DIRNAME))
        .find(|dir| dir.is_dir() && dir.join("manifest.json").is_file())
}

fn resolve_extension_parent_dir() -> Option<PathBuf> {
    resolve_xpi_path()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .or_else(|| resolve_unpacked_source_dir().and_then(|d| d.parent().map(Path::to_path_buf)))
        .or_else(|| resolve_userscript_path().and_then(|p| p.parent().map(Path::to_path_buf)))
}

fn stable_unpacked_extension_dir() -> Result<PathBuf, String> {
    let config_dir = protocol_backup_path()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .ok_or_else(|| "无法解析用户配置目录".to_string())?;
    Ok(config_dir.join("extension").join(UNPACKED_DIRNAME))
}

pub fn sync_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    if !src.is_dir() {
        return Err(format!("源目录不存在：{}", src.display()));
    }
    std::fs::create_dir_all(dst)
        .map_err(|e| format!("创建目标目录失败（{}）：{e}", dst.display()))?;

    let mut expected = HashSet::new();
    let entries =
        std::fs::read_dir(src).map_err(|e| format!("读取源目录失败（{}）：{e}", src.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("读取源目录项失败：{e}"))?;
        let file_type = entry
            .file_type()
            .map_err(|e| format!("读取源目录项类型失败：{e}"))?;
        if file_type.is_symlink() {
            continue;
        }
        let name = entry.file_name();
        let src_path = entry.path();
        let dst_path = dst.join(&name);
        if file_type.is_dir() {
            if dst_path.is_file() {
                std::fs::remove_file(&dst_path)
                    .map_err(|e| format!("清理旧文件失败（{}）：{e}", dst_path.display()))?;
            }
            sync_dir_recursive(&src_path, &dst_path)?;
            expected.insert(name);
        } else if file_type.is_file() {
            if dst_path.is_dir() {
                std::fs::remove_dir_all(&dst_path)
                    .map_err(|e| format!("清理旧目录失败（{}）：{e}", dst_path.display()))?;
            }
            std::fs::copy(&src_path, &dst_path).map_err(|e| {
                format!(
                    "复制扩展文件失败（{} -> {}）：{e}",
                    src_path.display(),
                    dst_path.display()
                )
            })?;
            expected.insert(name);
        }
    }

    let existing = std::fs::read_dir(dst)
        .map_err(|e| format!("读取目标目录失败（{}）：{e}", dst.display()))?;
    for entry in existing {
        let entry = entry.map_err(|e| format!("读取目标目录项失败：{e}"))?;
        let name = entry.file_name();
        if expected.contains(&name) {
            continue;
        }
        let path = entry.path();
        let file_type = entry
            .file_type()
            .map_err(|e| format!("读取目标目录项类型失败：{e}"))?;
        if file_type.is_dir() {
            std::fs::remove_dir_all(&path)
                .map_err(|e| format!("清理过期目录失败（{}）：{e}", path.display()))?;
        } else {
            std::fs::remove_file(&path)
                .map_err(|e| format!("清理过期文件失败（{}）：{e}", path.display()))?;
        }
    }

    Ok(())
}

// 将打包目录同步到固定用户目录，避免便携版更新路径后浏览器已加载的解压扩展失效。
pub fn sync_unpacked_extension() -> Result<PathBuf, String> {
    let src = resolve_unpacked_source_dir()
        .ok_or_else(|| "未找到已打包的 chromium-unpacked 扩展目录".to_string())?;
    let dst = stable_unpacked_extension_dir()?;
    sync_dir_recursive(&src, &dst)?;
    Ok(dst)
}

#[cfg(any(windows, test))]
fn strip_extended_win_prefix(raw: &str) -> String {
    let stripped = if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.to_string()
    };
    stripped.replace('/', "\\")
}

#[cfg(windows)]
fn windows_explorer_path(path: &Path) -> String {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    strip_extended_win_prefix(&resolved.to_string_lossy())
}

#[cfg(windows)]
fn reveal_in_file_manager(path: &Path, select: bool) -> Result<(), String> {
    let normalized = windows_explorer_path(path);
    let mut cmd = std::process::Command::new("explorer.exe");
    if select {
        cmd.arg(format!("/select,{normalized}"));
    } else {
        cmd.arg(&normalized);
    }
    cmd.spawn()
        .map_err(|e| format!("启动资源管理器失败：{e}"))?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn reveal_in_file_manager(path: &Path, select: bool) -> Result<(), String> {
    let mut cmd = std::process::Command::new("open");
    if select {
        cmd.arg("-R");
    }
    cmd.arg(path);
    cmd.spawn().map_err(|e| format!("启动 Finder 失败：{e}"))?;
    Ok(())
}

#[cfg(all(not(windows), not(target_os = "macos")))]
fn reveal_in_file_manager(path: &Path, select: bool) -> Result<(), String> {
    let target = if select {
        path.parent().unwrap_or(path)
    } else {
        path
    };
    std::process::Command::new("xdg-open")
        .arg(target)
        .spawn()
        .map_err(|e| format!("启动文件管理器失败：{e}"))?;
    Ok(())
}

pub fn reveal_extension_asset(mode: InstallMode) -> Result<bool, String> {
    match mode {
        InstallMode::Crx => {
            if let Some(crx) = resolve_crx_path() {
                reveal_in_file_manager(&crx, true)?;
                Ok(true)
            } else if let Some(ext_dir) = resolve_extension_parent_dir() {
                reveal_in_file_manager(&ext_dir, false)?;
                Ok(true)
            } else {
                Ok(false)
            }
        }
        InstallMode::Firefox => {
            if let Some(xpi) = resolve_xpi_path() {
                reveal_in_file_manager(&xpi, true)?;
                Ok(true)
            } else {
                Ok(false)
            }
        }
        InstallMode::Unpacked => {
            let dir = sync_unpacked_extension()?;
            reveal_in_file_manager(&dir, false)?;
            Ok(true)
        }
        InstallMode::Userscript => {
            if let Some(script) = resolve_userscript_path() {
                reveal_in_file_manager(&script, true)?;
                Ok(true)
            } else {
                Ok(false)
            }
        }
    }
}

#[derive(Clone)]
struct ServerContext {
    pending_pings: PendingPings,
    userscript_override: Option<PathBuf>,
    unpacked_dir_override: Option<PathBuf>,
}

struct ActiveConnGuard(Arc<AtomicUsize>);

impl Drop for ActiveConnGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

fn accept_loop(listener: TcpListener, ctx: ServerContext) {
    let active = Arc::new(AtomicUsize::new(0));
    for stream in listener.incoming() {
        let Ok(stream) = stream else {
            continue;
        };
        if active.load(Ordering::Acquire) >= MAX_CONCURRENT_CONNS {
            continue;
        }
        active.fetch_add(1, Ordering::AcqRel);
        let active_clone = Arc::clone(&active);
        let ctx_clone = ctx.clone();
        let _ = std::thread::Builder::new()
            .name("bvt-ext-conn".to_string())
            .spawn(move || {
                let _guard = ActiveConnGuard(active_clone);
                handle_connection(stream, &ctx_clone);
            });
    }
}

fn read_request_head(stream: &mut TcpStream) -> Option<String> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let n = stream.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        let remaining = MAX_REQUEST_HEAD_BYTES.saturating_sub(buf.len());
        let take = n.min(remaining);
        buf.extend_from_slice(&chunk[..take]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.windows(2).any(|w| w == b"\n\n") {
            break;
        }
        if buf.len() >= MAX_REQUEST_HEAD_BYTES {
            return None;
        }
    }
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn write_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
    head_only: bool,
) {
    let mut head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n",
        body.len()
    );
    for (k, v) in extra_headers {
        head.push_str(k);
        head.push_str(": ");
        head.push_str(v);
        head.push_str("\r\n");
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes());
    if !head_only && !body.is_empty() {
        let _ = stream.write_all(body);
    }
    let _ = stream.flush();
}

fn write_json_response(
    stream: &mut TcpStream,
    status: &str,
    value: &serde_json::Value,
    head_only: bool,
) {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    write_response(
        stream,
        status,
        "application/json; charset=utf-8",
        &[],
        &body,
        head_only,
    );
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct InstallParams {
    browser: BrowserTarget,
    mode: InstallMode,
    allowlist: Option<AllowlistState>,
    lang: engine::i18n::Locale,
}

// 仅接受白名单枚举值，绝不把原始 query 回显到 HTML。
fn parse_install_params(query: &str) -> InstallParams {
    let mut browser_raw = None;
    let mut mode_raw = None;
    let mut allowlist_raw = None;
    let mut lang_raw = None;
    for pair in query.split('&') {
        if let Some((key, value)) = pair.split_once('=') {
            match key {
                "browser" => browser_raw = Some(value),
                "mode" => mode_raw = Some(value),
                "allowlist" => allowlist_raw = Some(value),
                "lang" => lang_raw = Some(value),
                _ => {}
            }
        }
    }
    let browser = browser_raw
        .and_then(|v| BrowserTarget::parse(v).ok())
        .unwrap_or(BrowserTarget::Edge);
    let default_mode = match browser {
        BrowserTarget::Firefox => InstallMode::Firefox,
        BrowserTarget::Edge | BrowserTarget::Chrome => InstallMode::Unpacked,
    };
    let mode = mode_raw
        .and_then(|v| InstallMode::parse(v).ok())
        .unwrap_or(default_mode);
    let allowlist = allowlist_raw.and_then(|v| AllowlistState::parse(v).ok());
    let lang = lang_raw
        .filter(|s| !s.trim().is_empty())
        .map(engine::i18n::Locale::from_tag)
        .unwrap_or_else(engine::i18n::current_locale);
    InstallParams {
        browser,
        mode,
        allowlist,
        lang,
    }
}

fn extract_unique_query_param<'a>(query: &'a str, name: &str) -> Option<&'a str> {
    let mut found = None;
    for pair in query.split('&') {
        if let Some((key, value)) = pair.split_once('=')
            && key == name
        {
            if found.is_some() {
                return None;
            }
            found = Some(value);
        }
    }
    found
}

fn parse_reveal_mode(query: &str) -> Option<InstallMode> {
    let raw = extract_unique_query_param(query, "mode")?;
    match raw.trim().to_ascii_lowercase().as_str() {
        "crx" => Some(InstallMode::Crx),
        "unpacked" => Some(InstallMode::Unpacked),
        "firefox" => Some(InstallMode::Firefox),
        "userscript" => Some(InstallMode::Userscript),
        _ => None,
    }
}

fn escape_html(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn handle_connection(mut stream: TcpStream, ctx: &ServerContext) {
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));

    let Some(head) = read_request_head(&mut stream) else {
        return;
    };
    let Some(request_line) = head.lines().next() else {
        write_response(
            &mut stream,
            "400 Bad Request",
            "text/plain; charset=utf-8",
            &[],
            b"Bad Request",
            false,
        );
        return;
    };
    let mut parts = request_line.split_whitespace();
    let (Some(method), Some(target), Some(_version)) = (parts.next(), parts.next(), parts.next())
    else {
        write_response(
            &mut stream,
            "400 Bad Request",
            "text/plain; charset=utf-8",
            &[],
            b"Bad Request",
            false,
        );
        return;
    };

    let without_fragment = target.split('#').next().unwrap_or(target);
    let (path, query) = without_fragment
        .split_once('?')
        .unwrap_or((without_fragment, ""));

    match path {
        START_PING_ROUTE => {
            if method != "POST" {
                write_response(
                    &mut stream,
                    "405 Method Not Allowed",
                    "text/plain; charset=utf-8",
                    &[("Allow", "POST")],
                    b"Method Not Allowed",
                    method == "HEAD",
                );
                return;
            }
            let nonce = ctx.pending_pings.issue_nonce();
            let url = format!("https://booth.pm/ja/items/0#bvt_ping={nonce}");
            let payload = serde_json::json!({
                "nonce": nonce,
                "url": url,
            });
            write_json_response(&mut stream, "200 OK", &payload, false);
        }
        REVEAL_ROUTE => {
            if method != "POST" {
                write_response(
                    &mut stream,
                    "405 Method Not Allowed",
                    "text/plain; charset=utf-8",
                    &[("Allow", "POST")],
                    b"Method Not Allowed",
                    method == "HEAD",
                );
                return;
            }
            let Some(mode) = parse_reveal_mode(query) else {
                write_json_response(
                    &mut stream,
                    "400 Bad Request",
                    &serde_json::json!({ "error": "invalid mode" }),
                    false,
                );
                return;
            };
            match reveal_extension_asset(mode) {
                Ok(revealed) => write_json_response(
                    &mut stream,
                    "200 OK",
                    &serde_json::json!({ "revealed": revealed }),
                    false,
                ),
                Err(err) => write_json_response(
                    &mut stream,
                    "500 Internal Server Error",
                    &serde_json::json!({ "revealed": false, "error": err }),
                    false,
                ),
            }
        }
        PING_STATUS_ROUTE => {
            let head_only = match method {
                "GET" => false,
                "HEAD" => true,
                _ => {
                    write_response(
                        &mut stream,
                        "405 Method Not Allowed",
                        "text/plain; charset=utf-8",
                        &[("Allow", "GET, HEAD")],
                        b"Method Not Allowed",
                        false,
                    );
                    return;
                }
            };
            let Some(nonce) =
                extract_unique_query_param(query, "nonce").filter(|n| is_valid_ping_nonce(n))
            else {
                write_json_response(
                    &mut stream,
                    "400 Bad Request",
                    &serde_json::json!({ "error": "invalid nonce" }),
                    head_only,
                );
                return;
            };
            let status = ctx.pending_pings.poll_status(nonce);
            let payload = serde_json::to_value(status).unwrap_or_else(
                |_| serde_json::json!({ "matched": false, "clients": [], "elapsedMs": null }),
            );
            write_json_response(&mut stream, "200 OK", &payload, head_only);
        }
        USERSCRIPT_ROUTE => {
            // Tampermonkey MV3 会从公网中转页回源抓取本地脚本，需放行 CORS 与 Chromium PNA 预检。
            let cors_headers = [
                ("Access-Control-Allow-Origin", "*"),
                ("Access-Control-Allow-Private-Network", "true"),
            ];
            let head_only = match method {
                "GET" => false,
                "HEAD" => true,
                "OPTIONS" => {
                    write_response(
                        &mut stream,
                        "204 No Content",
                        "text/plain; charset=utf-8",
                        &[
                            ("Access-Control-Allow-Origin", "*"),
                            ("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS"),
                            ("Access-Control-Allow-Headers", "*"),
                            ("Access-Control-Allow-Private-Network", "true"),
                        ],
                        b"",
                        true,
                    );
                    return;
                }
                _ => {
                    write_response(
                        &mut stream,
                        "405 Method Not Allowed",
                        "text/plain; charset=utf-8",
                        &[
                            ("Allow", "GET, HEAD, OPTIONS"),
                            ("Access-Control-Allow-Origin", "*"),
                            ("Access-Control-Allow-Private-Network", "true"),
                        ],
                        b"Method Not Allowed",
                        false,
                    );
                    return;
                }
            };
            let resolved = ctx
                .userscript_override
                .clone()
                .or_else(resolve_userscript_path);
            let Some(file_path) = resolved else {
                write_response(
                    &mut stream,
                    "404 Not Found",
                    "text/plain; charset=utf-8",
                    &cors_headers,
                    b"Userscript not found",
                    head_only,
                );
                return;
            };
            match std::fs::read(&file_path) {
                Ok(bytes) => write_response(
                    &mut stream,
                    "200 OK",
                    "text/javascript; charset=utf-8",
                    &cors_headers,
                    &bytes,
                    head_only,
                ),
                Err(_) => write_response(
                    &mut stream,
                    "404 Not Found",
                    "text/plain; charset=utf-8",
                    &cors_headers,
                    b"Userscript unreadable",
                    head_only,
                ),
            }
        }
        INSTALL_ROUTE => {
            let head_only = match method {
                "GET" => false,
                "HEAD" => true,
                _ => {
                    write_response(
                        &mut stream,
                        "405 Method Not Allowed",
                        "text/plain; charset=utf-8",
                        &[("Allow", "GET, HEAD")],
                        b"Method Not Allowed",
                        false,
                    );
                    return;
                }
            };
            let params = parse_install_params(query);
            let unpacked_dir = if params.mode == InstallMode::Unpacked {
                ctx.unpacked_dir_override
                    .clone()
                    .or_else(|| stable_unpacked_extension_dir().ok())
            } else {
                None
            };
            let html = render_install_html(params, unpacked_dir.as_deref());
            write_response(
                &mut stream,
                "200 OK",
                "text/html; charset=utf-8",
                &[],
                html.as_bytes(),
                head_only,
            );
        }
        _ => {
            write_response(
                &mut stream,
                "404 Not Found",
                "text/plain; charset=utf-8",
                &[],
                b"Not Found",
                method == "HEAD",
            );
        }
    }
}

fn render_install_html(params: InstallParams, unpacked_dir: Option<&Path>) -> String {
    use engine::i18n::{Locale, pick_for};

    let lang = params.lang;
    let html_lang = lang.as_tag();
    let browser_name = match params.browser {
        BrowserTarget::Edge => "Microsoft Edge",
        BrowserTarget::Chrome => "Google Chrome",
        BrowserTarget::Firefox => "Mozilla Firefox",
    };
    let ext_url = params.browser.extensions_url();
    let mode_label = match params.mode {
        InstallMode::Crx => pick_for(
            lang,
            "CRX 离线包",
            "CRX オフラインパッケージ",
            "CRX package",
        ),
        InstallMode::Unpacked => pick_for(
            lang,
            "解压目录（开发者模式）",
            "展開フォルダ（デベロッパーモード）",
            "Unpacked folder (Developer mode)",
        ),
        InstallMode::Firefox => pick_for(
            lang,
            "Firefox 附加组件",
            "Firefox アドオン",
            "Firefox add-on",
        ),
        InstallMode::Userscript => {
            pick_for(lang, "油猴用户脚本", "ユーザースクリプト", "Userscript")
        }
    };
    let header_meta = match (params.mode, lang) {
        (InstallMode::Userscript, Locale::ZhCn) => format!("安装方式：{mode_label}"),
        (InstallMode::Userscript, Locale::Ja) => format!("インストール方式：{mode_label}"),
        (InstallMode::Userscript, Locale::En) => format!("Install method: {mode_label}"),
        (_, Locale::ZhCn) => format!("目标浏览器：{browser_name} · 安装方式：{mode_label}"),
        (_, Locale::Ja) => format!("対象ブラウザ：{browser_name} · インストール方式：{mode_label}"),
        (_, Locale::En) => format!("Target browser: {browser_name} · Method: {mode_label}"),
    };

    let page_title = pick_for(
        lang,
        "BOOTH Vault Toolhub · 浏览器扩展安装引导",
        "BOOTH Vault Toolhub · ブラウザ拡張インストールガイド",
        "BOOTH Vault Toolhub · Browser Extension Setup",
    );

    let step1_html = match params.mode {
        InstallMode::Userscript => {
            let h2 = pick_for(
                lang,
                "安装用户脚本管理器",
                "ユーザースクリプトマネージャーをインストール",
                "Install a userscript manager",
            );
            let p1 = pick_for(
                lang,
                "若浏览器尚未安装用户脚本管理器，请先从官方站点安装其中之一：",
                "まだインストールしていない場合は、公式サイトからいずれかをインストールしてください：",
                "If you do not have one yet, install one from its official site:",
            );
            let tm_btn = pick_for(
                lang,
                "前往 Tampermonkey 官网 ↗",
                "Tampermonkey 公式サイト ↗",
                "Tampermonkey ↗",
            );
            let vm_btn = pick_for(
                lang,
                "前往 Violentmonkey 官网 ↗",
                "Violentmonkey 公式サイト ↗",
                "Violentmonkey ↗",
            );
            let note = pick_for(
                lang,
                "安装完成后请确认已在浏览器扩展管理页中启用该脚本管理器，然后进入下一步。",
                "インストール後、ブラウザの拡張機能ページで有効になっていることを確認して次へ進んでください。",
                "After installing, confirm it is enabled on your browser's extensions page, then continue.",
            );
            format!(
                r#"<h2><span class="step-num">1</span>{h2}</h2>
    <p>{p1}</p>
    <div class="url-row">
      <a class="btn-secondary" href="https://www.tampermonkey.net/" target="_blank" rel="noopener noreferrer">{tm_btn}</a>
      <a class="btn-secondary" href="https://violentmonkey.github.io/" target="_blank" rel="noopener noreferrer">{vm_btn}</a>
    </div>
    <p class="note">{note}</p>"#
            )
        }
        _ => {
            let h2 = pick_for(
                lang,
                "打开浏览器扩展管理页",
                "ブラウザの拡張機能ページを開く",
                "Open the extensions page",
            );
            let copy_btn = pick_for(lang, "复制地址", "アドレスをコピー", "Copy address");
            let shortcut = match lang {
                Locale::ZhCn => {
                    r#"复制后按 <kbd>Ctrl+L</kbd> → <kbd>Ctrl+V</kbd> → <kbd>Enter</kbd> 直达扩展页（macOS 使用 <kbd>Cmd+L</kbd> / <kbd>Cmd+V</kbd>）。"#
                }
                Locale::Ja => {
                    r#"コピー後 <kbd>Ctrl+L</kbd> → <kbd>Ctrl+V</kbd> → <kbd>Enter</kbd> で開きます（macOS は <kbd>Cmd+L</kbd> / <kbd>Cmd+V</kbd>）。"#
                }
                Locale::En => {
                    r#"After copying, press <kbd>Ctrl+L</kbd> → <kbd>Ctrl+V</kbd> → <kbd>Enter</kbd> (on macOS use <kbd>Cmd+L</kbd> / <kbd>Cmd+V</kbd>)."#
                }
            };
            let note = match lang {
                Locale::ZhCn => format!(
                    r#"备用直链：<a href="{ext_url}">{ext_url}</a>（Chromium / Firefox 通常会拦截网页直接打开内部地址，点不动属正常现象，按上方快捷键即可。）"#
                ),
                Locale::Ja => format!(
                    r#"直接リンク：<a href="{ext_url}">{ext_url}</a>（ブラウザの制限でクリックできない場合があります。上のショートカットで開いてください。）"#
                ),
                Locale::En => format!(
                    r#"Direct link: <a href="{ext_url}">{ext_url}</a> (browsers normally block web pages from opening internal URLs; use the shortcut above)."#
                ),
            };
            format!(
                r#"<h2><span class="step-num">1</span>{h2}</h2>
    <div class="url-row">
      <div class="url-badge" id="ext-url">{ext_url}</div>
      <button type="button" data-copy-target="ext-url" data-copy-status="copy-status">{copy_btn}</button>
      <span class="copy-status" id="copy-status" aria-live="polite"></span>
    </div>
    <p class="shortcut">{shortcut}</p>
    <p class="note">{note}</p>"#
            )
        }
    };

    let step2_heading = pick_for(
        lang,
        "完成扩展安装",
        "拡張機能をインストール",
        "Install the extension",
    );
    let step2_html = match params.mode {
        InstallMode::Crx => {
            let allowlist_block = match params.allowlist {
                Some(AllowlistState::Written) => match lang {
                    Locale::ZhCn => {
                        r#"<div class="callout warn">请先完全退出并重启浏览器，让白名单生效，然后再拖入安装。</div>"#
                    }
                    Locale::Ja => {
                        r#"<div class="callout warn">許可リストを有効にするため、ブラウザを完全に終了して再起動してからドラッグ＆ドロップしてください。</div>"#
                    }
                    Locale::En => {
                        r#"<div class="callout warn">Restart your browser completely so the allowlist takes effect before dragging in the package.</div>"#
                    }
                },
                Some(AllowlistState::Already) => match lang {
                    Locale::ZhCn => {
                        r#"<div class="callout ok">白名单已包含该扩展 ID，可直接进入下一步。</div>"#
                    }
                    Locale::Ja => {
                        r#"<div class="callout ok">この拡張機能 ID はすでに許可リストに登録されています。そのまま次へ進めます。</div>"#
                    }
                    Locale::En => {
                        r#"<div class="callout ok">This extension ID is already allowlisted. Proceed to the next step.</div>"#
                    }
                },
                Some(AllowlistState::Skipped) => match lang {
                    Locale::ZhCn => {
                        r#"<div class="callout">已跳过自动写入白名单；若浏览器拦截拖入安装，请回到应用写入白名单后重试。</div>"#
                    }
                    Locale::Ja => {
                        r#"<div class="callout">許可リストの自動書き込みをスキップしました。ブラウザにブロックされる場合はアプリから登録して再試行してください。</div>"#
                    }
                    Locale::En => {
                        r#"<div class="callout">Automatic allowlist write was skipped. If your browser blocks installation, return to the app to add it and retry.</div>"#
                    }
                },
                None => "",
            };
            let body = match lang {
                Locale::ZhCn => format!(
                    r#"打开 <code>{ext_url}</code> 扩展管理页，将 <code>{CRX_FILENAME}</code> 拖入页面并确认安装。"#
                ),
                Locale::Ja => format!(
                    r#"<code>{ext_url}</code> を開き、<code>{CRX_FILENAME}</code> をドラッグ＆ドロップしてインストールを確認してください。"#
                ),
                Locale::En => format!(
                    r#"Open <code>{ext_url}</code>, drag <code>{CRX_FILENAME}</code> onto the page, and confirm installation."#
                ),
            };
            let reveal_btn = pick_for(
                lang,
                "再次在文件夹中显示 .crx",
                "フォルダで .crx を表示",
                "Show .crx in folder",
            );
            let note = pick_for(
                lang,
                "提示：非域加入的 Windows 设备上，Chrome 可能会忽略 HKCU 白名单策略；若被拦截，请改用「解压目录（开发者模式）」方式安装。",
                "補足：ドメイン未参加の Windows では Chrome が HKCU ポリシーを無視する場合があります。ブロックされた場合は「展開フォルダ（デベロッパーモード）」を使用してください。",
                "Note: On non-domain-joined Windows PCs, Chrome may ignore HKCU allowlist policies. If blocked, use Unpacked folder (Developer mode) instead.",
            );
            format!(
                r#"{allowlist_block}<p>{body}</p>
    <div class="url-row">
      <button type="button" class="btn-secondary" data-reveal-mode="crx" data-reveal-status="reveal-status">{reveal_btn}</button>
      <span class="copy-status" id="reveal-status" aria-live="polite"></span>
    </div>
    <p class="note">{note}</p>"#
            )
        }
        InstallMode::Unpacked => {
            let path_text = unpacked_dir
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| format!("<config_dir>/extension/{UNPACKED_DIRNAME}"));
            let escaped_path = escape_html(&path_text);
            let body = pick_for(
                lang,
                "在扩展页右上角开启『开发人员模式』→ 点击『加载解压缩的扩展』→ 选择下方已同步的稳定目录（含 <code>manifest.json</code>）：",
                "拡張機能ページ右上で「デベロッパー モード」を有効化 →「パッケージ化されていない拡張機能を読み込む」→ 下の安定フォルダを選択（<code>manifest.json</code> を含む）：",
                "Enable Developer mode in the top-right corner → click Load unpacked → select the synced folder below (containing <code>manifest.json</code>):",
            );
            let copy_btn = pick_for(
                lang,
                "复制目录路径",
                "フォルダパスをコピー",
                "Copy folder path",
            );
            let reveal_btn = pick_for(lang, "打开所在文件夹", "フォルダを開く", "Open folder");
            let note = pick_for(
                lang,
                "升级便携版时，应用会自动把最新扩展文件同步到此稳定目录，不会导致浏览器中已加载的扩展失效。",
                "ポータブル版を更新すると最新の拡張ファイルがこの安定フォルダへ自動同期されるため、読み込み済みの拡張機能はそのまま維持されます。",
                "When updating a portable build, the app syncs updated extension files to this stable folder so Chrome/Edge keeps it loaded.",
            );
            format!(
                r#"<p>{body}</p>
    <div class="url-row">
      <div class="path-badge" id="unpacked-path">{escaped_path}</div>
    </div>
    <div class="url-row">
      <button type="button" data-copy-target="unpacked-path" data-copy-status="path-copy-status">{copy_btn}</button>
      <button type="button" class="btn-secondary" data-reveal-mode="unpacked" data-reveal-status="reveal-status">{reveal_btn}</button>
      <span class="copy-status" id="path-copy-status" aria-live="polite"></span>
      <span class="copy-status" id="reveal-status" aria-live="polite"></span>
    </div>
    <p class="note">{note}</p>"#
            )
        }
        InstallMode::Firefox => {
            let body = match lang {
                Locale::ZhCn => format!(
                    r#"正式版在 <code>about:addons</code> 安装签名 XPI（<code>{XPI_FILENAME}</code>）；开发测试可打开 <code>about:debugging#/runtime/this-firefox</code> 点击『临时载入附加组件』。"#
                ),
                Locale::Ja => format!(
                    r#"正式版は <code>about:addons</code> から署名済み XPI（<code>{XPI_FILENAME}</code>）をインストールします。テスト時は <code>about:debugging#/runtime/this-firefox</code> の「一時的なアドオンを読み込む」を使用できます。"#
                ),
                Locale::En => format!(
                    r#"Install the signed XPI (<code>{XPI_FILENAME}</code>) from <code>about:addons</code>. For testing, open <code>about:debugging#/runtime/this-firefox</code> and click Load Temporary Add-on."#
                ),
            };
            let reveal_btn = pick_for(
                lang,
                "再次在文件夹中显示 .xpi",
                "フォルダで .xpi を表示",
                "Show .xpi in folder",
            );
            format!(
                r#"<p>{body}</p>
    <div class="url-row">
      <button type="button" class="btn-secondary" data-reveal-mode="firefox" data-reveal-status="reveal-status">{reveal_btn}</button>
      <span class="copy-status" id="reveal-status" aria-live="polite"></span>
    </div>"#
            )
        }
        InstallMode::Userscript => {
            let copy_btn = pick_for(
                lang,
                "复制脚本源码",
                "スクリプトをコピー",
                "Copy script source",
            );
            let reveal_btn = pick_for(
                lang,
                "在文件夹中显示 .user.js",
                "フォルダで .user.js を表示",
                "Show .user.js in folder",
            );
            let direct_btn = pick_for(
                lang,
                "尝试直链安装 →",
                "直接インストールを試す →",
                "Try direct install →",
            );
            let warn = pick_for(
                lang,
                "若 Tampermonkey 卡在 <code>script_installation.php</code> 中转页（常见于开启本地代理或 MV3 环境），直接点「复制脚本源码」到 Tampermonkey「添加新脚本」粘贴保存，或通过「实用工具 → 从文件导入」导入本地 <code>.user.js</code>。若新标签页直接显示原始 JavaScript 代码，说明尚未安装或启用油猴扩展，请先完成第 1 步。",
                "Tampermonkey が <code>script_installation.php</code> で止まる場合（ローカルプロキシや MV3 環境で発生しやすい）、上の「スクリプトをコピー」を押して Tampermonkey の「新規スクリプトを追加」に貼り付けて保存するか、「ユーティリティ → ファイルからインポート」で <code>.user.js</code> を読み込んでください。生の JavaScript が表示される場合はスクリプトマネージャーが未導入または無効です。",
                "If Tampermonkey stalls on <code>script_installation.php</code> (common with local proxies or MV3), click Copy script source and paste it into Tampermonkey's Create a new script editor, or import the local <code>.user.js</code> via Utilities → Import from file. If a new tab displays raw JavaScript, confirm your userscript manager is installed and enabled (Step 1).",
            );
            format!(
                r#"<div class="url-row">
      <button type="button" id="copy-userscript-btn">{copy_btn}</button>
      <button type="button" class="btn-secondary" data-reveal-mode="userscript" data-reveal-status="reveal-status">{reveal_btn}</button>
      <a class="btn-secondary" href="{USERSCRIPT_ROUTE}" target="_blank" rel="noopener">{direct_btn}</a>
      <span class="copy-status" id="userscript-copy-status" aria-live="polite"></span>
      <span class="copy-status" id="reveal-status" aria-live="polite"></span>
    </div>
    <div class="callout warn">{warn}</div>"#
            )
        }
    };

    let step3_heading = pick_for(
        lang,
        "验证扩展连接",
        "拡張機能の接続を確認",
        "Verify extension connection",
    );
    let step3_body = pick_for(
        lang,
        "点击下方按钮将在新标签页打开 BOOTH 握手页并实时检测回传（最长等待 30 秒）。",
        "下のボタンを押すと新しいタブで BOOTH の確認ページが開き、応答を最大 30 秒待機します。",
        "Click below to open a BOOTH handshake page in a new tab and wait for the callback (up to 30 seconds).",
    );
    let ping_btn = pick_for(lang, "立即验证扩展连通", "接続をテスト", "Test connection");

    let js_i18n = serde_json::json!({
        "copied": pick_for(lang, "已复制", "コピーしました", "Copied"),
        "copyManual": pick_for(lang, "请手动复制", "手動でコピーしてください", "Copy manually"),
        "opening": pick_for(lang, "正在打开…", "開いています…", "Opening…"),
        "opened": pick_for(lang, "已在文件管理器中打开", "ファイルマネージャーで開きました", "Opened in file manager"),
        "notFound": pick_for(lang, "未找到对应文件，请确认已打包", "ファイルが見つかりません。パッケージを確認してください", "File not found; check bundled assets"),
        "openFailed": pick_for(lang, "打开失败，请确认应用仍在运行", "開けませんでした。アプリが起動中か確認してください", "Failed to open; check that the app is running"),
        "readingScript": pick_for(lang, "正在读取脚本…", "スクリプトを読み込み中…", "Loading script…"),
        "scriptCopied": pick_for(
            lang,
            "已复制源码，请在 Tampermonkey「添加新脚本」粘贴保存",
            "コピーしました。Tampermonkey の「新規スクリプトを追加」に貼り付けて保存してください",
            "Copied. Paste into Tampermonkey's new script editor and save.",
        ),
        "scriptCopyFail": pick_for(
            lang,
            "复制失败，请点击「在文件夹中显示 .user.js」手动导入",
            "コピーに失敗しました。「フォルダで .user.js を表示」から手動でインポートしてください",
            "Copy failed. Click Show .user.js in folder to import manually.",
        ),
        "scriptReadFail": pick_for(
            lang,
            "读取脚本失败，请确认应用仍在运行",
            "スクリプトの読み込みに失敗しました。アプリが起動中か確認してください",
            "Failed to read script. Check that the app is running.",
        ),
        "unknownClient": pick_for(lang, "未知扩展", "不明な拡張機能", "Unknown client"),
        "userscriptLabel": pick_for(lang, "油猴脚本", "ユーザースクリプト", "Userscript"),
        "helperPrefix": pick_for(lang, "助手 v", "Helper v", "helper v"),
        "listSep": pick_for(lang, "、", "、", ", "),
        "pingStarting": pick_for(
            lang,
            "正在发起握手请求，请在打开的 BOOTH 页面允许外部协议弹窗…",
            "確認リクエストを送信しています。開いた BOOTH ページで外部プロトコルを許可してください…",
            "Starting handshake; allow the external protocol prompt on the BOOTH tab…",
        ),
        "pingTimeout": pick_for(
            lang,
            "30 秒内未检测到扩展回传。请确认扩展已启用、允许在 booth.pm 运行并已允许外部协议弹窗。",
            "30 秒以内に応答がありませんでした。拡張機能が有効で、booth.pm での実行と外部プロトコル起動が許可されているか確認してください。",
            "No callback received within 30 seconds. Confirm the extension is enabled on booth.pm and external protocol prompts are allowed.",
        ),
        "pingOkPrefix": pick_for(lang, "已连通：", "接続済み：", "Connected: "),
        "pingIdentifiedFallback": pick_for(lang, "已识别扩展", "認識された拡張機能", "Extension detected"),
        "pingElapsedOpen": pick_for(lang, "（耗时 ", "（", " ("),
        "pingElapsedClose": pick_for(lang, "ms）", "ms）", "ms)"),
        "pingStartFailed": pick_for(
            lang,
            "无法发起握手，请确认 BOOTH Vault Toolhub 应用仍在运行。",
            "接続テストを開始できませんでした。BOOTH Vault Toolhub が起動中か確認してください。",
            "Unable to start handshake. Check that BOOTH Vault Toolhub is running.",
        ),
    })
    .to_string();

    format!(
        r#"<!doctype html>
<html lang="{html_lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{page_title}</title>
<style>
  :root {{
    color-scheme: light dark;
    --bg: #f6f7f9;
    --card: #ffffff;
    --border: #d9dee6;
    --text: #1b2230;
    --muted: #5a6578;
    --accent: #e05252;
    --accent-soft: #fdeeee;
    --badge-bg: #eef1f6;
    --warn-bg: #fff6e6;
    --warn-border: #e0a84b;
    --warn-text: #7a4f00;
    --ok-bg: #eaf8ef;
    --ok-border: #4ea86d;
    --ok-text: #1f5c35;
  }}
  @media (prefers-color-scheme: dark) {{
    :root {{
      --bg: #12151c;
      --card: #1a1f29;
      --border: #2e3646;
      --text: #edf0f5;
      --muted: #a0abbe;
      --accent: #f06e6e;
      --accent-soft: #3a2024;
      --badge-bg: #252c3b;
      --warn-bg: #332712;
      --warn-border: #b8842c;
      --warn-text: #ffd68c;
      --ok-bg: #162e20;
      --ok-border: #3f8f5b;
      --ok-text: #9de5b5;
    }}
  }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0;
    padding: 32px 16px;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
    line-height: 1.6;
  }}
  main {{
    max-width: 680px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }}
  header {{
    padding: 4px 4px 8px;
  }}
  h1 {{
    margin: 0 0 6px;
    font-size: 22px;
    font-weight: 700;
  }}
  .meta {{
    margin: 0;
    color: var(--muted);
    font-size: 14px;
  }}
  section {{
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 20px;
  }}
  h2 {{
    margin: 0 0 12px;
    font-size: 16px;
    font-weight: 600;
    display: flex;
    align-items: center;
    gap: 8px;
  }}
  .step-num {{
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: 999px;
    background: var(--accent);
    color: #fff;
    font-size: 13px;
    font-weight: 700;
    flex-shrink: 0;
  }}
  .url-row {{
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    margin: 12px 0;
  }}
  .url-badge {{
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 18px;
    font-weight: 700;
    padding: 10px 14px;
    border-radius: 8px;
    background: var(--badge-bg);
    border: 1px solid var(--border);
    user-select: all;
    word-break: break-all;
  }}
  .path-badge {{
    width: 100%;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 13px;
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--badge-bg);
    border: 1px solid var(--border);
    user-select: all;
    word-break: break-all;
  }}
  button, .btn-primary, .btn-secondary {{
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid var(--accent);
    background: var(--accent);
    color: #fff;
    font-size: 14px;
    font-weight: 600;
    padding: 10px 16px;
    border-radius: 8px;
    cursor: pointer;
    text-decoration: none;
  }}
  .btn-primary {{
    font-size: 15px;
    padding: 12px 20px;
  }}
  .btn-secondary {{
    background: var(--badge-bg);
    color: var(--text);
    border-color: var(--border);
  }}
  button:hover, .btn-primary:hover, .btn-secondary:hover {{ opacity: 0.92; }}
  button:disabled {{ opacity: 0.65; cursor: progress; }}
  .shortcut {{
    margin: 10px 0 8px;
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--accent-soft);
    font-size: 14px;
  }}
  kbd {{
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 13px;
    font-weight: 600;
    padding: 2px 6px;
    border-radius: 4px;
    background: var(--card);
    border: 1px solid var(--border);
  }}
  .note {{
    margin: 10px 0 0;
    font-size: 13px;
    color: var(--muted);
  }}
  .note a {{
    color: var(--accent);
  }}
  .callout {{
    margin: 0 0 12px;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--badge-bg);
    font-size: 14px;
  }}
  .callout.warn {{
    background: var(--warn-bg);
    border-color: var(--warn-border);
    color: var(--warn-text);
    font-weight: 600;
  }}
  .callout.ok {{
    background: var(--ok-bg);
    border-color: var(--ok-border);
    color: var(--ok-text);
    font-weight: 600;
  }}
  code {{
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.92em;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--badge-bg);
  }}
  p {{ margin: 0 0 8px; }}
  p:last-child {{ margin-bottom: 0; }}
  .copy-status {{
    font-size: 13px;
    color: var(--muted);
  }}
  #ping-result {{
    margin-top: 12px;
  }}
  .hidden {{
    display: none;
  }}
</style>
</head>
<body>
<main>
  <header>
    <h1>{page_title}</h1>
    <p class="meta">{header_meta}</p>
  </header>

  <section>
    {step1_html}
  </section>

  <section>
    <h2><span class="step-num">2</span>{step2_heading}</h2>
    {step2_html}
  </section>

  <section>
    <h2><span class="step-num">3</span>{step3_heading}</h2>
    <p>{step3_body}</p>
    <div class="url-row">
      <button type="button" id="ping-btn">{ping_btn}</button>
    </div>
    <div id="ping-result" class="callout hidden" aria-live="polite"></div>
  </section>
</main>
<script>
(function () {{
  var I18N = {js_i18n};
  function fallbackCopy(text) {{
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {{
      var ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    }} catch (e) {{
      document.body.removeChild(ta);
      return false;
    }}
  }}

  var copyButtons = document.querySelectorAll("[data-copy-target]");
  copyButtons.forEach(function (btn) {{
    btn.addEventListener("click", function () {{
      var target = document.getElementById(btn.getAttribute("data-copy-target"));
      var status = document.getElementById(btn.getAttribute("data-copy-status"));
      var text = (target && target.textContent) || "";
      if (navigator.clipboard && navigator.clipboard.writeText) {{
        navigator.clipboard.writeText(text).then(function () {{
          if (status) status.textContent = I18N.copied;
        }}, function () {{
          if (status) status.textContent = fallbackCopy(text) ? I18N.copied : I18N.copyManual;
        }});
      }} else if (status) {{
        status.textContent = fallbackCopy(text) ? I18N.copied : I18N.copyManual;
      }}
    }});
  }});

  var revealButtons = document.querySelectorAll("[data-reveal-mode]");
  revealButtons.forEach(function (btn) {{
    btn.addEventListener("click", function () {{
      var mode = btn.getAttribute("data-reveal-mode");
      var status = document.getElementById(btn.getAttribute("data-reveal-status"));
      btn.disabled = true;
      if (status) status.textContent = I18N.opening;
      fetch("{REVEAL_ROUTE}?mode=" + encodeURIComponent(mode), {{ method: "POST" }})
        .then(function (res) {{ return res.json(); }})
        .then(function (data) {{
          if (!status) return;
          if (data && data.revealed) {{
            status.textContent = I18N.opened;
          }} else {{
            status.textContent = I18N.notFound;
          }}
        }})
        .catch(function () {{
          if (status) status.textContent = I18N.openFailed;
        }})
        .finally(function () {{
          btn.disabled = false;
        }});
    }});
  }});

  var copyUserscriptBtn = document.getElementById("copy-userscript-btn");
  var userscriptCopyStatus = document.getElementById("userscript-copy-status");
  if (copyUserscriptBtn) {{
    copyUserscriptBtn.addEventListener("click", function () {{
      copyUserscriptBtn.disabled = true;
      if (userscriptCopyStatus) userscriptCopyStatus.textContent = I18N.readingScript;
      fetch("{USERSCRIPT_ROUTE}")
        .then(function (res) {{
          if (!res.ok) throw new Error("HTTP " + res.status);
          return res.text();
        }})
        .then(function (code) {{
          if (navigator.clipboard && navigator.clipboard.writeText) {{
            return navigator.clipboard.writeText(code).then(function () {{
              if (userscriptCopyStatus) userscriptCopyStatus.textContent = I18N.scriptCopied;
            }}, function () {{
              if (userscriptCopyStatus) userscriptCopyStatus.textContent = fallbackCopy(code)
                ? I18N.scriptCopied
                : I18N.scriptCopyFail;
            }});
          }}
          if (userscriptCopyStatus) userscriptCopyStatus.textContent = fallbackCopy(code)
            ? I18N.scriptCopied
            : I18N.scriptCopyFail;
        }})
        .catch(function () {{
          if (userscriptCopyStatus) userscriptCopyStatus.textContent = I18N.scriptReadFail;
        }})
        .finally(function () {{
          copyUserscriptBtn.disabled = false;
        }});
    }});
  }}

  var pingBtn = document.getElementById("ping-btn");
  var pingResult = document.getElementById("ping-result");
  var pollTimer = null;

  function setPingBox(cls, text) {{
    if (!pingResult) return;
    pingResult.className = "callout" + (cls ? " " + cls : "");
    pingResult.textContent = text;
  }}

  function formatClient(c) {{
    if (!c) return I18N.unknownClient;
    var base = c.handler && c.handler.trim()
      ? c.handler.trim()
      : c.kind === "firefox"
        ? "Firefox"
        : c.kind === "userscript"
          ? I18N.userscriptLabel
          : "Chromium";
    return c.version && c.version.trim() ? base + " (" + I18N.helperPrefix + c.version.trim() + ")" : base;
  }}

  if (pingBtn) {{
    pingBtn.addEventListener("click", function () {{
      if (pollTimer) {{
        clearInterval(pollTimer);
        pollTimer = null;
      }}
      pingBtn.disabled = true;
      setPingBox("", I18N.pingStarting);
      fetch("{START_PING_ROUTE}", {{ method: "POST" }})
        .then(function (res) {{
          if (!res.ok) throw new Error("HTTP " + res.status);
          return res.json();
        }})
        .then(function (data) {{
          if (!data || !data.nonce || !data.url) throw new Error("invalid response");
          window.open(data.url, "_blank", "noopener");
          var startedAt = Date.now();
          var nonce = data.nonce;
          var checking = false;
          pollTimer = setInterval(function () {{
            if (checking) return;
            if (Date.now() - startedAt >= 30000) {{
              clearInterval(pollTimer);
              pollTimer = null;
              pingBtn.disabled = false;
              setPingBox("warn", I18N.pingTimeout);
              return;
            }}
            checking = true;
            fetch("{PING_STATUS_ROUTE}?nonce=" + encodeURIComponent(nonce))
              .then(function (r) {{ return r.ok ? r.json() : null; }})
              .then(function (st) {{
                if (st && st.matched) {{
                  clearInterval(pollTimer);
                  pollTimer = null;
                  pingBtn.disabled = false;
                  var names = Array.isArray(st.clients) ? st.clients.map(formatClient).join(I18N.listSep) : I18N.pingIdentifiedFallback;
                  var ms = typeof st.elapsedMs === "number" ? I18N.pingElapsedOpen + st.elapsedMs + I18N.pingElapsedClose : "";
                  setPingBox("ok", I18N.pingOkPrefix + names + ms);
                }}
              }})
              .catch(function () {{}})
              .finally(function () {{ checking = false; }});
          }}, 800);
        }})
        .catch(function () {{
          pingBtn.disabled = false;
          setPingBox("warn", I18N.pingStartFailed);
        }});
    }});
  }}
}})();
</script>
</body>
</html>
"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use engine::deeplink::{ExtensionClientInfo, ExtensionClientKind, PingPayload};

    fn http_request(port: u16, method: &str, target: &str) -> (String, String, Vec<u8>) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let req = format!("{method} {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        stream.write_all(req.as_bytes()).unwrap();
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).unwrap();
        let sep = raw
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .expect("header terminator");
        let head = String::from_utf8_lossy(&raw[..sep]).into_owned();
        let body = raw[sep + 4..].to_vec();
        let status = head.lines().next().unwrap_or_default().to_string();
        (status, head, body)
    }

    fn spawn_test_server(ctx: ServerContext) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || accept_loop(listener, ctx));
        port
    }

    #[test]
    fn parses_enums_case_insensitively() {
        assert_eq!(InstallMode::parse("CRX"), Ok(InstallMode::Crx));
        assert_eq!(InstallMode::parse(" unpacked "), Ok(InstallMode::Unpacked));
        assert_eq!(InstallMode::parse("Firefox"), Ok(InstallMode::Firefox));
        assert_eq!(
            InstallMode::parse(" Userscript "),
            Ok(InstallMode::Userscript)
        );
        assert!(InstallMode::parse("safari").is_err());

        assert_eq!(parse_reveal_mode("mode=crx"), Some(InstallMode::Crx));
        assert_eq!(
            parse_reveal_mode("mode=UNPACKED"),
            Some(InstallMode::Unpacked)
        );
        assert_eq!(
            parse_reveal_mode("mode=firefox"),
            Some(InstallMode::Firefox)
        );
        assert_eq!(
            parse_reveal_mode("mode=userscript"),
            Some(InstallMode::Userscript)
        );
        assert_eq!(parse_reveal_mode("mode=safari"), None);
        assert_eq!(parse_reveal_mode("path=C:/Windows"), None);
        assert_eq!(parse_reveal_mode("mode=crx&mode=firefox"), None);

        assert_eq!(
            AllowlistState::parse("Written"),
            Ok(AllowlistState::Written)
        );
        assert_eq!(
            AllowlistState::parse("ALREADY"),
            Ok(AllowlistState::Already)
        );
        assert_eq!(
            AllowlistState::parse(" skipped "),
            Ok(AllowlistState::Skipped)
        );
        assert!(AllowlistState::parse("unknown").is_err());
    }

    #[test]
    fn install_params_whitelist_blocks_xss_and_renders_all_four_modes() {
        let xss = parse_install_params(
            "browser=<script>alert(1)</script>&mode=<b>bad</b>&allowlist=<i>x</i>",
        );
        assert_eq!(xss.browser, BrowserTarget::Edge);
        assert_eq!(xss.mode, InstallMode::Unpacked);
        assert_eq!(xss.allowlist, None);

        let evil_dir = Path::new(r"C:\test\<script>alert(9)</script>\chromium-unpacked");
        let unpacked_html = render_install_html(xss, Some(evil_dir));
        assert!(!unpacked_html.contains("<script>alert(1)</script>"));
        assert!(!unpacked_html.contains("<b>bad</b>"));
        assert!(!unpacked_html.contains("<i>x</i>"));
        assert!(!unpacked_html.contains("<script>alert(9)</script>"));
        assert!(unpacked_html.contains("&lt;script&gt;alert(9)&lt;/script&gt;"));
        assert!(unpacked_html.contains("edge://extensions"));
        assert!(unpacked_html.contains("复制目录路径"));
        assert!(unpacked_html.contains("打开所在文件夹"));
        assert!(unpacked_html.contains("立即验证扩展连通"));

        let crx = parse_install_params("browser=chrome&mode=crx&allowlist=written");
        let crx_html = render_install_html(crx, None);
        assert!(crx_html.contains("chrome://extensions"));
        assert!(crx_html.contains("再次在文件夹中显示 .crx"));
        assert!(crx_html.contains("请先完全退出并重启浏览器，让白名单生效"));
        assert!(crx_html.contains("立即验证扩展连通"));

        let ff = parse_install_params("browser=firefox");
        assert_eq!(ff.browser, BrowserTarget::Firefox);
        assert_eq!(ff.mode, InstallMode::Firefox);
        let ff_html = render_install_html(ff, None);
        assert!(ff_html.contains("about:addons"));
        assert!(ff_html.contains("about:debugging#/runtime/this-firefox"));
        assert!(ff_html.contains("再次在文件夹中显示 .xpi"));
        assert!(ff_html.contains("立即验证扩展连通"));

        let us = parse_install_params("browser=edge&mode=userscript");
        assert_eq!(us.mode, InstallMode::Userscript);
        let us_html = render_install_html(us, None);
        assert!(us_html.contains("https://www.tampermonkey.net/"));
        assert!(us_html.contains("https://violentmonkey.github.io/"));
        assert!(us_html.contains("复制脚本源码"));
        assert!(us_html.contains("在文件夹中显示 .user.js"));
        assert!(us_html.contains("尝试直链安装 →"));
        assert!(us_html.contains("script_installation.php"));
        assert!(us_html.contains(USERSCRIPT_ROUTE));
        assert!(us_html.contains("原始 JavaScript 代码"));
        assert!(us_html.contains("立即验证扩展连通"));
    }

    #[test]
    fn loopback_server_handles_routes_methods_userscript_and_live_ping() {
        let tmp_dir =
            std::env::temp_dir().join(format!("bvt-ext-server-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let script_path = tmp_dir.join(USERSCRIPT_FILENAME);
        let expected_bytes = b"// ==UserScript==\nconsole.log('bvt');\n".to_vec();
        std::fs::write(&script_path, &expected_bytes).unwrap();

        let pending = PendingPings::default();
        let port = spawn_test_server(ServerContext {
            pending_pings: pending.clone(),
            userscript_override: Some(script_path),
            unpacked_dir_override: Some(PathBuf::from(r"C:\<script>x</script>\chromium-unpacked")),
        });

        let (status, head, body) = http_request(port, "GET", "/install?browser=edge&mode=unpacked");
        assert!(status.contains("200 OK"), "unexpected status: {status}");
        assert!(head.contains("Content-Type: text/html; charset=utf-8"));
        assert!(head.contains("Cache-Control: no-store"));
        let html = String::from_utf8(body).unwrap();
        assert!(!html.contains("<script>x</script>"));
        assert!(html.contains("&lt;script&gt;x&lt;/script&gt;"));

        let (status, head, body) = http_request(port, "GET", USERSCRIPT_ROUTE);
        assert!(status.contains("200 OK"), "unexpected status: {status}");
        assert!(head.contains("Content-Type: text/javascript; charset=utf-8"));
        assert_eq!(body, expected_bytes);

        let (status, head, body) = http_request(port, "HEAD", USERSCRIPT_ROUTE);
        assert!(status.contains("200 OK"));
        assert!(head.contains(&format!("Content-Length: {}", expected_bytes.len())));
        assert!(body.is_empty());

        let (status, _, _) = http_request(port, "GET", "/unknown");
        assert!(status.contains("404 Not Found"));

        let (status, head, _) = http_request(port, "POST", INSTALL_ROUTE);
        assert!(status.contains("405 Method Not Allowed"));
        assert!(head.contains("Allow: GET, HEAD"));

        let (status, head, _) = http_request(port, "GET", START_PING_ROUTE);
        assert!(status.contains("405 Method Not Allowed"));
        assert!(head.contains("Allow: POST"));

        let (status, head, _) = http_request(port, "POST", PING_STATUS_ROUTE);
        assert!(status.contains("405 Method Not Allowed"));
        assert!(head.contains("Allow: GET, HEAD"));

        let (status, head, _) = http_request(port, "GET", "/reveal?mode=crx");
        assert!(status.contains("405 Method Not Allowed"));
        assert!(head.contains("Allow: POST"));

        let (status, _, _) = http_request(port, "POST", "/reveal?mode=safari");
        assert!(status.contains("400 Bad Request"));

        let (status, _, _) = http_request(port, "POST", "/reveal?path=C:/evil");
        assert!(status.contains("400 Bad Request"));

        let (status, _, _) = http_request(port, "GET", "/ping-status?nonce=bad");
        assert!(status.contains("400 Bad Request"));

        let (status, _, body) = http_request(port, "POST", START_PING_ROUTE);
        assert!(status.contains("200 OK"));
        let start_json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let nonce = start_json["nonce"].as_str().unwrap().to_string();
        assert_eq!(
            start_json["url"].as_str().unwrap(),
            format!("https://booth.pm/ja/items/0#bvt_ping={nonce}")
        );

        let (status, _, body) =
            http_request(port, "GET", &format!("{PING_STATUS_ROUTE}?nonce={nonce}"));
        assert!(status.contains("200 OK"));
        let before: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(before["matched"], serde_json::json!(false));

        let client = ExtensionClientInfo {
            kind: ExtensionClientKind::Chromium,
            version: Some("0.2.0".to_string()),
            handler: Some("Edge".to_string()),
        };
        assert!(
            pending
                .verify_ping(PingPayload {
                    nonce: nonce.clone(),
                    client: client.clone(),
                })
                .is_some()
        );

        let (status, _, body) =
            http_request(port, "GET", &format!("{PING_STATUS_ROUTE}?nonce={nonce}"));
        assert!(status.contains("200 OK"));
        let after: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(after["matched"], serde_json::json!(true));
        assert_eq!(after["clients"][0]["kind"], serde_json::json!("chromium"));
        assert_eq!(after["clients"][0]["handler"], serde_json::json!("Edge"));
        assert_eq!(after["clients"][0]["version"], serde_json::json!("0.2.0"));
        assert!(after["elapsedMs"].as_u64().is_some());

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn sync_dir_recursive_copies_new_files_and_prunes_stale_entries() {
        let base = std::env::temp_dir().join(format!("bvt-ext-sync-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let src = base.join("src");
        let dst = base.join("dst");

        std::fs::create_dir_all(src.join("src")).unwrap();
        std::fs::write(src.join("manifest.json"), br#"{"version":"2"}"#).unwrap();
        std::fs::write(src.join("src/content.js"), b"new-content").unwrap();

        std::fs::create_dir_all(dst.join("stale_dir")).unwrap();
        std::fs::write(dst.join("manifest.json"), br#"{"version":"1"}"#).unwrap();
        std::fs::write(dst.join("stale.txt"), b"old").unwrap();
        std::fs::write(dst.join("stale_dir/old.js"), b"old").unwrap();

        sync_dir_recursive(&src, &dst).unwrap();

        assert_eq!(
            std::fs::read_to_string(dst.join("manifest.json")).unwrap(),
            r#"{"version":"2"}"#
        );
        assert_eq!(
            std::fs::read_to_string(dst.join("src/content.js")).unwrap(),
            "new-content"
        );
        assert!(!dst.join("stale.txt").exists());
        assert!(!dst.join("stale_dir").exists());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn strip_extended_win_prefix_normalizes_verbatim_and_mixed_separators() {
        assert_eq!(
            strip_extended_win_prefix(r"\\?\E:\foo/bar\baz"),
            r"E:\foo\bar\baz"
        );
        assert_eq!(
            strip_extended_win_prefix(r"\\?\UNC\server\share/dir"),
            r"\\server\share\dir"
        );
        assert_eq!(
            strip_extended_win_prefix(r"E:\repo/gui\src-tauri/../../extension/dist"),
            r"E:\repo\gui\src-tauri\..\..\extension\dist"
        );
    }

    #[test]
    fn userscript_route_allows_cors_and_pna_preflight_only() {
        let tmp_dir =
            std::env::temp_dir().join(format!("bvt-ext-cors-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let script_path = tmp_dir.join(USERSCRIPT_FILENAME);
        let expected_bytes = b"// ==UserScript==\n// ok\n".to_vec();
        std::fs::write(&script_path, &expected_bytes).unwrap();

        let port = spawn_test_server(ServerContext {
            pending_pings: PendingPings::default(),
            userscript_override: Some(script_path),
            unpacked_dir_override: None,
        });

        let (status, head, body) = http_request(port, "OPTIONS", USERSCRIPT_ROUTE);
        assert!(status.contains("204 No Content"), "status={status}");
        assert!(head.contains("Access-Control-Allow-Origin: *"));
        assert!(head.contains("Access-Control-Allow-Methods: GET, HEAD, OPTIONS"));
        assert!(head.contains("Access-Control-Allow-Headers: *"));
        assert!(head.contains("Access-Control-Allow-Private-Network: true"));
        assert!(body.is_empty());

        let (status, head, body) = http_request(port, "GET", USERSCRIPT_ROUTE);
        assert!(status.contains("200 OK"), "status={status}");
        assert!(head.contains("Access-Control-Allow-Origin: *"));
        assert!(head.contains("Access-Control-Allow-Private-Network: true"));
        assert_eq!(body, expected_bytes);

        let (status, head, _) = http_request(port, "OPTIONS", REVEAL_ROUTE);
        assert!(status.contains("405 Method Not Allowed"), "status={status}");
        assert!(!head.contains("Access-Control-Allow-Origin"));

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
