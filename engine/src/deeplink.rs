//! BOOTH deeplink 单文件下载核心（ADR-0001 v1.1，模型 B 主路径 + handoff 校验）。
//!
//! 行为与安全契约：
//!   - 预签名 `dlurl` 与 https deeplink 一律封装为 `SecretUrl`，不落盘、不进日志或错误串；
//!   - `client` 查询参数严禁删改（#118 E1-7 实测缺失返回 400）；
//!   - 下载直链仅允许 `https://*.booth.pm`（#118 E1-2/E1-5 实测 `s6.booth.pm` / `cdn-s6.booth.pm`）；
//!   - 下载客户端禁止跟随重定向且不设总超时：`301/302 -> booth.pm/downloadables/*` 识别为过期
//!     （#118 E1-4 实测），模型 B 最多自动重取 1 次，无 Cookie handoff 不重取；
//!   - 付费/已购路径在 #118 E1-6 核验前保持 fail-closed（`order_id` 非空、元数据不可得或非确定免费即拒）。

use std::collections::hash_map::RandomState;
use std::fmt;
use std::hash::{BuildHasher, Hasher};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::Url;
use reqwest::blocking::{Client, Response};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::clean::sanitize_filename;
use crate::config::AppConfig;
use crate::cover::{COVER_FILENAME, download_cover, looks_html};
use crate::download::{
    self, DownloadError, TransferProgress, part_path, sleep_rate_limit, stream_response_to_part,
};
use crate::fetch::{ItemJson, fetch_item, parse_price, thumb_from_json};
use crate::http::{cf_mitigation, collect_diag_headers};
use crate::integrity::{PackageHealth, package_health_of};
use crate::organize::{is_locally_valid, target_folder, write_booth_txt};
use crate::session::{
    default_headers, is_login_redirect, make_download_no_redirect, make_session,
    make_session_no_redirect,
};

pub const TOOL_SCHEME: &str = "booth-vault-toolhub";
pub const OFFICIAL_HANDOFF_SCHEME: &str = "booth-library-manager";
pub const MAX_DEEPLINK_URL_LEN: usize = 2048;
pub const MAX_HANDOFF_URL_LEN: usize = 4096;
pub const MAX_PING_URL_LEN: usize = 512;
pub const DEFAULT_TTL_SECS: u64 = 180;
pub const TTL_SAFETY_MARGIN_SECS: u64 = 10;
pub const MAX_EXCHANGE_RETRIES_ON_EXPIRED: usize = 1;

static PING_NONCE_SEQ: AtomicU64 = AtomicU64::new(1);

const MAX_DIAG_BODY_BYTES: usize = 8192;

const RESERVED_WIN_NAMES: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

#[derive(Clone, PartialEq, Eq)]
pub struct SecretUrl(String);

impl SecretUrl {
    pub(crate) fn new(raw: String) -> Self {
        Self(raw)
    }

    pub(crate) fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for SecretUrl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("REDACTED")
    }
}

impl fmt::Display for SecretUrl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("REDACTED")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeeplinkKind {
    HttpsDeeplink,
    OfficialHandoff,
    ToolScheme,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpsDeeplink {
    pub url: SecretUrl,
    pub downloadable_id: String,
    pub variation_id: Option<String>,
    pub client: String,
    pub display_label: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExtensionClientKind {
    Chromium,
    Firefox,
    Userscript,
}

impl ExtensionClientKind {
    pub fn parse_client_kind(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "chromium" => Some(Self::Chromium),
            "firefox" => Some(Self::Firefox),
            "userscript" => Some(Self::Userscript),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Chromium => "chromium",
            Self::Firefox => "firefox",
            Self::Userscript => "userscript",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionClientInfo {
    pub kind: ExtensionClientKind,
    pub version: Option<String>,
    pub handler: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PingPayload {
    pub nonce: String,
    pub client: ExtensionClientInfo,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandoffPayload {
    pub dlurl: SecretUrl,
    pub downloadable_filename: Option<String>,
    pub item_id: Option<String>,
    pub variation_id: Option<String>,
    pub downloadable_id: Option<String>,
    pub client: Option<ExtensionClientInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeeplinkTarget {
    Https(HttpsDeeplink),
    Handoff(HandoffPayload),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeeplinkInput {
    pub kind: DeeplinkKind,
    pub label: String,
    pub target: DeeplinkTarget,
}

impl DeeplinkInput {
    pub fn from_https(link: HttpsDeeplink) -> Self {
        Self {
            kind: DeeplinkKind::HttpsDeeplink,
            label: link.display_label.clone(),
            target: DeeplinkTarget::Https(link),
        }
    }

    pub fn from_handoff(payload: HandoffPayload) -> Self {
        let label = match (&payload.item_id, &payload.downloadable_id) {
            (Some(id), _) => format!("booth-library-manager://item-import#{id}"),
            (None, Some(dl_id)) => format!("booth-library-manager://item-import#dl{dl_id}"),
            (None, None) => "booth-library-manager://item-import".to_string(),
        };
        Self {
            kind: DeeplinkKind::OfficialHandoff,
            label,
            target: DeeplinkTarget::Handoff(payload),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TtlBudget {
    fetched_at: SystemTime,
    expires_at: SystemTime,
    margin: Duration,
}

impl TtlBudget {
    pub fn from_dlurl(dlurl: &SecretUrl, now: SystemTime) -> Self {
        let margin = Duration::from_secs(TTL_SAFETY_MARGIN_SECS);
        let expires_at = parse_amz_expiry(dlurl.expose())
            .unwrap_or_else(|| now + Duration::from_secs(DEFAULT_TTL_SECS));
        Self {
            fetched_at: now,
            expires_at,
            margin,
        }
    }

    pub fn with_margin(mut self, margin: Duration) -> Self {
        self.margin = margin;
        self
    }

    pub fn fetched_at(&self) -> SystemTime {
        self.fetched_at
    }

    pub fn expires_at(&self) -> SystemTime {
        self.expires_at
    }

    pub fn remaining(&self, now: SystemTime) -> Duration {
        let Some(deadline) = self.expires_at.checked_sub(self.margin) else {
            return Duration::ZERO;
        };
        deadline.duration_since(now).unwrap_or(Duration::ZERO)
    }

    pub fn is_expired(&self, now: SystemTime) -> bool {
        self.remaining(now).is_zero()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeeplinkError {
    InvalidUrl(&'static str),
    MissingClient,
    InvalidFilename,
    PaidUnsupported,
    MetadataMissing,
    MetadataFetchFailed(String),
    SessionInvalid,
    Blocked { status: u16, cf: bool },
    Expired { can_retry: bool },
    UnexpectedResponse { status: u16, reason: &'static str },
    Network(String),
    Io(String),
    CorruptDownload(String),
    Cancelled,
}

impl DeeplinkError {
    pub fn user_message(&self) -> String {
        use crate::i18n::{Locale, current_locale, pick};
        match self {
            Self::InvalidUrl(reason) => format!(
                "{}{reason}",
                pick(
                    "无效的 BOOTH deeplink 链接：",
                    "無効な BOOTH deeplink リンク：",
                    "Invalid BOOTH deeplink URL: ",
                )
            ),
            Self::MissingClient => pick(
                "BOOTH deeplink 缺少必需的 client 参数，请从商品页重新复制完整链接",
                "BOOTH deeplink に必須の client パラメータがありません。商品ページから完全なリンクをコピーしてください",
                "BOOTH deeplink is missing the required client parameter. Copy the full link from the item page.",
            )
            .to_string(),
            Self::InvalidFilename => pick(
                "BOOTH handoff 文件名包含非法路径字符，已拒绝下载",
                "BOOTH handoff のファイル名に不正なパス文字が含まれているため拒否しました",
                "BOOTH handoff filename contains invalid path characters; download rejected",
            )
            .to_string(),
            Self::PaidUnsupported => pick(
                "暂不支持通过 deeplink 下载付费或已购商品，请在浏览器或官方 BOOTH Library Manager 下载",
                "deeplink 経由の有料・購入済み商品のダウンロードは未対応です。ブラウザまたは公式 BOOTH Library Manager を使用してください",
                "Paid or purchased items cannot be downloaded via deeplink. Use your browser or the official BOOTH Library Manager.",
            )
            .to_string(),
            Self::MetadataMissing => pick(
                "缺少商品元数据（item_id），无法确认是否免费或已购，已按安全策略拒绝下载；请在浏览器或官方 BOOTH Library Manager 下载",
                "商品メタデータ（item_id）がないため無料・購入済みを判定できず、安全のため拒否しました。ブラウザまたは公式 BOOTH Library Manager を使用してください",
                "Missing item metadata (item_id); cannot verify free/purchased status. Download rejected for safety. Use your browser or the official BOOTH Library Manager.",
            )
            .to_string(),
            Self::MetadataFetchFailed(detail) => match current_locale() {
                Locale::ZhCn => {
                    format!("无法获取商品元数据以确认免费/已购属性，已拒绝下载（{detail}）")
                }
                Locale::Ja => format!(
                    "商品メタデータを取得できず無料・購入済みを判定できないため拒否しました（{detail}）"
                ),
                Locale::En => format!(
                    "Failed to fetch item metadata to verify free/purchased status; download rejected ({detail})"
                ),
            },
            Self::SessionInvalid => pick(
                "BOOTH 登录态无效或已过期，请到设置页更新 Cookie（CLI/MCP 用 --cookie）",
                "BOOTH のログイン状態が無効または期限切れです。設定画面で Cookie を更新してください（CLI/MCP は --cookie）",
                "BOOTH session is invalid or expired. Update your Cookie in Settings (or use --cookie in CLI/MCP).",
            )
            .to_string(),
            Self::Blocked { status, cf: true } => match current_locale() {
                Locale::ZhCn => {
                    format!("触发 Cloudflare 风控拦截（HTTP {status}），已立即停止，请稍后再试")
                }
                Locale::Ja => format!(
                    "Cloudflare による保護が発動しました（HTTP {status}）。処理を停止しました。時間をおいて再試行してください"
                ),
                Locale::En => format!(
                    "Blocked by Cloudflare protection (HTTP {status}). Stopped immediately; try again later."
                ),
            },
            Self::Blocked { status, cf: false } => match current_locale() {
                Locale::ZhCn => {
                    format!("BOOTH 拒绝了请求或触发限流（HTTP {status}），已立即停止，请稍后再试")
                }
                Locale::Ja => format!(
                    "BOOTH がリクエストを拒否またはレート制限しました（HTTP {status}）。処理を停止しました。時間をおいて再試行してください"
                ),
                Locale::En => format!(
                    "BOOTH rejected or rate-limited the request (HTTP {status}). Stopped immediately; try again later."
                ),
            },
            Self::Expired { can_retry: true } => pick(
                "预签名下载链接已过期，正在尝试重新获取",
                "署名付きダウンロードリンクの期限が切れました。再取得を試みています",
                "Presigned download URL expired; attempting to refresh",
            )
            .to_string(),
            Self::Expired { can_retry: false } => pick(
                "预签名下载链接已过期，请回到浏览器商品页重新点击下载按钮",
                "署名付きダウンロードリンクの期限が切れました。ブラウザの商品ページでダウンロードボタンをもう一度押してください",
                "Presigned download URL expired. Click Download again on the BOOTH item page in your browser.",
            )
            .to_string(),
            Self::UnexpectedResponse { status, reason } => match current_locale() {
                Locale::ZhCn => format!("BOOTH 返回了非预期响应（HTTP {status}）：{reason}"),
                Locale::Ja => format!("BOOTH から予期しない応答が返されました（HTTP {status}）：{reason}"),
                Locale::En => format!("Unexpected response from BOOTH (HTTP {status}): {reason}"),
            },
            Self::Network(detail) => format!(
                "{}{detail}",
                pick(
                    "网络请求失败（请检查网络或代理）：",
                    "ネットワークリクエストに失敗しました（接続またはプロキシを確認してください）：",
                    "Network request failed (check your connection or proxy): ",
                )
            ),
            Self::Io(detail) => format!(
                "{}{detail}",
                pick(
                    "本地文件操作失败：",
                    "ローカルファイル操作に失敗しました：",
                    "Local file operation failed: ",
                )
            ),
            Self::CorruptDownload(detail) => detail.clone(),
            Self::Cancelled => pick(
                "已取消下载",
                "ダウンロードをキャンセルしました",
                "Download canceled",
            )
            .to_string(),
        }
    }
}

impl fmt::Display for DeeplinkError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.user_message())
    }
}

impl std::error::Error for DeeplinkError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExchangeOutcome {
    Handoff(HandoffPayload),
    DirectUrl(SecretUrl),
}

pub struct DeeplinkDownloadOptions<'a> {
    pub out_root: &'a Path,
    pub dry_run: bool,
    pub rate_limit: f64,
    pub keep_failed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeeplinkOutcome {
    pub label: String,
    pub item_id: Option<String>,
    pub filename: String,
    pub target_dir: PathBuf,
    pub dest_file: PathBuf,
    pub skipped: bool,
    pub dry_run: bool,
    pub retried_on_expiry: bool,
}

pub fn is_booth_host(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    host == "booth.pm" || (host.ends_with(".booth.pm") && valid_booth_subdomain(&host))
}

fn is_download_cdn_host(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if !host.ends_with(".booth.pm") || host.len() <= ".booth.pm".len() {
        return false;
    }
    valid_dns_domain(&host)
}

fn valid_booth_subdomain(host: &str) -> bool {
    !host.is_empty()
        && host.split('.').all(|label| {
            !label.is_empty()
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
}

fn valid_dns_domain(host: &str) -> bool {
    !host.is_empty()
        && host.split('.').all(|label| {
            !label.is_empty()
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn is_ascii_digits(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit())
}

fn has_control_or_whitespace(raw: &str) -> bool {
    raw.chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == '\0')
}

fn extract_domain(url: &Url) -> Option<String> {
    let raw_host = url.host_str()?;
    let trimmed = raw_host.trim_end_matches('.');
    if trimmed.is_empty() || trimmed.starts_with('[') || trimmed.parse::<std::net::IpAddr>().is_ok()
    {
        return None;
    }
    Some(trimmed.to_ascii_lowercase())
}

pub fn validate_download_url(raw: &str) -> Result<SecretUrl, DeeplinkError> {
    use crate::i18n::pick;
    if raw.is_empty() || raw.len() > MAX_HANDOFF_URL_LEN || has_control_or_whitespace(raw) {
        return Err(DeeplinkError::InvalidUrl(pick(
            "下载直链为空、超长或包含非法字符",
            "ダウンロード URL が空、長すぎる、または不正な文字を含んでいます",
            "Download URL is empty, too long, or contains invalid characters",
        )));
    }
    let url = Url::parse(raw).map_err(|_| {
        DeeplinkError::InvalidUrl(pick(
            "下载直链格式无效",
            "ダウンロード URL の形式が無効です",
            "Download URL format is invalid",
        ))
    })?;
    if url.scheme() != "https" {
        return Err(DeeplinkError::InvalidUrl(pick(
            "下载直链仅允许 https 协议",
            "ダウンロード URL は https のみ許可されます",
            "Download URL must use https",
        )));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(DeeplinkError::InvalidUrl(pick(
            "下载直链不允许携带认证信息",
            "ダウンロード URL に認証情報は含められません",
            "Download URL must not include credentials",
        )));
    }
    if url.port().is_some_and(|p| p != 443) {
        return Err(DeeplinkError::InvalidUrl(pick(
            "下载直链不允许非标准端口",
            "ダウンロード URL に非標準ポートは指定できません",
            "Download URL must not use a non-standard port",
        )));
    }
    let Some(lower) = extract_domain(&url) else {
        return Err(DeeplinkError::InvalidUrl(pick(
            "下载直链不允许 IP 地址或空主机",
            "ダウンロード URL に IP アドレスや空ホストは指定できません",
            "Download URL must not use an IP address or empty host",
        )));
    };
    if lower == "localhost" || lower.ends_with(".localhost") || lower.ends_with(".local") {
        return Err(DeeplinkError::InvalidUrl(pick(
            "下载直链不允许本地主机地址",
            "ダウンロード URL にローカルホストは指定できません",
            "Download URL must not point to localhost",
        )));
    }
    if !is_download_cdn_host(&lower) {
        return Err(DeeplinkError::InvalidUrl(pick(
            "下载直链域名不在 *.booth.pm 白名单内",
            "ダウンロード URL のドメインが *.booth.pm 許可リスト外です",
            "Download URL host is not within *.booth.pm",
        )));
    }
    Ok(SecretUrl::new(raw.to_string()))
}

pub fn parse_https_deeplink(raw: &str) -> Result<HttpsDeeplink, DeeplinkError> {
    if raw.is_empty() || raw.len() > MAX_DEEPLINK_URL_LEN || has_control_or_whitespace(raw) {
        return Err(DeeplinkError::InvalidUrl(
            "deeplink 为空、超过 2048 字符上限或包含非法字符",
        ));
    }
    let url = Url::parse(raw).map_err(|_| DeeplinkError::InvalidUrl("deeplink URL 格式无效"))?;
    if url.scheme() != "https" {
        return Err(DeeplinkError::InvalidUrl("deeplink 仅允许 https 协议"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(DeeplinkError::InvalidUrl("deeplink 不允许携带认证信息"));
    }
    if url.port().is_some_and(|p| p != 443) {
        return Err(DeeplinkError::InvalidUrl("deeplink 不允许非标准端口"));
    }
    let Some(host_lower) = extract_domain(&url) else {
        return Err(DeeplinkError::InvalidUrl("deeplink 不允许 IP 地址或空主机"));
    };
    if !is_booth_host(&host_lower) {
        return Err(DeeplinkError::InvalidUrl(
            "deeplink 域名不在 booth.pm 白名单内",
        ));
    }

    let segments: Vec<&str> = url.path().split('/').filter(|s| !s.is_empty()).collect();
    if segments.len() != 3
        || !segments[0].eq_ignore_ascii_case("downloadables")
        || !is_ascii_digits(segments[1])
        || !segments[2].eq_ignore_ascii_case("deeplink")
    {
        return Err(DeeplinkError::InvalidUrl(
            "deeplink 路径必须为 /downloadables/<数字ID>/deeplink",
        ));
    }
    let downloadable_id = segments[1].to_string();

    let mut client_val: Option<String> = None;
    let mut variation_id: Option<String> = None;
    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "client" => {
                let val = v.trim();
                if !val.is_empty() {
                    if val.chars().any(char::is_control) {
                        return Err(DeeplinkError::InvalidUrl("client 参数包含控制字符"));
                    }
                    client_val = Some(val.to_string());
                }
            }
            "variation_id" => {
                let val = v.trim();
                if !val.is_empty() {
                    if !is_ascii_digits(val) {
                        return Err(DeeplinkError::InvalidUrl("variation_id 必须为纯数字"));
                    }
                    variation_id = Some(val.to_string());
                }
            }
            "order_id" if !v.trim().is_empty() => {
                return Err(DeeplinkError::PaidUnsupported);
            }
            _ => {}
        }
    }

    let Some(client) = client_val else {
        return Err(DeeplinkError::MissingClient);
    };

    let display_label = format!("https://{host_lower}/downloadables/{downloadable_id}/deeplink");
    Ok(HttpsDeeplink {
        url: SecretUrl::new(raw.to_string()),
        downloadable_id,
        variation_id,
        client,
        display_label,
    })
}

fn format_handoff_label(prefix: &str, payload: &HandoffPayload) -> String {
    let mut parts = Vec::new();
    if let Some(id) = &payload.item_id {
        parts.push(format!("item_id={id}"));
    }
    if let Some(id) = &payload.downloadable_id {
        parts.push(format!("downloadable_id={id}"));
    }
    if let Some(name) = &payload.downloadable_filename {
        parts.push(format!("file={name}"));
    }
    if parts.is_empty() {
        prefix.to_string()
    } else {
        format!("{prefix} ({})", parts.join(", "))
    }
}

fn sanitize_client_version(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 32 {
        return None;
    }
    let parts: Vec<&str> = trimmed.split('.').collect();
    if parts.is_empty() || parts.len() > 4 {
        return None;
    }
    for part in parts {
        if !is_ascii_digits(part) || part.parse::<u16>().is_err() {
            return None;
        }
    }
    Some(trimmed.to_string())
}

fn sanitize_client_handler(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 32 {
        return None;
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b' ' | b'.' | b'_' | b'-'))
    {
        return None;
    }
    Some(trimmed.to_string())
}

pub fn is_valid_ping_nonce(raw: &str) -> bool {
    (16..=64).contains(&raw.len())
        && raw
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn generate_ping_nonce() -> String {
    let mut hasher = Sha256::new();
    for _ in 0..4 {
        hasher.update(RandomState::new().build_hasher().finish().to_le_bytes());
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    hasher.update(nanos.to_le_bytes());
    hasher.update(PING_NONCE_SEQ.fetch_add(1, Ordering::Relaxed).to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    let digest = hasher.finalize();
    use std::fmt::Write as _;
    let mut hex = String::with_capacity(32);
    for b in &digest[..16] {
        let _ = write!(hex, "{b:02x}");
    }
    hex
}

pub fn is_tool_ping_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    let Some((scheme, rest)) = trimmed.split_once("://") else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case(TOOL_SCHEME) || rest.is_empty() {
        return false;
    }
    Url::parse(trimmed).ok().is_some_and(|url| {
        url.host_str()
            .is_some_and(|h| h.eq_ignore_ascii_case("ping"))
    })
}

pub fn parse_tool_ping(raw: &str) -> Result<PingPayload, DeeplinkError> {
    if raw.is_empty() || raw.len() > MAX_PING_URL_LEN || has_control_or_whitespace(raw) {
        return Err(DeeplinkError::InvalidUrl(
            "ping 链接为空、超过 512 字符上限或包含非法字符",
        ));
    }
    let Some((scheme, rest)) = raw.split_once("://") else {
        return Err(DeeplinkError::InvalidUrl(
            "ping 链接必须使用 booth-vault-toolhub://ping?nonce=...&client=... 形式",
        ));
    };
    if !scheme.eq_ignore_ascii_case(TOOL_SCHEME) || rest.is_empty() {
        return Err(DeeplinkError::InvalidUrl("非 booth-vault-toolhub 协议"));
    }
    let url = Url::parse(raw).map_err(|_| DeeplinkError::InvalidUrl("ping 链接格式无效"))?;
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return Err(DeeplinkError::InvalidUrl("ping 链接不允许认证信息或端口"));
    }
    if !url
        .host_str()
        .is_some_and(|h| h.eq_ignore_ascii_case("ping"))
    {
        return Err(DeeplinkError::InvalidUrl("ping 链接主机必须为 ping"));
    }
    if !url.path().is_empty() && url.path() != "/" {
        return Err(DeeplinkError::InvalidUrl("ping 链接不允许子路径"));
    }

    let mut nonce: Option<String> = None;
    let mut kind: Option<ExtensionClientKind> = None;
    let mut version: Option<String> = None;
    let mut handler: Option<String> = None;

    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "nonce" => {
                if !is_valid_ping_nonce(&v) {
                    return Err(DeeplinkError::InvalidUrl("ping nonce 格式无效"));
                }
                if nonce.is_some() {
                    return Err(DeeplinkError::InvalidUrl("ping 链接重复包含 nonce 参数"));
                }
                nonce = Some(v.into_owned());
            }
            "client" => {
                let Some(parsed_kind) = ExtensionClientKind::parse_client_kind(&v) else {
                    return Err(DeeplinkError::InvalidUrl("ping client 类型无效"));
                };
                if kind.is_some() {
                    return Err(DeeplinkError::InvalidUrl("ping 链接重复包含 client 参数"));
                }
                kind = Some(parsed_kind);
            }
            "ext_ver" => {
                version = sanitize_client_version(&v);
            }
            "handler" => {
                handler = sanitize_client_handler(&v);
            }
            _ => {}
        }
    }

    let Some(nonce) = nonce else {
        return Err(DeeplinkError::InvalidUrl("ping 链接缺少 nonce 参数"));
    };
    let Some(kind) = kind else {
        return Err(DeeplinkError::InvalidUrl("ping 链接缺少 client 参数"));
    };

    Ok(PingPayload {
        nonce,
        client: ExtensionClientInfo {
            kind,
            version,
            handler,
        },
    })
}

fn parse_handoff_query(url: &Url) -> Result<HandoffPayload, DeeplinkError> {
    let mut dlurl: Option<SecretUrl> = None;
    let mut downloadable_filename: Option<String> = None;
    let mut item_id: Option<String> = None;
    let mut variation_id: Option<String> = None;
    let mut bvt_client: Option<ExtensionClientKind> = None;
    let mut bvt_ver: Option<String> = None;
    let mut bvt_handler: Option<String> = None;

    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "order_id" if !v.trim().is_empty() => {
                return Err(DeeplinkError::PaidUnsupported);
            }
            "dlurl" => {
                let validated = validate_download_url(&v)?;
                if let Some(prev) = &dlurl
                    && prev != &validated
                {
                    return Err(DeeplinkError::InvalidUrl("handoff 包含冲突的 dlurl 参数"));
                }
                dlurl = Some(validated);
            }
            "downloadable_filename" => {
                if !v.is_empty() {
                    downloadable_filename = Some(sanitize_handoff_filename(&v)?);
                }
            }
            "item_id" => {
                let val = v.trim();
                if !val.is_empty() {
                    if !is_ascii_digits(val) {
                        return Err(DeeplinkError::InvalidUrl("item_id 必须为纯数字"));
                    }
                    item_id = Some(val.to_string());
                }
            }
            "variation_id" => {
                let val = v.trim();
                if !val.is_empty() {
                    if !is_ascii_digits(val) {
                        return Err(DeeplinkError::InvalidUrl("variation_id 必须为纯数字"));
                    }
                    variation_id = Some(val.to_string());
                }
            }
            "bvt_client" => {
                bvt_client = ExtensionClientKind::parse_client_kind(&v);
            }
            "bvt_ver" => {
                bvt_ver = sanitize_client_version(&v);
            }
            "bvt_handler" => {
                bvt_handler = sanitize_client_handler(&v);
            }
            _ => {}
        }
    }

    let Some(dlurl) = dlurl else {
        return Err(DeeplinkError::InvalidUrl("handoff 缺少 dlurl 参数"));
    };
    let downloadable_id = extract_downloadable_id_from_dlurl(dlurl.expose());
    let client = bvt_client.map(|kind| ExtensionClientInfo {
        kind,
        version: bvt_ver,
        handler: bvt_handler,
    });
    Ok(HandoffPayload {
        dlurl,
        downloadable_filename,
        item_id,
        variation_id,
        downloadable_id,
        client,
    })
}

pub fn parse_official_handoff(raw: &str) -> Result<HandoffPayload, DeeplinkError> {
    if raw.is_empty() || raw.len() > MAX_HANDOFF_URL_LEN || has_control_or_whitespace(raw) {
        return Err(DeeplinkError::InvalidUrl(
            "handoff 链接为空、超长或包含非法字符",
        ));
    }
    let Some((scheme, rest)) = raw.split_once("://") else {
        return Err(DeeplinkError::InvalidUrl(
            "handoff 链接必须使用 booth-library-manager://item-import 形式",
        ));
    };
    if !scheme.eq_ignore_ascii_case(OFFICIAL_HANDOFF_SCHEME) || rest.is_empty() {
        return Err(DeeplinkError::InvalidUrl("非 booth-library-manager 协议"));
    }
    let url = Url::parse(raw).map_err(|_| DeeplinkError::InvalidUrl("handoff 链接格式无效"))?;
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return Err(DeeplinkError::InvalidUrl(
            "handoff 链接不允许认证信息或端口",
        ));
    }
    let host_ok = url
        .host_str()
        .is_some_and(|h| h.eq_ignore_ascii_case("item-import"));
    let path_ok = url.path().is_empty() || url.path() == "/";
    if !host_ok || !path_ok {
        return Err(DeeplinkError::InvalidUrl(
            "handoff 仅支持 booth-library-manager://item-import",
        ));
    }

    parse_handoff_query(&url)
}

pub fn parse_tool_scheme(raw: &str) -> Result<DeeplinkInput, DeeplinkError> {
    if raw.is_empty() || has_control_or_whitespace(raw) {
        return Err(DeeplinkError::InvalidUrl(
            "booth-vault-toolhub 链接为空或包含非法字符",
        ));
    }
    let Some((scheme, rest)) = raw.split_once("://") else {
        return Err(DeeplinkError::InvalidUrl(
            "booth-vault-toolhub 链接必须使用 booth-vault-toolhub://deeplink?url=... 或 handoff?... 形式",
        ));
    };
    if !scheme.eq_ignore_ascii_case(TOOL_SCHEME) || rest.is_empty() {
        return Err(DeeplinkError::InvalidUrl("非 booth-vault-toolhub 协议"));
    }
    let url = Url::parse(raw)
        .map_err(|_| DeeplinkError::InvalidUrl("booth-vault-toolhub 链接格式无效"))?;
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return Err(DeeplinkError::InvalidUrl(
            "booth-vault-toolhub 链接不允许认证信息或端口",
        ));
    }
    let path_ok = url.path().is_empty() || url.path() == "/";
    if !path_ok {
        return Err(DeeplinkError::InvalidUrl(
            "booth-vault-toolhub 仅支持 deeplink 或 handoff 入口",
        ));
    }

    if url
        .host_str()
        .is_some_and(|h| h.eq_ignore_ascii_case("handoff"))
    {
        if raw.len() > MAX_HANDOFF_URL_LEN {
            return Err(DeeplinkError::InvalidUrl(
                "booth-vault-toolhub handoff 链接超过 4096 字符上限",
            ));
        }
        let payload = parse_handoff_query(&url)?;
        let label = format_handoff_label("booth-vault-toolhub://handoff", &payload);
        return Ok(DeeplinkInput {
            kind: DeeplinkKind::ToolScheme,
            label,
            target: DeeplinkTarget::Handoff(payload),
        });
    }

    if !url
        .host_str()
        .is_some_and(|h| h.eq_ignore_ascii_case("deeplink"))
    {
        return Err(DeeplinkError::InvalidUrl(
            "booth-vault-toolhub 仅支持 booth-vault-toolhub://deeplink?url=... 或 handoff?...",
        ));
    }
    if raw.len() > MAX_DEEPLINK_URL_LEN {
        return Err(DeeplinkError::InvalidUrl(
            "booth-vault-toolhub 链接超过 2048 字符上限",
        ));
    }

    let mut embedded: Option<String> = None;
    for (k, v) in url.query_pairs() {
        if k == "url" {
            if embedded.is_some() {
                return Err(DeeplinkError::InvalidUrl(
                    "booth-vault-toolhub 链接重复包含 url 参数",
                ));
            }
            embedded = Some(v.into_owned());
        }
    }
    let Some(inner_raw) = embedded.filter(|s| !s.is_empty()) else {
        return Err(DeeplinkError::InvalidUrl(
            "booth-vault-toolhub 链接缺少 url 参数",
        ));
    };
    if inner_raw
        .get(..TOOL_SCHEME.len())
        .is_some_and(|p| p.eq_ignore_ascii_case(TOOL_SCHEME))
        || inner_raw
            .get(..OFFICIAL_HANDOFF_SCHEME.len())
            .is_some_and(|p| p.eq_ignore_ascii_case(OFFICIAL_HANDOFF_SCHEME))
    {
        return Err(DeeplinkError::InvalidUrl(
            "booth-vault-toolhub 不允许嵌套协议链接",
        ));
    }
    let inner = parse_https_deeplink(&inner_raw)?;
    Ok(DeeplinkInput {
        kind: DeeplinkKind::ToolScheme,
        label: inner.display_label.clone(),
        target: DeeplinkTarget::Https(inner),
    })
}

pub fn parse_deeplink(raw: &str) -> Result<DeeplinkInput, DeeplinkError> {
    let trimmed = raw.trim();
    if let Some((scheme, _)) = trimmed.split_once(':') {
        let lower = scheme.to_ascii_lowercase();
        if lower == TOOL_SCHEME {
            return parse_tool_scheme(trimmed);
        }
        if lower == OFFICIAL_HANDOFF_SCHEME {
            return parse_official_handoff(trimmed).map(DeeplinkInput::from_handoff);
        }
    }
    parse_https_deeplink(trimmed).map(DeeplinkInput::from_https)
}

pub fn sanitize_handoff_filename(raw: &str) -> Result<String, DeeplinkError> {
    if raw.is_empty()
        || raw.contains('\0')
        || raw.chars().any(char::is_control)
        || raw.contains('/')
        || raw.contains('\\')
        || raw.contains("..")
    {
        return Err(DeeplinkError::InvalidFilename);
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err(DeeplinkError::InvalidFilename);
    }
    let (stem_raw, ext_raw) = match trimmed.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && !e.is_empty() && e.len() <= 16 => (s, Some(e)),
        _ => (trimmed, None),
    };
    let clean_ext = ext_raw.and_then(|e| {
        let filtered: String = e
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        (!filtered.is_empty()).then_some(filtered)
    });
    let mut clean_stem = sanitize_filename(stem_raw);
    if clean_stem.contains("..")
        || clean_stem.contains('/')
        || clean_stem.contains('\\')
        || clean_stem == "."
    {
        return Err(DeeplinkError::InvalidFilename);
    }
    if RESERVED_WIN_NAMES
        .iter()
        .any(|reserved| clean_stem.eq_ignore_ascii_case(reserved))
    {
        return Err(DeeplinkError::InvalidFilename);
    }
    let result = match clean_ext {
        Some(ext) => {
            let max_stem = 80usize.saturating_sub(ext.len() + 1).max(1);
            clean_stem = clean_stem
                .chars()
                .take(max_stem)
                .collect::<String>()
                .trim_end_matches(['.', ' '])
                .to_string();
            if clean_stem.is_empty() {
                clean_stem = "unnamed".to_string();
            }
            format!("{clean_stem}.{ext}")
        }
        None => clean_stem,
    };
    if result.contains("..") || result.contains('/') || result.contains('\\') {
        return Err(DeeplinkError::InvalidFilename);
    }
    Ok(result)
}

pub fn classify_exchange_response(
    status: u16,
    location: Option<&str>,
    diag_headers: &str,
    body: &[u8],
) -> Result<ExchangeOutcome, DeeplinkError> {
    use crate::i18n::pick;
    if (300..400).contains(&status) {
        let Some(loc) = location.map(str::trim).filter(|s| !s.is_empty()) else {
            return Err(DeeplinkError::UnexpectedResponse {
                status,
                reason: pick(
                    "重定向缺少 Location 响应头",
                    "リダイレクトに Location ヘッダーがありません",
                    "Redirect is missing Location header",
                ),
            });
        };
        if is_login_redirect(loc) {
            return Err(DeeplinkError::SessionInvalid);
        }
        if loc
            .get(..OFFICIAL_HANDOFF_SCHEME.len())
            .is_some_and(|p| p.eq_ignore_ascii_case(OFFICIAL_HANDOFF_SCHEME))
            && loc[OFFICIAL_HANDOFF_SCHEME.len()..].starts_with("://")
        {
            return parse_official_handoff(loc).map(ExchangeOutcome::Handoff);
        }
        if let Ok(dlurl) = validate_download_url(loc) {
            return Ok(ExchangeOutcome::DirectUrl(dlurl));
        }
        if is_downloadables_expiry_redirect(loc) {
            return Err(DeeplinkError::UnexpectedResponse {
                status,
                reason: pick(
                    "BOOTH 重定向回下载页，未下发有效下载直链",
                    "BOOTH がダウンロードページへリダイレクトし、有効な URL を返しませんでした",
                    "BOOTH redirected back to the download page without issuing a download URL",
                ),
            });
        }
        return Err(DeeplinkError::UnexpectedResponse {
            status,
            reason: pick(
                "重定向目标不在允许的白名单内",
                "リダイレクト先が許可リスト外です",
                "Redirect target is outside the allowlist",
            ),
        });
    }
    if status == 401 {
        return Err(DeeplinkError::SessionInvalid);
    }
    if status == 403 || status == 429 {
        let cf = cf_mitigation(diag_headers, &String::from_utf8_lossy(body)).is_some();
        return Err(DeeplinkError::Blocked { status, cf });
    }
    if status == 400 {
        return Err(DeeplinkError::UnexpectedResponse {
            status,
            reason: pick(
                "BOOTH 拒绝了 deeplink 参数（请确认链接完整且保留了 client 参数）",
                "BOOTH が deeplink パラメータを拒否しました（client パラメータを含む完全なリンクか確認してください）",
                "BOOTH rejected the deeplink parameters (ensure the link is complete and keeps client)",
            ),
        });
    }
    if status == 404 {
        return Err(DeeplinkError::UnexpectedResponse {
            status,
            reason: pick(
                "目标下载文件不存在或无权访问",
                "対象ファイルが存在しないか、アクセス権がありません",
                "Download file does not exist or access is denied",
            ),
        });
    }
    if (200..300).contains(&status) {
        if cf_mitigation(diag_headers, &String::from_utf8_lossy(body)).is_some() {
            return Err(DeeplinkError::Blocked { status, cf: true });
        }
        return Err(DeeplinkError::UnexpectedResponse {
            status,
            reason: pick(
                "BOOTH 返回了非预期内容（未收到下载重定向）",
                "BOOTH から予期しない応答が返されました（リダイレクトなし）",
                "BOOTH returned unexpected content (no download redirect)",
            ),
        });
    }
    Err(DeeplinkError::UnexpectedResponse {
        status,
        reason: pick(
            "BOOTH 服务端返回异常状态码",
            "BOOTH サーバーが異常なステータスコードを返しました",
            "BOOTH server returned an unexpected status code",
        ),
    })
}

pub fn classify_download_status(
    status: u16,
    location: Option<&str>,
    diag_headers: &str,
    body: &[u8],
    can_retry: bool,
) -> Result<(), DeeplinkError> {
    use crate::i18n::pick;
    if (200..300).contains(&status) {
        return Ok(());
    }
    if (300..400).contains(&status) {
        let Some(loc) = location.map(str::trim).filter(|s| !s.is_empty()) else {
            return Err(DeeplinkError::UnexpectedResponse {
                status,
                reason: pick(
                    "下载直链重定向缺少 Location 头",
                    "ダウンロード URL のリダイレクトに Location ヘッダーがありません",
                    "Download redirect is missing Location header",
                ),
            });
        };
        if is_downloadables_expiry_redirect(loc) {
            return Err(DeeplinkError::Expired { can_retry });
        }
        if is_login_redirect(loc) {
            return Err(DeeplinkError::SessionInvalid);
        }
        return Err(DeeplinkError::UnexpectedResponse {
            status,
            reason: pick(
                "下载直链返回了不允许的重定向目标",
                "ダウンロード URL が許可されていないリダイレクト先を返しました",
                "Download URL returned a disallowed redirect target",
            ),
        });
    }
    let body_text = String::from_utf8_lossy(body);
    if (status == 403 || status == 400) && looks_like_s3_expired(&body_text) {
        return Err(DeeplinkError::Expired { can_retry });
    }
    if status == 403 || status == 429 {
        let cf = cf_mitigation(diag_headers, &body_text).is_some();
        return Err(DeeplinkError::Blocked { status, cf });
    }
    if status == 401 {
        return Err(DeeplinkError::SessionInvalid);
    }
    Err(DeeplinkError::UnexpectedResponse {
        status,
        reason: pick(
            "下载直链返回异常状态码",
            "ダウンロード URL が異常なステータスコードを返しました",
            "Download URL returned an unexpected status code",
        ),
    })
}

fn is_downloadables_expiry_redirect(location: &str) -> bool {
    if let Some(rest) = location.strip_prefix('/') {
        let segs: Vec<&str> = rest
            .split(['?', '#'])
            .next()
            .unwrap_or(rest)
            .split('/')
            .filter(|s| !s.is_empty())
            .collect();
        return segs.len() == 2 && segs[0].eq_ignore_ascii_case("downloadables");
    }
    let Ok(url) = Url::parse(location) else {
        return false;
    };
    let Some(host) = extract_domain(&url) else {
        return false;
    };
    if !is_booth_host(&host) || is_download_cdn_host(&host) {
        return false;
    }
    let segs: Vec<&str> = url.path().split('/').filter(|s| !s.is_empty()).collect();
    segs.len() == 2 && segs[0].eq_ignore_ascii_case("downloadables")
}

fn looks_like_s3_expired(body: &str) -> bool {
    let lower = body.to_ascii_lowercase();
    lower.contains("request has expired")
        || lower.contains("<code") && lower.contains("expired")
        || lower.contains("x-amz-expires") && lower.contains("expired")
}

pub fn exchange_deeplink(
    client_no_redirect: &Client,
    link: &HttpsDeeplink,
) -> Result<ExchangeOutcome, DeeplinkError> {
    exchange_deeplink_at(client_no_redirect, link.url.expose())
}

fn exchange_deeplink_at(
    client_no_redirect: &Client,
    request_url: &str,
) -> Result<ExchangeOutcome, DeeplinkError> {
    let mut resp = client_no_redirect
        .get(request_url)
        .headers(default_headers())
        .send()
        .map_err(|e| DeeplinkError::Network(sanitize_reqwest_error(e)))?;
    let status = resp.status().as_u16();
    let location = resp
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let diag = collect_diag_headers(&resp);
    let body = if (300..400).contains(&status) {
        Vec::new()
    } else {
        read_bounded(&mut resp, MAX_DIAG_BODY_BYTES)
    };
    classify_exchange_response(status, location.as_deref(), &diag, &body)
}

/// 付费守卫（ADR-0001 D3/SI-9，#118 E1-6 核验前 fail-closed）。
///
/// 仅在确认免费时放行：
///   - 命中具体 variation：`Some(0)` 放行、`Some(n != 0)` 拒绝、`None` 回落商品级确定性免费判定；
///   - 商品级判定：要求商品价格确定为 0 且不存在任何付费 variation（未知价格 `-1` 一律拒绝）。
pub fn check_item_paid_guard(
    item: &ItemJson,
    variation_id: Option<&str>,
) -> Result<(), DeeplinkError> {
    if let Some(vid) = variation_id
        && let Some(matched) = item.variations.iter().find(|v| v.id == vid)
    {
        return match matched.price {
            Some(0) => Ok(()),
            Some(_) => Err(DeeplinkError::PaidUnsupported),
            None => check_item_level_free(item),
        };
    }
    check_item_level_free(item)
}

fn check_item_level_free(item: &ItemJson) -> Result<(), DeeplinkError> {
    if parse_price(&item.price) != 0 {
        return Err(DeeplinkError::PaidUnsupported);
    }
    let has_paid_variation = item
        .variations
        .iter()
        .any(|v| v.price.is_some_and(|p| p != 0));
    if has_paid_variation {
        return Err(DeeplinkError::PaidUnsupported);
    }
    Ok(())
}

pub fn download_deeplink(
    config: &AppConfig,
    cookie: Option<&str>,
    input: &DeeplinkInput,
    opts: &DeeplinkDownloadOptions<'_>,
    icon_fn: impl Fn(&Path, &Path) -> Result<(), String>,
) -> Result<DeeplinkOutcome, DeeplinkError> {
    let cancel = AtomicBool::new(false);
    download_deeplink_with_progress(config, cookie, input, opts, icon_fn, &cancel, |_, _| {})
}

pub fn download_deeplink_with_progress(
    config: &AppConfig,
    cookie: Option<&str>,
    input: &DeeplinkInput,
    opts: &DeeplinkDownloadOptions<'_>,
    icon_fn: impl Fn(&Path, &Path) -> Result<(), String>,
    cancel: &AtomicBool,
    mut on_progress: impl FnMut(&str, TransferProgress),
) -> Result<DeeplinkOutcome, DeeplinkError> {
    let exchange_client = make_session_no_redirect(config, cookie);
    let dl_client = make_download_no_redirect(config);
    let meta_client = make_session(config, cookie);
    download_deeplink_with_inner(
        input,
        opts,
        |link| exchange_deeplink(&exchange_client, link),
        |dlurl, dest, filename, can_retry| {
            download_presigned_at_with(
                &dl_client,
                dlurl.expose(),
                dest,
                opts.keep_failed,
                can_retry,
                cancel,
                &mut |p| on_progress(filename, p),
            )
        },
        |item_id| fetch_item(&meta_client, item_id),
        |thumb, folder| download_cover(&meta_client, thumb, folder).map(|_| ()),
        icon_fn,
        SystemTime::now,
        cancel,
    )
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn download_deeplink_with<FEx, FDl, FMeta, FCover, FIcon, FNow>(
    input: &DeeplinkInput,
    opts: &DeeplinkDownloadOptions<'_>,
    exchange_fn: FEx,
    mut download_fn: FDl,
    fetch_meta_fn: FMeta,
    cover_fn: FCover,
    icon_fn: FIcon,
    now_fn: FNow,
) -> Result<DeeplinkOutcome, DeeplinkError>
where
    FEx: FnMut(&HttpsDeeplink) -> Result<ExchangeOutcome, DeeplinkError>,
    FDl: FnMut(&SecretUrl, &Path, bool) -> Result<(), DeeplinkError>,
    FMeta: FnMut(&str) -> Result<ItemJson, String>,
    FCover: Fn(&str, &Path) -> Result<(), String>,
    FIcon: Fn(&Path, &Path) -> Result<(), String>,
    FNow: Fn() -> SystemTime,
{
    let cancel = AtomicBool::new(false);
    download_deeplink_with_inner(
        input,
        opts,
        exchange_fn,
        |dlurl, dest, _filename, can_retry| download_fn(dlurl, dest, can_retry),
        fetch_meta_fn,
        cover_fn,
        icon_fn,
        now_fn,
        &cancel,
    )
}

#[allow(clippy::too_many_arguments)]
fn download_deeplink_with_inner<FEx, FDl, FMeta, FCover, FIcon, FNow>(
    input: &DeeplinkInput,
    opts: &DeeplinkDownloadOptions<'_>,
    mut exchange_fn: FEx,
    mut download_fn: FDl,
    mut fetch_meta_fn: FMeta,
    cover_fn: FCover,
    icon_fn: FIcon,
    now_fn: FNow,
    cancel: &AtomicBool,
) -> Result<DeeplinkOutcome, DeeplinkError>
where
    FEx: FnMut(&HttpsDeeplink) -> Result<ExchangeOutcome, DeeplinkError>,
    FDl: FnMut(&SecretUrl, &Path, &str, bool) -> Result<(), DeeplinkError>,
    FMeta: FnMut(&str) -> Result<ItemJson, String>,
    FCover: Fn(&str, &Path) -> Result<(), String>,
    FIcon: Fn(&Path, &Path) -> Result<(), String>,
    FNow: Fn() -> SystemTime,
{
    if cancel.load(Ordering::Acquire) {
        return Err(DeeplinkError::Cancelled);
    }
    let can_reexchange = matches!(input.target, DeeplinkTarget::Https(_));

    if let DeeplinkTarget::Handoff(payload) = &input.target {
        let now = now_fn();
        if TtlBudget::from_dlurl(&payload.dlurl, now).is_expired(now) {
            return Err(DeeplinkError::Expired { can_retry: false });
        }
    }

    let mut resolved = match &input.target {
        DeeplinkTarget::Https(link) => resolve_from_exchange(link, exchange_fn(link)?),
        DeeplinkTarget::Handoff(payload) => payload.clone(),
    };

    if cancel.load(Ordering::Acquire) {
        return Err(DeeplinkError::Cancelled);
    }
    // ADR-0001 D3/D7/SI-9：元数据缺失或不可得时默认拒绝，不得跳过付费守卫降级落盘。
    let Some(item_id) = resolved.item_id.clone() else {
        return Err(DeeplinkError::MetadataMissing);
    };
    let item = fetch_meta_fn(&item_id).map_err(DeeplinkError::MetadataFetchFailed)?;
    check_item_paid_guard(&item, resolved.variation_id.as_deref())?;

    let filename = resolve_filename(&resolved);
    let target_dir = target_folder(opts.out_root, &item, &item_id);
    let dest_file = target_dir.join(&filename);

    if opts.dry_run {
        return Ok(DeeplinkOutcome {
            label: input.label.clone(),
            item_id: Some(item_id),
            filename,
            target_dir,
            dest_file,
            skipped: false,
            dry_run: true,
            retried_on_expiry: false,
        });
    }

    if cancel.load(Ordering::Acquire) {
        return Err(DeeplinkError::Cancelled);
    }
    std::fs::create_dir_all(&target_dir)
        .map_err(|e| DeeplinkError::Io(format!("创建目录失败 {}: {e}", target_dir.display())))?;
    write_booth_txt(&target_dir, &item);

    let max_retries = if can_reexchange {
        MAX_EXCHANGE_RETRIES_ON_EXPIRED
    } else {
        0
    };
    let mut retries = 0usize;
    let mut retried_on_expiry = false;
    let skipped = if is_locally_valid(&dest_file) {
        true
    } else {
        loop {
            if cancel.load(Ordering::Acquire) {
                return Err(DeeplinkError::Cancelled);
            }
            let now = now_fn();
            if TtlBudget::from_dlurl(&resolved.dlurl, now).is_expired(now) {
                if retries < max_retries
                    && let DeeplinkTarget::Https(link) = &input.target
                {
                    retries += 1;
                    retried_on_expiry = true;
                    resolved = resolve_from_exchange(link, exchange_fn(link)?);
                    continue;
                }
                return Err(DeeplinkError::Expired { can_retry: false });
            }

            let can_retry_after = retries < max_retries;
            match download_fn(&resolved.dlurl, &dest_file, &filename, can_retry_after) {
                Ok(()) => break,
                Err(DeeplinkError::Cancelled) => return Err(DeeplinkError::Cancelled),
                Err(DeeplinkError::Expired { .. }) if can_retry_after => {
                    if let DeeplinkTarget::Https(link) = &input.target {
                        retries += 1;
                        retried_on_expiry = true;
                        resolved = resolve_from_exchange(link, exchange_fn(link)?);
                        continue;
                    }
                    return Err(DeeplinkError::Expired { can_retry: false });
                }
                Err(DeeplinkError::Expired { .. }) => {
                    return Err(DeeplinkError::Expired { can_retry: false });
                }
                Err(e) => return Err(e),
            }
        }
        false
    };

    if cancel.load(Ordering::Acquire) {
        return Err(DeeplinkError::Cancelled);
    }
    let thumb = thumb_from_json(&item);
    let cover = target_dir.join(COVER_FILENAME);
    if !thumb.is_empty() && !cover.exists() {
        let _ = cover_fn(&thumb, &target_dir);
    }
    if cover.is_file() {
        let _ = icon_fn(&cover, &target_dir);
    }

    if !skipped && !cancel.load(Ordering::Acquire) {
        sleep_rate_limit(opts.rate_limit);
    }

    Ok(DeeplinkOutcome {
        label: input.label.clone(),
        item_id: Some(item_id),
        filename,
        target_dir,
        dest_file,
        skipped,
        dry_run: false,
        retried_on_expiry,
    })
}

fn resolve_from_exchange(link: &HttpsDeeplink, outcome: ExchangeOutcome) -> HandoffPayload {
    match outcome {
        ExchangeOutcome::Handoff(mut payload) => {
            if payload.downloadable_id.is_none() {
                payload.downloadable_id = Some(link.downloadable_id.clone());
            }
            if payload.variation_id.is_none() {
                payload.variation_id = link.variation_id.clone();
            }
            payload
        }
        ExchangeOutcome::DirectUrl(dlurl) => HandoffPayload {
            dlurl,
            downloadable_filename: None,
            item_id: None,
            variation_id: link.variation_id.clone(),
            downloadable_id: Some(link.downloadable_id.clone()),
            client: None,
        },
    }
}

fn resolve_filename(payload: &HandoffPayload) -> String {
    if let Some(ref name) = payload.downloadable_filename {
        return name.clone();
    }
    if let Ok(url) = Url::parse(payload.dlurl.expose())
        && let Some(seg) = url.path_segments().and_then(|mut s| s.next_back())
        && !seg.is_empty()
    {
        let decoded = percent_decode(seg);
        if let Ok(clean) = sanitize_handoff_filename(&decoded) {
            return clean;
        }
    }
    match &payload.downloadable_id {
        Some(id) => format!("downloadable_{id}.bin"),
        None => "deeplink_file.bin".to_string(),
    }
}

#[cfg(test)]
fn download_presigned_at(
    client_no_redirect: &Client,
    request_url: &str,
    dest: &Path,
    keep_failed: bool,
    can_retry: bool,
) -> Result<(), DeeplinkError> {
    let cancel = AtomicBool::new(false);
    let mut noop = |_| {};
    download_presigned_at_with(
        client_no_redirect,
        request_url,
        dest,
        keep_failed,
        can_retry,
        &cancel,
        &mut noop,
    )
}

fn download_presigned_at_with(
    client_no_redirect: &Client,
    request_url: &str,
    dest: &Path,
    keep_failed: bool,
    can_retry: bool,
    cancel: &AtomicBool,
    on_progress: &mut dyn FnMut(TransferProgress),
) -> Result<(), DeeplinkError> {
    if cancel.load(Ordering::Acquire) {
        return Err(DeeplinkError::Cancelled);
    }
    let tmp = part_path(dest);
    let mut resp = client_no_redirect
        .get(request_url)
        .headers(default_headers())
        .send()
        .map_err(|e| DeeplinkError::Network(sanitize_reqwest_error(e)))?;

    let status = resp.status().as_u16();
    let location = resp
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let diag = collect_diag_headers(&resp);

    if !(200..300).contains(&status) {
        let body = if (300..400).contains(&status) {
            Vec::new()
        } else {
            read_bounded(&mut resp, MAX_DIAG_BODY_BYTES)
        };
        return classify_download_status(status, location.as_deref(), &diag, &body, can_retry);
    }

    match stream_response_to_part(&mut resp, &tmp, Some(cancel), Some(on_progress)) {
        Ok(()) => {}
        Err(DownloadError::Cancelled) => {
            let _ = std::fs::remove_file(&tmp);
            return Err(DeeplinkError::Cancelled);
        }
        Err(DownloadError::Failed(e)) => {
            return Err(DeeplinkError::Io(download::fail(&tmp, keep_failed, e)));
        }
    }

    if cancel.load(Ordering::Acquire) {
        let _ = std::fs::remove_file(&tmp);
        return Err(DeeplinkError::Cancelled);
    }
    let mut head = [0u8; 256];
    let head_len = std::fs::File::open(&tmp)
        .ok()
        .and_then(|mut f| f.read(&mut head).ok())
        .unwrap_or(0);
    if looks_html(&head[..head_len]) {
        return Err(DeeplinkError::CorruptDownload(download::fail(
            &tmp,
            keep_failed,
            download::cookie_required_msg(),
        )));
    }

    if package_health_of(&tmp, dest) == PackageHealth::Corrupt {
        return Err(DeeplinkError::CorruptDownload(download::fail(
            &tmp,
            keep_failed,
            format!(
                "{}{}",
                crate::i18n::pick(
                    "下载内容损坏，未落盘：",
                    "ダウンロード内容が破損しているため保存しませんでした：",
                    "Downloaded content is corrupt and was not saved: ",
                ),
                dest.display()
            ),
        )));
    }

    if cancel.load(Ordering::Acquire) {
        let _ = std::fs::remove_file(&tmp);
        return Err(DeeplinkError::Cancelled);
    }
    if let Err(e) = std::fs::rename(&tmp, dest) {
        return Err(DeeplinkError::Io(download::fail(
            &tmp,
            keep_failed,
            format!(
                "{}{}: {e}",
                crate::i18n::pick("落盘失败 ", "保存に失敗しました ", "Failed to save "),
                dest.display()
            ),
        )));
    }
    Ok(())
}

fn read_bounded(resp: &mut Response, max_bytes: usize) -> Vec<u8> {
    let mut out = Vec::new();
    let _ = resp.take(max_bytes as u64).read_to_end(&mut out);
    out
}

/// 剥离 `reqwest::Error` 中的原始 URL（含预签名 query），防止签名泄露到错误或日志。
fn sanitize_reqwest_error(err: reqwest::Error) -> String {
    err.without_url().to_string()
}

fn extract_downloadable_id_from_dlurl(raw: &str) -> Option<String> {
    let url = Url::parse(raw).ok()?;
    let segs: Vec<&str> = url.path().split('/').filter(|s| !s.is_empty()).collect();
    if let Some(idx) = segs
        .iter()
        .position(|s| s.eq_ignore_ascii_case("downloadables"))
        && let Some(id) = segs.get(idx + 1)
        && is_ascii_digits(id)
    {
        return Some((*id).to_string());
    }
    None
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn parse_amz_expiry(raw_url: &str) -> Option<SystemTime> {
    let url = Url::parse(raw_url).ok()?;
    let mut amz_date: Option<String> = None;
    let mut amz_expires: Option<u64> = None;
    for (k, v) in url.query_pairs() {
        if k.eq_ignore_ascii_case("X-Amz-Date") {
            amz_date = Some(v.into_owned());
        } else if k.eq_ignore_ascii_case("X-Amz-Expires") {
            amz_expires = v.trim().parse::<u64>().ok();
        }
    }
    let issued = parse_amz_date(&amz_date?)?;
    let ttl = amz_expires?;
    let clamped_ttl = ttl.min(86_400 * 7);
    issued.checked_add(Duration::from_secs(clamped_ttl))
}

fn parse_amz_date(raw: &str) -> Option<SystemTime> {
    let b = raw.as_bytes();
    if b.len() != 16 || b[8] != b'T' || b[15] != b'Z' {
        return None;
    }
    let year: i64 = raw.get(0..4)?.parse().ok()?;
    let month: u32 = raw.get(4..6)?.parse().ok()?;
    let day: u32 = raw.get(6..8)?.parse().ok()?;
    let hour: u64 = raw.get(9..11)?.parse().ok()?;
    let minute: u64 = raw.get(11..13)?.parse().ok()?;
    let second: u64 = raw.get(13..15)?.parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    if day > days_in_month(year, month) {
        return None;
    }
    let days = days_from_civil(year, month, day);
    if days < 0 {
        return None;
    }
    let secs = (days as u64)
        .checked_mul(86_400)?
        .checked_add(hour * 3600 + minute * 60 + second)?;
    UNIX_EPOCH.checked_add(Duration::from_secs(secs))
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            let leap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0);
            if leap { 29 } else { 28 }
        }
        _ => 0,
    }
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + day as u64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    const SAMPLE_DLURL: &str = "https://s6.booth.pm/downloadables/12345678/sample.zip?X-Amz-Date=20261224T120000Z&X-Amz-Expires=180&X-Amz-Signature=SECRETSIG";
    const SAMPLE_CDN_DLURL: &str = "https://cdn-s6.booth.pm/downloadables/12345678/sample.zip?X-Amz-Date=20261224T120000Z&X-Amz-Expires=180&X-Amz-Signature=SECRETSIG";
    const SAMPLE_DEEPLINK: &str = "https://booth.pm/downloadables/12345678/deeplink?client=booth-library-manager&variation_id=7654321";

    fn valid_zip_bytes() -> Vec<u8> {
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut buf);
            let o = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            w.start_file("readme.txt", o).unwrap();
            w.write_all(b"ok").unwrap();
            w.finish().unwrap();
        }
        buf.into_inner()
    }

    fn tmpdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "bvt_deeplink_{tag}_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn mock_http_server(responses: Vec<Vec<u8>>) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen_clone = Arc::clone(&seen);
        std::thread::spawn(move || {
            for resp in responses {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                seen_clone.lock().unwrap().push(req);
                let _ = stream.write_all(&resp);
            }
        });
        (format!("http://127.0.0.1:{port}"), seen)
    }

    #[test]
    fn secret_url_redacts_debug_and_display() {
        let secret = validate_download_url(SAMPLE_DLURL).unwrap();
        assert_eq!(format!("{secret}"), "REDACTED");
        assert_eq!(format!("{secret:?}"), "REDACTED");
        assert!(!format!("{secret:?}").contains("SECRETSIG"));
        assert!(!format!("{secret}").contains("s6.booth.pm"));
        assert_eq!(secret.expose(), SAMPLE_DLURL);

        let parsed = parse_deeplink(SAMPLE_DEEPLINK).unwrap();
        let dbg = format!("{parsed:?}");
        assert!(dbg.contains("REDACTED"));
        assert!(!dbg.contains("X-Amz-Signature"));
    }

    #[test]
    fn validate_download_url_enforces_strict_booth_cdn_whitelist() {
        assert!(validate_download_url(SAMPLE_DLURL).is_ok());
        assert!(validate_download_url(SAMPLE_CDN_DLURL).is_ok());

        for bad in [
            "http://s6.booth.pm/downloadables/1/a.zip",
            "https://booth.pm/downloadables/1",
            "https://evilbooth.pm/downloadables/1/a.zip",
            "https://booth.pm.evil.com/downloadables/1/a.zip",
            "https://s6.booth.pm.evil.com/downloadables/1/a.zip",
            "https://127.0.0.1/a.zip",
            "https://[::1]/a.zip",
            "https://10.0.0.1/a.zip",
            "https://192.168.1.1/a.zip",
            "https://localhost/a.zip",
            "file:///C:/Windows/System32/drivers/etc/hosts",
            "javascript:alert(1)",
            "https://user:pass@s6.booth.pm/a.zip",
            "https://s6.booth.pm:8443/a.zip",
        ] {
            let err = validate_download_url(bad).expect_err("非法直链应被拒绝");
            assert!(!err.user_message().contains(bad), "错误不应回显原始 URL");
        }
    }

    #[test]
    fn parse_https_deeplink_preserves_query_and_requires_client() {
        let parsed = parse_https_deeplink(SAMPLE_DEEPLINK).unwrap();
        assert_eq!(parsed.downloadable_id, "12345678");
        assert_eq!(parsed.variation_id.as_deref(), Some("7654321"));
        assert_eq!(parsed.client, "booth-library-manager");
        assert_eq!(parsed.url.expose(), SAMPLE_DEEPLINK);
        assert_eq!(
            parsed.display_label,
            "https://booth.pm/downloadables/12345678/deeplink"
        );

        let sub = parse_https_deeplink(
            "https://muffin.booth.pm/downloadables/99/deeplink?client=booth-library-manager",
        )
        .unwrap();
        assert_eq!(sub.downloadable_id, "99");
        assert_eq!(sub.variation_id, None);

        assert_eq!(
            parse_https_deeplink(
                "https://booth.pm/downloadables/12345678/deeplink?variation_id=7654321"
            ),
            Err(DeeplinkError::MissingClient)
        );
        assert_eq!(
            parse_https_deeplink("https://booth.pm/downloadables/12345678/deeplink?client="),
            Err(DeeplinkError::MissingClient)
        );
        assert_eq!(
            parse_https_deeplink(
                "https://booth.pm/downloadables/12345678/deeplink?client=booth-library-manager&order_id=999"
            ),
            Err(DeeplinkError::PaidUnsupported)
        );
        assert!(
            parse_https_deeplink(
                "http://booth.pm/downloadables/12345678/deeplink?client=booth-library-manager"
            )
            .is_err()
        );
        assert!(
            parse_https_deeplink(
                "https://evilbooth.pm/downloadables/12345678/deeplink?client=booth-library-manager"
            )
            .is_err()
        );
        assert!(
            parse_https_deeplink(
                "https://booth.pm/downloadables/abc/deeplink?client=booth-library-manager"
            )
            .is_err()
        );
    }

    #[test]
    fn parse_official_handoff_validates_fields_and_blocks_paid_order_id() {
        let encoded_dlurl = "https%3A%2F%2Fs6.booth.pm%2Fdownloadables%2F12345678%2Fsample.zip%3FX-Amz-Date%3D20261224T120000Z%26X-Amz-Expires%3D180%26X-Amz-Signature%3DSECRETSIG";
        let ok = format!(
            "booth-library-manager://item-import?dlurl={encoded_dlurl}&downloadable_filename=7437723_sample_Ver_1.0.zip&item_id=7437723&order_id&variation_id=7654321"
        );
        let payload = parse_official_handoff(&ok).unwrap();
        assert_eq!(payload.item_id.as_deref(), Some("7437723"));
        assert_eq!(payload.variation_id.as_deref(), Some("7654321"));
        assert_eq!(payload.downloadable_id.as_deref(), Some("12345678"));
        assert_eq!(
            payload.downloadable_filename.as_deref(),
            Some("7437723_sample_Ver_1.0.zip")
        );

        let paid = format!(
            "booth-library-manager://item-import?dlurl={encoded_dlurl}&item_id=7437723&order_id=ORDER999"
        );
        let err = parse_official_handoff(&paid).unwrap_err();
        assert_eq!(err, DeeplinkError::PaidUnsupported);
        assert!(!err.user_message().contains("ORDER999"));
        assert!(!err.user_message().contains("SECRETSIG"));

        for bad_name in [
            "../evil.zip",
            "..\\evil.zip",
            "sub/file.zip",
            "sub\\file.zip",
            "a%00b.zip",
            "CON.zip",
        ] {
            let bad = format!(
                "booth-library-manager://item-import?dlurl={encoded_dlurl}&downloadable_filename={bad_name}"
            );
            assert_eq!(
                parse_official_handoff(&bad),
                Err(DeeplinkError::InvalidFilename),
                "非法文件名应被拒绝"
            );
        }

        let bad_host =
            "booth-library-manager://item-import?dlurl=https%3A%2F%2Fevil.com%2Fa.zip&item_id=1";
        assert!(matches!(
            parse_official_handoff(bad_host),
            Err(DeeplinkError::InvalidUrl(_))
        ));
    }

    #[test]
    fn parse_tool_scheme_enforces_length_and_blocks_recursion() {
        let encoded = "https%3A%2F%2Fbooth.pm%2Fdownloadables%2F12345678%2Fdeeplink%3Fclient%3Dbooth-library-manager%26variation_id%3D7654321";
        let raw = format!("booth-vault-toolhub://deeplink?url={encoded}");
        let parsed = parse_deeplink(&raw).unwrap();
        assert_eq!(parsed.kind, DeeplinkKind::ToolScheme);
        assert_eq!(
            parsed.label,
            "https://booth.pm/downloadables/12345678/deeplink"
        );

        let nested = "booth-vault-toolhub://deeplink?url=booth-vault-toolhub%3A%2F%2Fdeeplink%3Furl%3Dhttps%253A%252F%252Fbooth.pm%252Fdownloadables%252F1%252Fdeeplink%253Fclient%253Dbooth-library-manager";
        assert!(matches!(
            parse_tool_scheme(nested),
            Err(DeeplinkError::InvalidUrl(_))
        ));

        let nested_handoff = "booth-vault-toolhub://deeplink?url=booth-library-manager%3A%2F%2Fitem-import%3Fdlurl%3Dhttps%253A%252F%252Fs6.booth.pm%252Fa.zip";
        assert!(matches!(
            parse_tool_scheme(nested_handoff),
            Err(DeeplinkError::InvalidUrl(_))
        ));

        let too_long = format!(
            "booth-vault-toolhub://deeplink?url={encoded}&pad={}",
            "a".repeat(MAX_DEEPLINK_URL_LEN)
        );
        assert!(matches!(
            parse_tool_scheme(&too_long),
            Err(DeeplinkError::InvalidUrl(_))
        ));
    }

    #[test]
    fn ttl_budget_parses_amz_params_and_applies_safety_margin() {
        let dlurl = validate_download_url(SAMPLE_DLURL).unwrap();
        let issued = parse_amz_date("20261224T120000Z").unwrap();
        let budget = TtlBudget::from_dlurl(&dlurl, issued);
        assert_eq!(budget.expires_at(), issued + Duration::from_secs(180));
        assert_eq!(budget.remaining(issued), Duration::from_secs(170));
        assert!(!budget.is_expired(issued + Duration::from_secs(169)));
        assert!(budget.is_expired(issued + Duration::from_secs(170)));
        assert!(budget.is_expired(issued + Duration::from_secs(181)));

        let no_amz = validate_download_url("https://s6.booth.pm/downloadables/1/a.zip").unwrap();
        let est = TtlBudget::from_dlurl(&no_amz, issued);
        assert_eq!(est.expires_at(), issued + Duration::from_secs(180));
        assert_eq!(est.remaining(issued), Duration::from_secs(170));
    }

    #[test]
    fn classify_exchange_response_covers_all_branches() {
        let encoded_dlurl = "https%3A%2F%2Fs6.booth.pm%2Fdownloadables%2F12345678%2Fsample.zip%3FX-Amz-Expires%3D180%26X-Amz-Signature%3DSECRET";
        let loc_handoff = format!(
            "booth-library-manager://item-import?dlurl={encoded_dlurl}&item_id=7437723&variation_id=7654321&order_id"
        );
        let out = classify_exchange_response(302, Some(&loc_handoff), "", b"").unwrap();
        assert!(matches!(out, ExchangeOutcome::Handoff(_)));

        let out_direct = classify_exchange_response(302, Some(SAMPLE_CDN_DLURL), "", b"").unwrap();
        assert!(matches!(out_direct, ExchangeOutcome::DirectUrl(_)));

        assert_eq!(
            classify_exchange_response(302, Some("https://booth.pm/users/sign_in"), "", b""),
            Err(DeeplinkError::SessionInvalid)
        );
        assert_eq!(
            classify_exchange_response(
                403,
                None,
                "cf-mitigated: challenge\n",
                b"<html>Just a moment...</html>"
            ),
            Err(DeeplinkError::Blocked {
                status: 403,
                cf: true
            })
        );
        assert_eq!(
            classify_exchange_response(429, None, "", b"too many requests"),
            Err(DeeplinkError::Blocked {
                status: 429,
                cf: false
            })
        );
        assert!(matches!(
            classify_exchange_response(400, None, "", b""),
            Err(DeeplinkError::UnexpectedResponse { status: 400, .. })
        ));
        assert!(matches!(
            classify_exchange_response(404, None, "", b""),
            Err(DeeplinkError::UnexpectedResponse { status: 404, .. })
        ));
        assert!(matches!(
            classify_exchange_response(200, None, "", b"<!doctype html><html>ok</html>"),
            Err(DeeplinkError::UnexpectedResponse { status: 200, .. })
        ));
        assert!(matches!(
            classify_exchange_response(302, Some("https://evil.com/x.zip"), "", b""),
            Err(DeeplinkError::UnexpectedResponse { status: 302, .. })
        ));
        let back_to_dl = classify_exchange_response(
            302,
            Some("https://booth.pm/downloadables/12345678"),
            "",
            b"",
        )
        .unwrap_err();
        assert!(matches!(
            back_to_dl,
            DeeplinkError::UnexpectedResponse { status: 302, .. }
        ));
        assert!(back_to_dl.user_message().contains("重定向回下载页"));
        assert!(!back_to_dl.user_message().contains("Cookie"));
    }

    #[test]
    fn classify_download_status_treats_301_to_downloadables_as_expired() {
        assert_eq!(
            classify_download_status(
                301,
                Some("https://booth.pm/downloadables/12345678"),
                "",
                b"",
                true
            ),
            Err(DeeplinkError::Expired { can_retry: true })
        );
        assert_eq!(
            classify_download_status(
                302,
                Some("https://booth.pm/downloadables/12345678?variation_id=1"),
                "",
                b"",
                false
            ),
            Err(DeeplinkError::Expired { can_retry: false })
        );
        assert_eq!(
            classify_download_status(307, Some("/downloadables/12345678"), "", b"", true),
            Err(DeeplinkError::Expired { can_retry: true })
        );
        assert_eq!(
            classify_download_status(
                308,
                Some("/downloadables/12345678?variation_id=1"),
                "",
                b"",
                false
            ),
            Err(DeeplinkError::Expired { can_retry: false })
        );
        assert_eq!(
            classify_download_status(
                403,
                None,
                "",
                b"<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>",
                true
            ),
            Err(DeeplinkError::Expired { can_retry: true })
        );
        assert!(matches!(
            classify_download_status(302, Some("https://evil.example/a.zip"), "", b"", true),
            Err(DeeplinkError::UnexpectedResponse { status: 302, .. })
        ));
    }

    #[test]
    fn model_b_retries_once_on_301_expiry_and_succeeds() {
        let dir = tmpdir("retry_once");
        let zip = valid_zip_bytes();
        let mut ok_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            zip.len()
        )
        .into_bytes();
        ok_resp.extend_from_slice(&zip);

        let expired_resp = b"HTTP/1.1 301 Moved Permanently\r\nLocation: https://booth.pm/downloadables/12345678\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec();

        let (base, seen) = mock_http_server(vec![expired_resp, ok_resp]);
        let dl_client = make_download_no_redirect(&AppConfig {
            cookie: Some("_plaza_session_nktz7u=SECRET_SESS".to_string()),
            proxy_enabled: Some(false),
            ..AppConfig::default()
        });
        let input = parse_deeplink(SAMPLE_DEEPLINK).unwrap();
        let now = parse_amz_date("20261224T120000Z").unwrap();
        let mut exchange_calls = 0usize;

        let outcome = download_deeplink_with(
            &input,
            &DeeplinkDownloadOptions {
                out_root: &dir,
                dry_run: false,
                rate_limit: 0.0,
                keep_failed: false,
            },
            |_| {
                exchange_calls += 1;
                let url = if exchange_calls == 1 {
                    SAMPLE_DLURL
                } else {
                    SAMPLE_CDN_DLURL
                };
                Ok(ExchangeOutcome::Handoff(HandoffPayload {
                    dlurl: validate_download_url(url).unwrap(),
                    downloadable_filename: Some("7437723_sample.zip".to_string()),
                    item_id: Some("7437723".to_string()),
                    variation_id: Some("7654321".to_string()),
                    downloadable_id: Some("12345678".to_string()),
                    client: None,
                }))
            },
            |_, dest, can_retry| {
                download_presigned_at(
                    &dl_client,
                    &format!("{base}/file.zip"),
                    dest,
                    false,
                    can_retry,
                )
            },
            |_| {
                Ok(ItemJson {
                    id: "7437723".to_string(),
                    name: "Sample Free".to_string(),
                    price: serde_json::json!(0),
                    ..ItemJson::default()
                })
            },
            |_, _| Ok(()),
            |_, _| Ok(()),
            || now,
        )
        .unwrap();

        assert_eq!(exchange_calls, 2, "模型 B 在 301 过期后应重取恰好 1 次");
        assert!(outcome.retried_on_expiry);
        assert!(!outcome.skipped);
        assert!(outcome.dest_file.is_file());
        {
            let requests = seen.lock().unwrap();
            assert_eq!(requests.len(), 2);
            for raw_req in requests.iter() {
                let lower = raw_req.to_ascii_lowercase();
                assert!(!lower.contains("cookie:"), "CDN 下载请求不得携带 Cookie 头");
                assert!(
                    !lower.contains("authorization:"),
                    "CDN 下载请求不得携带 Authorization 头"
                );
            }
        }

        let booth_txt = std::fs::read_to_string(outcome.target_dir.join("booth.txt")).unwrap();
        let target_dir_str = outcome.target_dir.display().to_string();
        let dest_file_str = outcome.dest_file.display().to_string();
        for leak in ["X-Amz", "SECRETSIG", "s6.booth.pm", "cdn-s6.booth.pm"] {
            assert!(
                !booth_txt.contains(leak),
                "booth.txt 不得包含预签名下载链接"
            );
            assert!(
                !target_dir_str.contains(leak),
                "目录名不得包含预签名下载链接"
            );
            assert!(
                !dest_file_str.contains(leak),
                "文件名不得包含预签名下载链接"
            );
        }

        let second_outcome = download_deeplink_with(
            &input,
            &DeeplinkDownloadOptions {
                out_root: &dir,
                dry_run: false,
                rate_limit: 0.0,
                keep_failed: false,
            },
            |_| {
                Ok(ExchangeOutcome::Handoff(HandoffPayload {
                    dlurl: validate_download_url(SAMPLE_DLURL).unwrap(),
                    downloadable_filename: Some("7437723_sample.zip".to_string()),
                    item_id: Some("7437723".to_string()),
                    variation_id: Some("7654321".to_string()),
                    downloadable_id: Some("12345678".to_string()),
                    client: None,
                }))
            },
            |_, _, _| panic!("已存在有效文件时应幂等跳过，不得重新下载"),
            |_| {
                Ok(ItemJson {
                    id: "7437723".to_string(),
                    name: "Sample Free".to_string(),
                    price: serde_json::json!(0),
                    ..ItemJson::default()
                })
            },
            |_, _| Ok(()),
            |_, _| Ok(()),
            || now,
        )
        .unwrap();
        assert!(second_outcome.skipped);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn model_b_caps_expiry_retry_at_one_and_handoff_never_retries() {
        let dir = tmpdir("retry_cap");
        let expired = b"HTTP/1.1 301 Moved Permanently\r\nLocation: https://booth.pm/downloadables/12345678\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec();
        let (base, _) = mock_http_server(vec![expired.clone(), expired.clone(), expired]);
        let dl_client = make_download_no_redirect(&AppConfig::default());
        let now = parse_amz_date("20261224T120000Z").unwrap();
        let free_item = ItemJson {
            id: "7437723".to_string(),
            name: "Free Asset".to_string(),
            price: serde_json::json!(0),
            ..ItemJson::default()
        };

        let input_b = parse_deeplink(SAMPLE_DEEPLINK).unwrap();
        let mut ex_calls = 0usize;
        let err_b = download_deeplink_with(
            &input_b,
            &DeeplinkDownloadOptions {
                out_root: &dir,
                dry_run: false,
                rate_limit: 0.0,
                keep_failed: false,
            },
            |_| {
                ex_calls += 1;
                Ok(ExchangeOutcome::Handoff(HandoffPayload {
                    dlurl: validate_download_url(SAMPLE_DLURL).unwrap(),
                    downloadable_filename: Some("a.zip".to_string()),
                    item_id: Some("7437723".to_string()),
                    variation_id: Some("7654321".to_string()),
                    downloadable_id: Some("12345678".to_string()),
                    client: None,
                }))
            },
            |_, dest, can_retry| {
                download_presigned_at(&dl_client, &format!("{base}/f.zip"), dest, false, can_retry)
            },
            |_| Ok(free_item.clone()),
            |_, _| Ok(()),
            |_, _| Ok(()),
            || now,
        )
        .unwrap_err();
        assert_eq!(ex_calls, 1 + MAX_EXCHANGE_RETRIES_ON_EXPIRED);
        assert_eq!(err_b, DeeplinkError::Expired { can_retry: false });

        let encoded_dlurl = "https%3A%2F%2Fs6.booth.pm%2Fdownloadables%2F12345678%2Fsample.zip%3FX-Amz-Date%3D20261224T120000Z%26X-Amz-Expires%3D180%26X-Amz-Signature%3DSECRETSIG";
        let input_h = parse_deeplink(&format!(
            "booth-library-manager://item-import?dlurl={encoded_dlurl}&item_id=7437723&downloadable_filename=a.zip"
        ))
        .unwrap();
        let mut dl_calls = 0usize;
        let err_h = download_deeplink_with(
            &input_h,
            &DeeplinkDownloadOptions {
                out_root: &dir,
                dry_run: false,
                rate_limit: 0.0,
                keep_failed: false,
            },
            |_| panic!("handoff 不应走兑换"),
            |_, dest, can_retry| {
                dl_calls += 1;
                download_presigned_at(&dl_client, &format!("{base}/f.zip"), dest, false, can_retry)
            },
            |_| Ok(free_item.clone()),
            |_, _| Ok(()),
            |_, _| Ok(()),
            || now,
        )
        .unwrap_err();
        assert_eq!(dl_calls, 1, "handoff 过期不得重试");
        assert_eq!(err_h, DeeplinkError::Expired { can_retry: false });
        assert!(err_h.user_message().contains("重新点击下载按钮"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn paid_item_guard_fails_closed_before_download() {
        let dir = tmpdir("paid_guard");
        let now = parse_amz_date("20261224T120000Z").unwrap();
        let encoded_dlurl = "https%3A%2F%2Fs6.booth.pm%2Fdownloadables%2F12345678%2Fpaid.zip%3FX-Amz-Date%3D20261224T120000Z%26X-Amz-Expires%3D180%26X-Amz-Signature%3DSECRETSIG";
        let input = parse_deeplink(&format!(
            "booth-library-manager://item-import?dlurl={encoded_dlurl}&item_id=7437723&variation_id=555&downloadable_filename=paid.zip"
        ))
        .unwrap();
        let err = download_deeplink_with(
            &input,
            &DeeplinkDownloadOptions {
                out_root: &dir,
                dry_run: false,
                rate_limit: 0.0,
                keep_failed: false,
            },
            |_| panic!("handoff 不应兑换"),
            |_, _, _| panic!("付费商品不得触发下载"),
            |_| {
                Ok(ItemJson {
                    id: "7437723".to_string(),
                    name: "Paid Asset".to_string(),
                    price: serde_json::json!(1500),
                    variations: vec![crate::fetch::VariationJson {
                        id: "555".to_string(),
                        price: Some(1500),
                        downloadable: None,
                    }],
                    ..ItemJson::default()
                })
            },
            |_, _| Ok(()),
            |_, _| Ok(()),
            || now,
        )
        .unwrap_err();
        assert_eq!(err, DeeplinkError::PaidUnsupported);
        assert!(std::fs::read_dir(&dir).unwrap().next().is_none());

        let null_var_paid_item = ItemJson {
            id: "7437723".to_string(),
            name: "Paid Asset".to_string(),
            price: serde_json::json!(1500),
            variations: vec![crate::fetch::VariationJson {
                id: "555".to_string(),
                price: None,
                downloadable: None,
            }],
            ..ItemJson::default()
        };
        assert_eq!(
            check_item_paid_guard(&null_var_paid_item, Some("555")),
            Err(DeeplinkError::PaidUnsupported)
        );

        let unknown_price_item = ItemJson {
            id: "7437723".to_string(),
            name: "Unknown Price".to_string(),
            price: serde_json::json!(null),
            variations: vec![],
            ..ItemJson::default()
        };
        assert_eq!(
            check_item_paid_guard(&unknown_price_item, None),
            Err(DeeplinkError::PaidUnsupported)
        );

        let mixed_free_var = ItemJson {
            id: "7437723".to_string(),
            name: "Mixed Asset".to_string(),
            price: serde_json::json!(0),
            variations: vec![
                crate::fetch::VariationJson {
                    id: "100".to_string(),
                    price: Some(0),
                    downloadable: None,
                },
                crate::fetch::VariationJson {
                    id: "200".to_string(),
                    price: Some(1200),
                    downloadable: None,
                },
            ],
            ..ItemJson::default()
        };
        assert_eq!(check_item_paid_guard(&mixed_free_var, Some("100")), Ok(()));
        assert_eq!(
            check_item_paid_guard(&mixed_free_var, Some("200")),
            Err(DeeplinkError::PaidUnsupported)
        );
        assert_eq!(
            check_item_paid_guard(&mixed_free_var, None),
            Err(DeeplinkError::PaidUnsupported)
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_or_unfetchable_metadata_fails_closed_without_creating_dir() {
        let dir = tmpdir("meta_fail_closed");
        let now = parse_amz_date("20261224T120000Z").unwrap();
        let encoded_dlurl = "https%3A%2F%2Fs6.booth.pm%2Fdownloadables%2F12345678%2Fpack.zip%3FX-Amz-Date%3D20261224T120000Z%26X-Amz-Expires%3D180%26X-Amz-Signature%3DSECRETSIG";

        let handoff_no_id = parse_deeplink(&format!(
            "booth-library-manager://item-import?dlurl={encoded_dlurl}&downloadable_filename=pack.zip"
        ))
        .unwrap();
        let err_missing = download_deeplink_with(
            &handoff_no_id,
            &DeeplinkDownloadOptions {
                out_root: &dir,
                dry_run: false,
                rate_limit: 0.0,
                keep_failed: false,
            },
            |_| panic!("handoff 不应兑换"),
            |_, _, _| panic!("缺少元数据时不得触发下载"),
            |_| panic!("缺 item_id 时不应调用 fetch_item"),
            |_, _| Ok(()),
            |_, _| Ok(()),
            || now,
        )
        .unwrap_err();
        assert_eq!(err_missing, DeeplinkError::MetadataMissing);
        assert!(std::fs::read_dir(&dir).unwrap().next().is_none());

        let direct_url_exchange = parse_deeplink(SAMPLE_DEEPLINK).unwrap();
        let err_direct = download_deeplink_with(
            &direct_url_exchange,
            &DeeplinkDownloadOptions {
                out_root: &dir,
                dry_run: false,
                rate_limit: 0.0,
                keep_failed: false,
            },
            |_| {
                Ok(ExchangeOutcome::DirectUrl(
                    validate_download_url(SAMPLE_DLURL).unwrap(),
                ))
            },
            |_, _, _| panic!("无 item_id 时不得触发下载"),
            |_| panic!("无 item_id 时不应调用 fetch_item"),
            |_, _| Ok(()),
            |_, _| Ok(()),
            || now,
        )
        .unwrap_err();
        assert_eq!(err_direct, DeeplinkError::MetadataMissing);
        assert!(std::fs::read_dir(&dir).unwrap().next().is_none());

        let handoff_with_id = parse_deeplink(&format!(
            "booth-library-manager://item-import?dlurl={encoded_dlurl}&item_id=7437723&downloadable_filename=pack.zip"
        ))
        .unwrap();
        let err_fetch = download_deeplink_with(
            &handoff_with_id,
            &DeeplinkDownloadOptions {
                out_root: &dir,
                dry_run: false,
                rate_limit: 0.0,
                keep_failed: false,
            },
            |_| panic!("handoff 不应兑换"),
            |_, _, _| panic!("元数据拉取失败时不得触发下载"),
            |_| Err("HTTP 503".to_string()),
            |_, _| Ok(()),
            |_, _| Ok(()),
            || now,
        )
        .unwrap_err();
        assert_eq!(
            err_fetch,
            DeeplinkError::MetadataFetchFailed("HTTP 503".to_string())
        );
        assert!(std::fs::read_dir(&dir).unwrap().next().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn booth_host_rejects_malformed_dns_labels_while_cdn_stays_strict_rfc() {
        assert!(is_booth_host("booth.pm"));
        assert!(is_booth_host("my_shop.booth.pm"));
        assert!(is_booth_host("12345shop.booth.pm"));
        assert!(!is_booth_host("-.booth.pm"));
        assert!(!is_booth_host("a..booth.pm"));
        assert!(!is_booth_host("evilbooth.pm"));
        assert!(!is_booth_host("booth.pm.evil.com"));

        assert!(is_download_cdn_host("s6.booth.pm"));
        assert!(is_download_cdn_host("cdn-s6.booth.pm"));
        assert!(!is_download_cdn_host("my_shop.booth.pm"));
        assert!(!is_download_cdn_host("booth.pm"));
        assert!(!is_download_cdn_host("-.booth.pm"));
    }

    #[test]
    fn exchange_http_fixture_parses_302_handoff_and_strips_network_url() {
        let encoded_dlurl = "https%3A%2F%2Fs6.booth.pm%2Fdownloadables%2F12345678%2Fsample.zip%3FX-Amz-Date%3D20261224T120000Z%26X-Amz-Expires%3D180%26X-Amz-Signature%3DSECRETSIG";
        let resp = format!(
            "HTTP/1.1 302 Found\r\nLocation: booth-library-manager://item-import?dlurl={encoded_dlurl}&downloadable_filename=sample.zip&item_id=7437723&order_id&variation_id=7654321\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
        .into_bytes();
        let (base, _) = mock_http_server(vec![resp]);
        let client = make_session_no_redirect(&AppConfig::default(), None);
        let outcome = exchange_deeplink_at(
            &client,
            &format!("{base}/downloadables/12345678/deeplink?client=booth-library-manager"),
        )
        .unwrap();
        match outcome {
            ExchangeOutcome::Handoff(p) => {
                assert_eq!(p.item_id.as_deref(), Some("7437723"));
                assert_eq!(p.downloadable_filename.as_deref(), Some("sample.zip"));
                assert_eq!(format!("{}", p.dlurl), "REDACTED");
            }
            _ => panic!("expected Handoff"),
        }

        let err = exchange_deeplink_at(
            &client,
            "http://127.0.0.1:1/downloadables/1/deeplink?X-Amz-Signature=TOPSECRET",
        )
        .unwrap_err();
        assert!(
            !err.user_message().contains("TOPSECRET"),
            "网络错误不得泄露 URL 签名"
        );
    }

    #[test]
    fn corrupt_and_html_downloads_honor_keep_failed_contract() {
        let dir = tmpdir("keep_failed");
        let full = valid_zip_bytes();
        let truncated = full[..full.len() - 1].to_vec();
        let mut resp_bad = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            truncated.len()
        )
        .into_bytes();
        resp_bad.extend_from_slice(&truncated);

        let html = b"<!doctype html><html><body>login</body></html>";
        let mut resp_html = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            html.len()
        )
        .into_bytes();
        resp_html.extend_from_slice(html);

        let (base, _) = mock_http_server(vec![resp_bad, resp_html]);
        let dl_client = make_download_no_redirect(&AppConfig::default());

        let dest1 = dir.join("bad.zip");
        let err1 =
            download_presigned_at(&dl_client, &format!("{base}/bad.zip"), &dest1, false, false)
                .unwrap_err();
        assert!(matches!(err1, DeeplinkError::CorruptDownload(_)));
        assert!(!dest1.exists());
        assert!(!part_path(&dest1).exists());

        let dest2 = dir.join("login.zip");
        let err2 = download_presigned_at(
            &dl_client,
            &format!("{base}/login.zip"),
            &dest2,
            true,
            false,
        )
        .unwrap_err();
        assert!(matches!(err2, DeeplinkError::CorruptDownload(_)));
        assert!(!dest2.exists());
        assert!(part_path(&dest2).exists());
        assert!(err2.user_message().contains("已保留"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_tool_scheme_handoff_validates_redacts_and_disables_reexchange() {
        let dl = "https%3A%2F%2Fs6.booth.pm%2F00000000-0000-0000-0000-000000000000%2Ff%2F12345678%2F12345678%2Fsample.zip%3FX-Amz-Date%3D20261225T120000Z%26X-Amz-Expires%3D180%26X-Amz-Signature%3DTOPSECRET";
        let raw = format!(
            "booth-vault-toolhub://handoff?dlurl={dl}&downloadable_filename=sample.zip&item_id=7437723&variation_id=9988&order_id="
        );
        let parsed = parse_tool_scheme(&raw).unwrap();
        assert_eq!(parsed.kind, DeeplinkKind::ToolScheme);
        assert!(!parsed.label.contains("TOPSECRET"));
        assert!(!parsed.label.contains("X-Amz-Signature"));
        assert!(!parsed.label.contains("s6.booth.pm"));
        assert!(parsed.label.contains("7437723"));
        assert!(parsed.label.contains("sample.zip"));
        assert!(matches!(parsed.target, DeeplinkTarget::Handoff(_)));

        let paid = format!("booth-vault-toolhub://handoff?dlurl={dl}&order_id=ORD999");
        assert!(matches!(
            parse_tool_scheme(&paid).unwrap_err(),
            DeeplinkError::PaidUnsupported
        ));

        let bad_host = "booth-vault-toolhub://handoff?dlurl=https%3A%2F%2Fevil.example%2Fa.zip";
        assert!(matches!(
            parse_tool_scheme(bad_host).unwrap_err(),
            DeeplinkError::InvalidUrl(_)
        ));

        let bad_file =
            format!("booth-vault-toolhub://handoff?dlurl={dl}&downloadable_filename=..%2Fbad.zip");
        assert!(matches!(
            parse_tool_scheme(&bad_file).unwrap_err(),
            DeeplinkError::InvalidFilename
        ));

        let too_long = format!("{raw}&pad={}", "a".repeat(MAX_HANDOFF_URL_LEN));
        assert!(matches!(
            parse_tool_scheme(&too_long).unwrap_err(),
            DeeplinkError::InvalidUrl(_)
        ));

        let dir = tmpdir("tool_handoff_no_reexchange");
        let opts = DeeplinkDownloadOptions {
            out_root: &dir,
            dry_run: false,
            rate_limit: 0.0,
            keep_failed: false,
        };
        let mut exchange_called = false;
        let err = download_deeplink_with(
            &parsed,
            &opts,
            |_link| {
                exchange_called = true;
                panic!("handoff must never call exchange_fn")
            },
            |_dlurl, _dest, _can_retry| Ok(()),
            |id| {
                Ok(ItemJson {
                    id: id.to_string(),
                    name: "Sample Free".to_string(),
                    price: serde_json::json!(0),
                    ..ItemJson::default()
                })
            },
            |_t, _d| Ok(()),
            |_c, _d| Ok(()),
            || SystemTime::UNIX_EPOCH + Duration::from_secs(2_000_000_000),
        )
        .unwrap_err();
        assert!(!exchange_called);
        assert_eq!(err, DeeplinkError::Expired { can_retry: false });
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn download_deeplink_with_progress_cancels_and_cleans_part() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let total_len: usize = 512 * 1024;
        std::thread::spawn(move || {
            let Ok((mut s, _)) = listener.accept() else {
                return;
            };
            let mut req = [0u8; 2048];
            let _ = s.read(&mut req);
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\n\
                 Content-Length: {total_len}\r\nConnection: close\r\n\r\n"
            );
            let _ = s.write_all(hdr.as_bytes());
            let chunk = vec![0x33u8; 64 * 1024];
            for _ in 0..8 {
                if s.write_all(&chunk).is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(30));
            }
        });
        let dir = tmpdir("dl_cancel_mid");
        let dest = dir.join("item.zip");
        let dl_client = make_download_no_redirect(&AppConfig::default());
        let cancel = AtomicBool::new(false);
        let mut seen = 0usize;
        let err = download_presigned_at_with(
            &dl_client,
            &format!("http://127.0.0.1:{port}/item.zip?X-Amz-Signature=TOPSECRET"),
            &dest,
            true,
            false,
            &cancel,
            &mut |p| {
                seen += 1;
                if p.downloaded > 0 {
                    cancel.store(true, Ordering::Release);
                }
            },
        )
        .unwrap_err();
        assert_eq!(err, DeeplinkError::Cancelled);
        assert!(!err.user_message().contains("TOPSECRET"));
        assert!(seen >= 2);
        assert!(!dest.exists());
        assert!(!part_path(&dest).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn generate_ping_nonce_is_lowercase_hex_and_unique() {
        let a = generate_ping_nonce();
        let b = generate_ping_nonce();
        assert_eq!(a.len(), 32);
        assert_eq!(b.len(), 32);
        assert!(is_valid_ping_nonce(&a));
        assert!(is_valid_ping_nonce(&b));
        assert_ne!(a, b);
    }

    #[test]
    fn parse_tool_ping_accepts_all_client_kinds_and_sanitizes_optionals() {
        let nonce = "0123456789abcdef0123456789abcdef";
        for (raw_kind, expected_kind, ver, handler) in [
            ("chromium", ExtensionClientKind::Chromium, "0.1.0", "Edge"),
            ("firefox", ExtensionClientKind::Firefox, "1.2.3", "Firefox"),
            (
                "userscript",
                ExtensionClientKind::Userscript,
                "1.5.0.0",
                "Tampermonkey",
            ),
        ] {
            let url = format!(
                "booth-vault-toolhub://ping?nonce={nonce}&client={raw_kind}&ext_ver={ver}&handler={handler}"
            );
            assert!(is_tool_ping_url(&url));
            let parsed = parse_tool_ping(&url).unwrap();
            assert_eq!(parsed.nonce, nonce);
            assert_eq!(parsed.client.kind, expected_kind);
            assert_eq!(parsed.client.kind.as_str(), raw_kind);
            assert_eq!(parsed.client.version.as_deref(), Some(ver));
            assert_eq!(parsed.client.handler.as_deref(), Some(handler));
        }

        let upper = format!("BOOTH-VAULT-TOOLHUB://PING/?nonce={nonce}&client=CHROMIUM");
        assert!(is_tool_ping_url(&upper));
        let parsed_upper = parse_tool_ping(&upper).unwrap();
        assert_eq!(parsed_upper.client.kind, ExtensionClientKind::Chromium);
        assert_eq!(parsed_upper.client.version, None);
        assert_eq!(parsed_upper.client.handler, None);

        let bad_opt = format!(
            "booth-vault-toolhub://ping?nonce={nonce}&client=userscript&ext_ver=1.0.0-beta&handler=Bad%3Cscript%3E"
        );
        let degraded = parse_tool_ping(&bad_opt).unwrap();
        assert_eq!(degraded.client.kind, ExtensionClientKind::Userscript);
        assert_eq!(degraded.client.version, None);
        assert_eq!(degraded.client.handler, None);

        let seg_overflow = format!(
            "booth-vault-toolhub://ping?nonce={nonce}&client=chromium&ext_ver=1.70000.0&handler={}",
            "x".repeat(33)
        );
        let degraded2 = parse_tool_ping(&seg_overflow).unwrap();
        assert_eq!(degraded2.client.version, None);
        assert_eq!(degraded2.client.handler, None);
    }

    #[test]
    fn parse_tool_ping_rejects_malformed_inputs() {
        let nonce = "0123456789abcdef0123456789abcdef";
        let oversized = format!(
            "booth-vault-toolhub://ping?nonce={nonce}&client=chromium&pad={}",
            "a".repeat(MAX_PING_URL_LEN)
        );
        assert!(!is_tool_ping_url("booth-vault-toolhub://handoff?dlurl=x"));
        assert!(!is_tool_ping_url("https://booth.pm/ping"));

        for bad in [
            "".to_string(),
            "booth-vault-toolhub://ping?nonce=short&client=chromium".to_string(),
            "booth-vault-toolhub://ping?nonce=0123456789ABCDEF&client=chromium".to_string(),
            format!("booth-vault-toolhub://ping?nonce={nonce}&client=safari"),
            "booth-vault-toolhub://ping?client=chromium".to_string(),
            format!("booth-vault-toolhub://ping?nonce={nonce}"),
            format!("booth-vault-toolhub://pong?nonce={nonce}&client=chromium"),
            format!("booth-vault-toolhub://ping/extra?nonce={nonce}&client=chromium"),
            format!("booth-vault-toolhub://user@ping?nonce={nonce}&client=chromium"),
            format!("booth-vault-toolhub://ping:8080?nonce={nonce}&client=chromium"),
            format!("booth-vault-toolhub://ping?nonce={nonce}&client=chromium\n"),
            format!("booth-vault-toolhub://ping?nonce={nonce}&client=chromium&nonce={nonce}"),
            format!("booth-vault-toolhub://ping?nonce={nonce}&client=chromium&client=firefox"),
            oversized,
        ] {
            assert!(parse_tool_ping(&bad).is_err(), "expected rejection: {bad}");
        }
    }

    #[test]
    fn handoff_extracts_client_identity_and_ignores_malformed_identity() {
        let dl = "https%3A%2F%2Fs6.booth.pm%2Fdownloadables%2F12345678%2Fsample.zip%3FX-Amz-Date%3D20261225T120000Z%26X-Amz-Expires%3D180%26X-Amz-Signature%3DSECRETSIG";
        let with_id = format!(
            "booth-vault-toolhub://handoff?dlurl={dl}&item_id=7437723&bvt_client=chromium&bvt_ver=0.1.0&bvt_handler=Edge"
        );
        let DeeplinkTarget::Handoff(p1) = parse_tool_scheme(&with_id).unwrap().target else {
            panic!("expected handoff");
        };
        assert_eq!(
            p1.client,
            Some(ExtensionClientInfo {
                kind: ExtensionClientKind::Chromium,
                version: Some("0.1.0".to_string()),
                handler: Some("Edge".to_string()),
            })
        );

        let bad_ver = format!(
            "booth-vault-toolhub://handoff?dlurl={dl}&item_id=7437723&bvt_client=userscript&bvt_ver=bad&bvt_handler=Tamper%21"
        );
        let DeeplinkTarget::Handoff(p2) = parse_tool_scheme(&bad_ver).unwrap().target else {
            panic!("expected handoff");
        };
        assert_eq!(
            p2.client,
            Some(ExtensionClientInfo {
                kind: ExtensionClientKind::Userscript,
                version: None,
                handler: None,
            })
        );

        let bad_client = format!(
            "booth-vault-toolhub://handoff?dlurl={dl}&item_id=7437723&bvt_client=invalid&bvt_ver=1.0.0"
        );
        let DeeplinkTarget::Handoff(p3) = parse_tool_scheme(&bad_client).unwrap().target else {
            panic!("expected handoff");
        };
        assert_eq!(p3.client, None);
    }
}
