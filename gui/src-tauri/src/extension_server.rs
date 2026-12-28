use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use crate::extension_policy::BrowserTarget;

pub const USERSCRIPT_ROUTE: &str = "/booth-vault-toolhub-helper.user.js";
pub const INSTALL_ROUTE: &str = "/install";

const IO_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_REQUEST_HEAD_BYTES: usize = 8192;
const MAX_CONCURRENT_CONNS: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstallMode {
    Crx,
    Unpacked,
    Firefox,
}

impl InstallMode {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "crx" => Ok(Self::Crx),
            "unpacked" => Ok(Self::Unpacked),
            "firefox" => Ok(Self::Firefox),
            other => Err(format!("不支持的安装模式：{other}")),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Crx => "crx",
            Self::Unpacked => "unpacked",
            Self::Firefox => "firefox",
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
            other => Err(format!("不支持的白名单状态：{other}")),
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

#[derive(Default)]
pub struct ExtensionLoopbackServer(Mutex<Option<u16>>);

impl ExtensionLoopbackServer {
    pub fn ensure_started(&self) -> Result<u16, String> {
        let mut guard = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(port) = *guard {
            return Ok(port);
        }
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("启动本地扩展辅助服务失败: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("读取本地扩展辅助服务端口失败: {e}"))?
            .port();
        std::thread::Builder::new()
            .name("bvt-ext-loopback".to_string())
            .spawn(move || accept_loop(listener, None))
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
            "http://127.0.0.1:{port}{INSTALL_ROUTE}?browser={}&mode={}",
            browser.as_str(),
            mode.as_str()
        );
        if let Some(state) = allowlist {
            url.push_str("&allowlist=");
            url.push_str(state.as_str());
        }
        Ok(url)
    }
}

pub fn resolve_userscript_path() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe()
        && let Some(exe_dir) = exe.parent()
    {
        candidates.push(
            exe_dir
                .join("extension")
                .join("booth-vault-toolhub-helper.user.js"),
        );
        candidates.push(exe_dir.join("booth-vault-toolhub-helper.user.js"));
        #[cfg(target_os = "macos")]
        {
            candidates.push(
                exe_dir
                    .join("..")
                    .join("Resources")
                    .join("extension")
                    .join("booth-vault-toolhub-helper.user.js"),
            );
        }
    }
    candidates.push(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../extension/dist/booth-vault-toolhub-helper.user.js"),
    );
    candidates.into_iter().find(|path| path.is_file())
}

struct ActiveConnGuard(Arc<AtomicUsize>);

impl Drop for ActiveConnGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

fn accept_loop(listener: TcpListener, userscript_override: Option<PathBuf>) {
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
        let override_clone = userscript_override.clone();
        let _ = std::thread::Builder::new()
            .name("bvt-ext-conn".to_string())
            .spawn(move || {
                let _guard = ActiveConnGuard(active_clone);
                handle_connection(stream, override_clone.as_deref());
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct InstallParams {
    browser: BrowserTarget,
    mode: InstallMode,
    allowlist: Option<AllowlistState>,
}

// 仅接受白名单枚举值，绝不把原始 query 回显到 HTML。
fn parse_install_params(query: &str) -> InstallParams {
    let mut browser_raw = None;
    let mut mode_raw = None;
    let mut allowlist_raw = None;
    for pair in query.split('&') {
        if let Some((key, value)) = pair.split_once('=') {
            match key {
                "browser" => browser_raw = Some(value),
                "mode" => mode_raw = Some(value),
                "allowlist" => allowlist_raw = Some(value),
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
    InstallParams {
        browser,
        mode,
        allowlist,
    }
}

fn handle_connection(mut stream: TcpStream, userscript_override: Option<&Path>) {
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

    let without_fragment = target.split('#').next().unwrap_or(target);
    let (path, query) = without_fragment
        .split_once('?')
        .unwrap_or((without_fragment, ""));

    match path {
        USERSCRIPT_ROUTE => {
            let resolved = userscript_override
                .map(Path::to_path_buf)
                .or_else(resolve_userscript_path);
            let Some(file_path) = resolved else {
                write_response(
                    &mut stream,
                    "404 Not Found",
                    "text/plain; charset=utf-8",
                    &[],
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
                    &[],
                    &bytes,
                    head_only,
                ),
                Err(_) => write_response(
                    &mut stream,
                    "404 Not Found",
                    "text/plain; charset=utf-8",
                    &[],
                    b"Userscript unreadable",
                    head_only,
                ),
            }
        }
        INSTALL_ROUTE => {
            let params = parse_install_params(query);
            let html = render_install_html(params);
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
                head_only,
            );
        }
    }
}

fn render_install_html(params: InstallParams) -> String {
    let browser_name = match params.browser {
        BrowserTarget::Edge => "Microsoft Edge",
        BrowserTarget::Chrome => "Google Chrome",
        BrowserTarget::Firefox => "Mozilla Firefox",
    };
    let ext_url = params.browser.extensions_url();
    let mode_label = match params.mode {
        InstallMode::Crx => "CRX 离线包",
        InstallMode::Unpacked => "解压目录（开发者模式）",
        InstallMode::Firefox => "Firefox 附加组件",
    };

    let step2_html = match params.mode {
        InstallMode::Crx => {
            let allowlist_block = match params.allowlist {
                Some(AllowlistState::Written) => {
                    r#"<div class="callout warn">请先完全退出并重启浏览器，让白名单生效，然后再拖入安装。</div>"#
                }
                Some(AllowlistState::Already) => {
                    r#"<div class="callout ok">白名单已包含该扩展 ID，可直接进入下一步。</div>"#
                }
                Some(AllowlistState::Skipped) => {
                    r#"<div class="callout">已跳过自动写入白名单；若浏览器拦截拖入安装，请回到应用写入白名单后重试。</div>"#
                }
                None => "",
            };
            format!(
                r#"{allowlist_block}<p>打开 <code>{ext_url}</code> 扩展管理页，将下载或导出的 <code>.crx</code> 文件拖入页面并确认安装。</p><p class="note">提示：非域加入的 Windows 设备上，Chrome 可能会忽略 HKCU 白名单策略；若被拦截，请改用「解压目录（开发者模式）」方式安装。</p>"#
            )
        }
        InstallMode::Unpacked => {
            "<p>在扩展页右上角开启『开发人员模式』→ 点击『加载解压缩的扩展』→ 选择解压后的 <code>chromium-unpacked</code> 目录（含 <code>manifest.json</code>）。</p>".to_string()
        }
        InstallMode::Firefox => {
            "<p>正式版在 <code>about:addons</code> 安装签名 XPI；开发测试可打开 <code>about:debugging#/runtime/this-firefox</code> 点击『临时载入附加组件』。</p>".to_string()
        }
    };

    format!(
        r#"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BOOTH Vault Toolhub · 浏览器扩展安装引导</title>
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
  button {{
    border: 1px solid var(--accent);
    background: var(--accent);
    color: #fff;
    font-size: 14px;
    font-weight: 600;
    padding: 10px 16px;
    border-radius: 8px;
    cursor: pointer;
  }}
  button:hover {{ opacity: 0.92; }}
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
</style>
</head>
<body>
<main>
  <header>
    <h1>BOOTH Vault Toolhub · 浏览器扩展安装引导</h1>
    <p class="meta">目标浏览器：{browser_name} · 安装方式：{mode_label}</p>
  </header>

  <section>
    <h2><span class="step-num">1</span>打开浏览器扩展管理页</h2>
    <div class="url-row">
      <div class="url-badge" id="ext-url">{ext_url}</div>
      <button type="button" id="copy-btn">复制地址</button>
      <span class="copy-status" id="copy-status" aria-live="polite"></span>
    </div>
    <p class="shortcut">复制后按 <kbd>Ctrl+L</kbd> → <kbd>Ctrl+V</kbd> → <kbd>Enter</kbd> 直达扩展页（macOS 使用 <kbd>Cmd+L</kbd> / <kbd>Cmd+V</kbd>）。</p>
    <p class="note">备用直链：<a href="{ext_url}">{ext_url}</a>（Chromium / Firefox 通常会拦截网页直接打开内部地址，点不动属正常现象，按上方快捷键即可。）</p>
  </section>

  <section>
    <h2><span class="step-num">2</span>完成扩展安装</h2>
    {step2_html}
  </section>

  <section>
    <h2><span class="step-num">3</span>验证扩展连接</h2>
    <p>回到 BOOTH Vault Toolhub，点击对应安装行的『等待扩展连接』胶囊即可实时验证连通性。</p>
  </section>
</main>
<script>
(function () {{
  var urlEl = document.getElementById("ext-url");
  var btn = document.getElementById("copy-btn");
  var status = document.getElementById("copy-status");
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
  btn.addEventListener("click", function () {{
    var text = urlEl.textContent || "";
    if (navigator.clipboard && navigator.clipboard.writeText) {{
      navigator.clipboard.writeText(text).then(function () {{
        status.textContent = "已复制";
      }}, function () {{
        status.textContent = fallbackCopy(text) ? "已复制" : "请手动复制";
      }});
    }} else {{
      status.textContent = fallbackCopy(text) ? "已复制" : "请手动复制";
    }}
  }});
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

    fn spawn_test_server(userscript: Option<PathBuf>) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || accept_loop(listener, userscript));
        port
    }

    #[test]
    fn parses_enums_case_insensitively() {
        assert_eq!(InstallMode::parse("CRX"), Ok(InstallMode::Crx));
        assert_eq!(InstallMode::parse(" unpacked "), Ok(InstallMode::Unpacked));
        assert_eq!(InstallMode::parse("Firefox"), Ok(InstallMode::Firefox));
        assert!(InstallMode::parse("safari").is_err());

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
    fn install_params_whitelist_blocks_xss_and_defaults_safely() {
        let xss = parse_install_params(
            "browser=<script>alert(1)</script>&mode=<b>bad</b>&allowlist=<i>x</i>",
        );
        assert_eq!(xss.browser, BrowserTarget::Edge);
        assert_eq!(xss.mode, InstallMode::Unpacked);
        assert_eq!(xss.allowlist, None);

        let html = render_install_html(xss);
        assert!(!html.contains("<script>alert(1)</script>"));
        assert!(!html.contains("<b>bad</b>"));
        assert!(!html.contains("<i>x</i>"));
        assert!(html.contains("edge://extensions"));
        assert!(html.contains("chromium-unpacked"));

        let ff = parse_install_params("browser=firefox");
        assert_eq!(ff.browser, BrowserTarget::Firefox);
        assert_eq!(ff.mode, InstallMode::Firefox);
        let ff_html = render_install_html(ff);
        assert!(ff_html.contains("about:addons"));
        assert!(ff_html.contains("about:debugging#/runtime/this-firefox"));
    }

    #[test]
    fn loopback_server_handles_routes_methods_and_userscript_bytes() {
        let tmp_dir =
            std::env::temp_dir().join(format!("bvt-ext-server-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let script_path = tmp_dir.join("booth-vault-toolhub-helper.user.js");
        let expected_bytes = b"// ==UserScript==\nconsole.log('bvt');\n".to_vec();
        std::fs::write(&script_path, &expected_bytes).unwrap();

        let port = spawn_test_server(Some(script_path));

        let (status, head, body) = http_request(
            port,
            "GET",
            "/install?browser=edge&mode=crx&allowlist=written",
        );
        assert!(status.contains("200 OK"), "unexpected status: {status}");
        assert!(head.contains("Content-Type: text/html; charset=utf-8"));
        assert!(head.contains("Cache-Control: no-store"));
        let html = String::from_utf8(body).unwrap();
        assert!(html.contains("edge://extensions"));
        assert!(html.contains("请先完全退出并重启浏览器，让白名单生效"));
        assert!(html.contains("等待扩展连接"));

        let (status, head, body) = http_request(port, "GET", USERSCRIPT_ROUTE);
        assert!(status.contains("200 OK"), "unexpected status: {status}");
        assert!(head.contains("Content-Type: text/javascript; charset=utf-8"));
        assert!(head.contains("Cache-Control: no-store"));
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

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
