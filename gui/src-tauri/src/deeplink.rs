//! 外壳层深链路由：统一收口冷启动 / 单实例转发 / macOS `Opened`，并用不透明令牌隔离敏感 URL。
//!
//! 安全与行为契约（ADR-0001 SI-1/SI-2/SI-4）：
//!   - 单一事实源在 `engine::deeplink`：壳层不自造解析器，前端 TS 不接触原始 URL；
//!   - 默认仅接受 `booth-vault-toolhub://deeplink?url=...` 与 `booth-vault-toolhub://handoff?...`；
//!     `booth-library-manager://item-import?...` 仅在用户显式开启「官方协议 opt-in 接管」配置时放行，
//!     其余 scheme 一律拒绝且脱敏提示；
//!   - 校验通过的 `DeeplinkInput`（内含 `SecretUrl`）只留在 Rust 内存并分配短时单次不透明令牌，
//!     IPC 与前端仅收脱敏摘要；
//!   - 去重表仅存非可逆指纹，不缓存原始 URL；
//!   - 警告：`tauri-plugin-deep-link` 在 debug 构建对未配置 scheme 会 `tracing::warn!` 原文 URL，
//!     本 crate 禁止挂接无过滤的 `tracing` 订阅器到 `tauri_plugin_deep_link` target。

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime};

use engine::config::{allow_official_protocol_takeover, load_config};
use engine::deeplink::{
    DeeplinkInput, DeeplinkKind, DeeplinkTarget, ExtensionClientInfo, OFFICIAL_HANDOFF_SCHEME,
    PingPayload, TOOL_SCHEME, generate_ping_nonce, is_tool_ping_url, parse_official_handoff,
    parse_tool_ping, parse_tool_scheme,
};

pub const DEEPLINK_NOTICE_EVENT: &str = "deeplink://notice";
pub const EXTENSION_PING_EVENT: &str = "extension://ping-ok";

const DEDUP_WINDOW: Duration = Duration::from_secs(3);
const TOKEN_TTL: Duration = Duration::from_secs(300);
const MAX_PENDING_TOKENS: usize = 32;
const MAX_PENDING_NOTICES: usize = 32;

const PING_NONCE_TTL: Duration = Duration::from_secs(60);
const PING_POST_HIT_GRACE: Duration = Duration::from_secs(3);
const PING_STATUS_RETENTION: Duration = Duration::from_secs(120);
const MAX_ACTIVE_PINGS: usize = 16;
const MAX_CLIENTS_PER_PING: usize = 8;

static TOKEN_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeeplinkSummary {
    pub token: String,
    pub kind: DeeplinkKind,
    pub label: String,
    pub item_id: Option<String>,
    pub variation_id: Option<String>,
    pub downloadable_id: Option<String>,
    pub filename: Option<String>,
    pub requires_cookie: bool,
    pub source: Option<String>,
    pub client: Option<Box<ExtensionClientInfo>>,
}

impl DeeplinkSummary {
    fn from_input(token: String, input: &DeeplinkInput, source: Option<String>) -> Self {
        match &input.target {
            DeeplinkTarget::Https(link) => Self {
                token,
                kind: input.kind,
                label: link.display_label.clone(),
                item_id: None,
                variation_id: link.variation_id.clone(),
                downloadable_id: Some(link.downloadable_id.clone()),
                filename: None,
                requires_cookie: true,
                source: Some("deeplink".to_string()),
                client: None,
            },
            DeeplinkTarget::Handoff(payload) => Self {
                token,
                kind: input.kind,
                label: input.label.clone(),
                item_id: payload.item_id.clone(),
                variation_id: payload.variation_id.clone(),
                downloadable_id: payload.downloadable_id.clone(),
                filename: payload.downloadable_filename.clone(),
                requires_cookie: false,
                source,
                client: payload.client.clone().map(Box::new),
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionPingResult {
    pub nonce: String,
    pub client: ExtensionClientInfo,
    pub elapsed_ms: u64,
    pub received_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PingPollStatus {
    pub matched: bool,
    pub clients: Vec<ExtensionClientInfo>,
    pub elapsed_ms: Option<u64>,
}

struct PendingPingEntry {
    issued_at: Instant,
    first_hit_at: Option<Instant>,
    first_hit_elapsed_ms: Option<u64>,
    seen_clients: Vec<ExtensionClientInfo>,
}

#[derive(Default)]
struct PendingPingsInner {
    entries: HashMap<String, PendingPingEntry>,
    order: VecDeque<String>,
}

#[derive(Clone, Default)]
pub struct PendingPings(Arc<Mutex<PendingPingsInner>>);

impl PendingPings {
    fn lock(&self) -> MutexGuard<'_, PendingPingsInner> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn issue_nonce(&self) -> String {
        self.issue_nonce_at(Instant::now())
    }

    pub fn issue_nonce_at(&self, now: Instant) -> String {
        let mut inner = self.lock();
        prune_pings(&mut inner, now);
        while inner.entries.len() >= MAX_ACTIVE_PINGS {
            if let Some(oldest) = inner.order.pop_front() {
                inner.entries.remove(&oldest);
            } else {
                break;
            }
        }
        let mut nonce = generate_ping_nonce();
        while inner.entries.contains_key(&nonce) {
            nonce = generate_ping_nonce();
        }
        inner.entries.insert(
            nonce.clone(),
            PendingPingEntry {
                issued_at: now,
                first_hit_at: None,
                first_hit_elapsed_ms: None,
                seen_clients: Vec::new(),
            },
        );
        inner.order.push_back(nonce.clone());
        nonce
    }

    pub fn verify_ping(&self, payload: PingPayload) -> Option<ExtensionPingResult> {
        self.verify_ping_at(payload, Instant::now())
    }

    pub fn verify_ping_at(
        &self,
        payload: PingPayload,
        now: Instant,
    ) -> Option<ExtensionPingResult> {
        let mut inner = self.lock();
        prune_pings(&mut inner, now);
        let entry = inner.entries.get_mut(&payload.nonce)?;
        if now.saturating_duration_since(entry.issued_at) >= PING_NONCE_TTL {
            return None;
        }
        if let Some(first_hit) = entry.first_hit_at
            && now.saturating_duration_since(first_hit) >= PING_POST_HIT_GRACE
        {
            return None;
        }
        if entry.seen_clients.contains(&payload.client) {
            return None;
        }
        if entry.seen_clients.len() >= MAX_CLIENTS_PER_PING {
            return None;
        }
        let elapsed_ms = now.saturating_duration_since(entry.issued_at).as_millis() as u64;
        if entry.first_hit_at.is_none() {
            entry.first_hit_at = Some(now);
            entry.first_hit_elapsed_ms = Some(elapsed_ms);
        }
        entry.seen_clients.push(payload.client.clone());
        let received_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        Some(ExtensionPingResult {
            nonce: payload.nonce,
            client: payload.client,
            elapsed_ms,
            received_at,
        })
    }

    pub fn poll_status(&self, nonce: &str) -> PingPollStatus {
        self.poll_status_at(nonce, Instant::now())
    }

    pub fn poll_status_at(&self, nonce: &str, now: Instant) -> PingPollStatus {
        let mut inner = self.lock();
        prune_pings(&mut inner, now);
        match inner.entries.get(nonce) {
            Some(entry) if !entry.seen_clients.is_empty() => PingPollStatus {
                matched: true,
                clients: entry.seen_clients.clone(),
                elapsed_ms: entry.first_hit_elapsed_ms,
            },
            _ => PingPollStatus {
                matched: false,
                clients: Vec::new(),
                elapsed_ms: None,
            },
        }
    }
}

fn prune_pings(inner: &mut PendingPingsInner, now: Instant) {
    let expired: Vec<String> = inner
        .entries
        .iter()
        .filter(|(_, entry)| match entry.first_hit_at {
            // Retain hit entries so browser polling observes matched status while verify_ping enforces the 3s grace.
            Some(t) => now.saturating_duration_since(t) >= PING_STATUS_RETENTION,
            None => now.saturating_duration_since(entry.issued_at) >= PING_NONCE_TTL,
        })
        .map(|(k, _)| k.clone())
        .collect();
    if !expired.is_empty() {
        for key in &expired {
            inner.entries.remove(key);
        }
        inner.order.retain(|k| inner.entries.contains_key(k));
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum DeeplinkNotice {
    Pending { summary: DeeplinkSummary },
    Rejected { message: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExternalArgVerdict {
    Ignored,
    Accepted(DeeplinkInput),
    Rejected(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IngestOutcome {
    Ignored,
    Duplicate,
    Queued,
    Emit(DeeplinkNotice),
}

struct StoredDeeplink {
    input: DeeplinkInput,
    created_at: Instant,
}

#[derive(Default)]
struct PendingInner {
    recent: VecDeque<(u128, Instant)>,
    tokens: HashMap<String, StoredDeeplink>,
    token_order: VecDeque<String>,
    pending_notices: VecDeque<DeeplinkNotice>,
    frontend_ready: bool,
}

#[derive(Default)]
pub struct PendingDeeplinks(Mutex<PendingInner>);

impl PendingDeeplinks {
    fn lock(&self) -> MutexGuard<'_, PendingInner> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn ingest(&self, raw: &str, allow_official: bool) -> IngestOutcome {
        self.ingest_at(raw, allow_official, Instant::now())
    }

    pub fn ingest_at(&self, raw: &str, allow_official: bool, now: Instant) -> IngestOutcome {
        if !looks_like_url_arg(raw) {
            return IngestOutcome::Ignored;
        }
        let mut inner = self.lock();
        prune_state(&mut inner, now);

        let fp = fingerprint(&canonical_dedup_key(raw));
        if inner.recent.iter().any(|(seen, _)| *seen == fp) {
            return IngestOutcome::Duplicate;
        }
        inner.recent.push_back((fp, now));

        let notice = match classify_external_arg(raw, allow_official) {
            ExternalArgVerdict::Ignored => return IngestOutcome::Ignored,
            ExternalArgVerdict::Accepted(input) => {
                let token = next_opaque_token();
                let source = tauri::Url::parse(raw).ok().and_then(|url| {
                    (url.scheme().eq_ignore_ascii_case(TOOL_SCHEME)
                        && url
                            .host_str()
                            .is_some_and(|host| host.eq_ignore_ascii_case("handoff")))
                    .then(|| "handoff".to_string())
                });
                let summary = DeeplinkSummary::from_input(token.clone(), &input, source);
                while inner.tokens.len() >= MAX_PENDING_TOKENS {
                    if let Some(oldest) = inner.token_order.pop_front() {
                        inner.tokens.remove(&oldest);
                    } else {
                        break;
                    }
                }
                inner.tokens.insert(
                    token.clone(),
                    StoredDeeplink {
                        input,
                        created_at: now,
                    },
                );
                inner.token_order.push_back(token);
                DeeplinkNotice::Pending { summary }
            }
            ExternalArgVerdict::Rejected(message) => DeeplinkNotice::Rejected { message },
        };

        if inner.frontend_ready {
            IngestOutcome::Emit(notice)
        } else {
            push_capped(&mut inner.pending_notices, notice, MAX_PENDING_NOTICES);
            IngestOutcome::Queued
        }
    }

    pub fn requeue_notice(&self, notice: DeeplinkNotice) {
        let mut inner = self.lock();
        inner.frontend_ready = false;
        push_capped(&mut inner.pending_notices, notice, MAX_PENDING_NOTICES);
    }

    pub fn take_pending_notices(&self) -> Vec<DeeplinkNotice> {
        self.take_pending_notices_at(Instant::now())
    }

    pub fn take_pending_notices_at(&self, now: Instant) -> Vec<DeeplinkNotice> {
        let mut inner = self.lock();
        prune_state(&mut inner, now);
        inner.frontend_ready = true;
        inner.pending_notices.drain(..).collect()
    }

    pub fn take_token(&self, token: &str) -> Option<DeeplinkInput> {
        self.take_token_at(token, Instant::now())
    }

    pub fn take_token_at(&self, token: &str, now: Instant) -> Option<DeeplinkInput> {
        let mut inner = self.lock();
        prune_state(&mut inner, now);
        let stored = inner.tokens.remove(token)?;
        inner.token_order.retain(|t| t != token);
        Some(stored.input)
    }

    pub fn dismiss_token(&self, token: &str) -> bool {
        let mut inner = self.lock();
        let removed = inner.tokens.remove(token).is_some();
        inner.token_order.retain(|t| t != token);
        removed
    }

    pub fn ingest_validated(
        &self,
        link: engine::download_input::ValidatedDeeplink,
        allow_official: bool,
    ) -> IngestOutcome {
        self.ingest(&link.into_raw(), allow_official)
    }
}

fn prune_state(inner: &mut PendingInner, now: Instant) {
    while let Some((_, ts)) = inner.recent.front() {
        if now.saturating_duration_since(*ts) >= DEDUP_WINDOW {
            inner.recent.pop_front();
        } else {
            break;
        }
    }
    let expired: Vec<String> = inner
        .tokens
        .iter()
        .filter(|(_, item)| now.saturating_duration_since(item.created_at) >= TOKEN_TTL)
        .map(|(k, _)| k.clone())
        .collect();
    for key in expired {
        inner.tokens.remove(&key);
        inner.token_order.retain(|t| t != &key);
    }
}

fn push_capped<T>(queue: &mut VecDeque<T>, item: T, cap: usize) {
    while queue.len() >= cap {
        queue.pop_front();
    }
    queue.push_back(item);
}

fn next_opaque_token() -> String {
    let seq = TOKEN_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let mix = fingerprint(&format!("{seq}:{nanos}:{}", std::process::id()));
    format!("dl-{seq}-{mix:016x}")
}

fn canonical_dedup_key(raw: &str) -> String {
    if let Ok(parsed) = tauri::Url::parse(raw) {
        return parsed.into();
    }
    if let Some((scheme, rest)) = raw.split_once(':') {
        return format!("{}:{rest}", scheme.to_ascii_lowercase());
    }
    raw.to_string()
}

fn fingerprint(raw: &str) -> u128 {
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0x84222325cbf29ce4;
    for &b in raw.as_bytes() {
        h1 ^= u64::from(b);
        h1 = h1.wrapping_mul(0x100000001b3);
        h2 ^= u64::from(b.rotate_left(3));
        h2 = h2.wrapping_mul(0x100000001b3);
    }
    ((h1 as u128) << 64) | (h2 as u128)
}

fn is_rfc3986_scheme(s: &str) -> bool {
    let mut bytes = s.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    if !first.is_ascii_alphabetic() {
        return false;
    }
    bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
}

/// 区分普通启动参数与外部 URL/协议输入：单字母盘符（如 `C:\...`）与 `-`/`/` 开关静默忽略。
pub fn looks_like_url_arg(raw: &str) -> bool {
    if raw.is_empty() {
        return false;
    }
    let probe = raw.trim_start_matches(|c: char| c.is_control() || c.is_whitespace());
    if probe.is_empty() || probe.starts_with('-') || probe.starts_with('/') {
        return false;
    }
    if probe.contains("://") {
        return true;
    }
    let Some((scheme, _)) = probe.split_once(':') else {
        return false;
    };
    scheme.len() >= 2 && is_rfc3986_scheme(scheme)
}

fn decode_percent_ascii_once(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            let val = (hi << 4) | lo;
            if val < 0x80 {
                out.push(val as char);
                i += 3;
                continue;
            }
        }
        let ch = raw[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn contains_encoded_control_or_traversal(raw: &str) -> bool {
    let mut cur = raw.to_string();
    for pass in 0..=2 {
        if cur.contains("..")
            || cur.chars().any(|c| {
                c == '\0'
                    || c == '\r'
                    || c == '\n'
                    || (pass == 0 && c.is_whitespace())
                    || c.is_control()
            })
        {
            return true;
        }
        if pass < 2 {
            let next = decode_percent_ascii_once(&cur);
            if next == cur {
                break;
            }
            cur = next;
        }
    }
    false
}

/// 壳层外部 URL 校验入口：普通 argv 放行忽略，URL 严格委托 `engine::deeplink` 校验。
pub fn classify_external_arg(raw: &str, allow_official: bool) -> ExternalArgVerdict {
    if !looks_like_url_arg(raw) {
        return ExternalArgVerdict::Ignored;
    }
    if raw
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == '\0')
        || contains_encoded_control_or_traversal(raw)
    {
        return ExternalArgVerdict::Rejected(
            engine::i18n::pick(
                "已拒绝外部链接：包含非法控制字符、空白或路径穿越片段",
                "外部リンクを拒否しました：不正な制御文字、空白、またはパストラバーサルが含まれています",
                "External link rejected: contains invalid control characters, whitespace, or path traversal",
            )
            .to_string(),
        );
    }
    let Some((scheme, _)) = raw.split_once(':') else {
        return ExternalArgVerdict::Rejected(
            engine::i18n::pick(
                "已拒绝格式无效的外部协议链接",
                "形式が無効な外部プロトコルリンクを拒否しました",
                "Rejected malformed external protocol URL",
            )
            .to_string(),
        );
    };
    if scheme.eq_ignore_ascii_case(TOOL_SCHEME) {
        return match parse_tool_scheme(raw) {
            Ok(input) => ExternalArgVerdict::Accepted(input),
            Err(err) => ExternalArgVerdict::Rejected(err.user_message()),
        };
    }
    if scheme.eq_ignore_ascii_case(OFFICIAL_HANDOFF_SCHEME) {
        if !allow_official {
            return ExternalArgVerdict::Rejected(
                engine::i18n::pick(
                    "已拒绝 booth-library-manager:// 链接：默认未开启官方协议接管，如需使用请先在「设置 → 协议关联」中主动启用",
                    "booth-library-manager:// リンクを拒否しました：公式プロトコル連携は既定でオフです。「設定 → プロトコル関連付け」で有効にしてください",
                    "Rejected booth-library-manager:// link: official protocol takeover is disabled by default. Enable it in Settings → Protocol Associations.",
                )
                .to_string(),
            );
        }
        return match parse_official_handoff(raw) {
            Ok(payload) => ExternalArgVerdict::Accepted(DeeplinkInput::from_handoff(payload)),
            Err(err) => ExternalArgVerdict::Rejected(err.user_message()),
        };
    }
    ExternalArgVerdict::Rejected(
        engine::i18n::pick(
            "已拒绝不支持的外部协议链接：仅允许 booth-vault-toolhub://（开启官方接管后允许 booth-library-manager://）",
            "未対応の外部プロトコルリンクを拒否しました：booth-vault-toolhub:// のみ許可されます（公式連携有効時は booth-library-manager:// も許可）",
            "Rejected unsupported external protocol URL: only booth-vault-toolhub:// is allowed (and booth-library-manager:// when official takeover is enabled)",
        )
        .to_string(),
    )
}

pub fn focus_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn handle_incoming_urls<R: Runtime, S: AsRef<str>, I: IntoIterator<Item = S>>(
    app: &AppHandle<R>,
    urls: I,
) {
    let allow_official = allow_official_protocol_takeover(&load_config());
    let pending = app.state::<PendingDeeplinks>();
    let pending_pings = app.state::<PendingPings>();
    let mut should_focus = false;
    for raw in urls {
        let raw_str = raw.as_ref();
        if is_tool_ping_url(raw_str) {
            if let Ok(payload) = parse_tool_ping(raw_str)
                && let Some(result) = pending_pings.verify_ping(payload)
            {
                should_focus = true;
                let _ = app.emit(EXTENSION_PING_EVENT, &result);
            }
            continue;
        }
        match pending.ingest(raw_str, allow_official) {
            IngestOutcome::Ignored | IngestOutcome::Duplicate => {}
            IngestOutcome::Queued => {
                should_focus = true;
            }
            IngestOutcome::Emit(notice) => {
                should_focus = true;
                if app.emit(DEEPLINK_NOTICE_EVENT, &notice).is_err() {
                    pending.requeue_notice(notice);
                }
            }
        }
    }
    if should_focus {
        focus_main_window(app);
    }
}

pub fn handle_incoming_argv<R: Runtime, S: AsRef<str>, I: IntoIterator<Item = S>>(
    app: &AppHandle<R>,
    args: I,
) {
    handle_incoming_urls(app, args);
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID_TOOL_URL: &str = "booth-vault-toolhub://deeplink?url=https%3A%2F%2Fbooth.pm%2Fdownloadables%2F12345678%2Fdeeplink%3Fclient%3Dbooth-library-manager%26variation_id%3D9988";
    const VALID_HANDOFF_URL: &str = "booth-library-manager://item-import?dlurl=https%3A%2F%2Fs6.booth.pm%2Fdownloadables%2F12345678%2Ffile.zip%3FX-Amz-Signature%3DSENSITIVE_SIG_VALUE%26X-Amz-Expires%3D180&downloadable_filename=avatar_v1.zip&item_id=7437723&order_id=&variation_id=9988";

    #[test]
    fn normal_non_url_argv_are_silently_ignored() {
        for arg in [
            "",
            "--minimized",
            "-v",
            "/autorun",
            r"C:\Users\demo\avatar.zip",
            "D:/BOOTH/item.unitypackage",
            "plain_file.zip",
            "1234567",
        ] {
            assert_eq!(
                classify_external_arg(arg, false),
                ExternalArgVerdict::Ignored,
                "arg should be ignored: {arg}"
            );
        }
    }

    #[test]
    fn tool_scheme_accepts_valid_and_mixed_case_scheme() {
        let verdict = classify_external_arg(VALID_TOOL_URL, false);
        assert!(matches!(verdict, ExternalArgVerdict::Accepted(_)));

        let upper = VALID_TOOL_URL.replacen("booth-vault-toolhub://", "BOOTH-VAULT-TOOLHUB://", 1);
        assert!(matches!(
            classify_external_arg(&upper, false),
            ExternalArgVerdict::Accepted(_)
        ));
    }

    #[test]
    fn official_scheme_gated_by_opt_in_and_redacted_on_reject() {
        let rejected = classify_external_arg(VALID_HANDOFF_URL, false);
        let ExternalArgVerdict::Rejected(msg) = rejected else {
            panic!("expected rejection when opt-in is off");
        };
        assert!(msg.contains("booth-library-manager://"));
        assert!(!msg.contains("SENSITIVE_SIG_VALUE"));
        assert!(!msg.contains("s6.booth.pm"));
        assert!(!msg.contains("dlurl"));

        let accepted = classify_external_arg(VALID_HANDOFF_URL, true);
        assert!(matches!(accepted, ExternalArgVerdict::Accepted(_)));
    }

    #[test]
    fn disallowed_schemes_are_rejected_without_echoing_payload() {
        for bad in [
            "http://booth.pm/downloadables/12345/deeplink?client=booth-library-manager&secret=TOPSECRET",
            "https://booth.pm/downloadables/12345/deeplink?client=booth-library-manager&secret=TOPSECRET",
            "file:///C:/Windows/System32/calc.exe?secret=TOPSECRET",
            "javascript:alert('TOPSECRET')",
            "data:text/html,TOPSECRET",
            "ftp://s6.booth.pm/TOPSECRET",
            "evil-scheme://deeplink?url=TOPSECRET",
        ] {
            let ExternalArgVerdict::Rejected(msg) = classify_external_arg(bad, true) else {
                panic!("expected rejection for {bad}");
            };
            assert!(!msg.contains("TOPSECRET"), "leaked secret for {bad}: {msg}");
        }
    }

    #[test]
    fn malicious_inputs_rejected_across_matrix() {
        let oversized = format!("{VALID_TOOL_URL}&pad={}", "a".repeat(2100));
        let cases = [
            // control chars / CR / LF / NUL
            format!("{VALID_TOOL_URL}\r\n"),
            format!("{VALID_TOOL_URL}\n"),
            format!("{VALID_TOOL_URL}\0"),
            format!(" {VALID_TOOL_URL}"),
            // encoded NUL / CR / LF bypass attempts
            format!("{VALID_TOOL_URL}%00"),
            format!("{VALID_TOOL_URL}%0d%0a"),
            format!("{VALID_TOOL_URL}%0A"),
            // oversized
            oversized,
            // private networks / localhost / IPv6 inside tool scheme
            "booth-vault-toolhub://deeplink?url=https%3A%2F%2F127.0.0.1%2Fdownloadables%2F1%2Fdeeplink%3Fclient%3Dbooth-library-manager".to_string(),
            "booth-vault-toolhub://deeplink?url=https%3A%2F%2Flocalhost%2Fdownloadables%2F1%2Fdeeplink%3Fclient%3Dbooth-library-manager".to_string(),
            "booth-vault-toolhub://deeplink?url=https%3A%2F%2F192.168.1.1%2Fdownloadables%2F1%2Fdeeplink%3Fclient%3Dbooth-library-manager".to_string(),
            "booth-vault-toolhub://deeplink?url=https%3A%2F%2F10.0.0.1%2Fdownloadables%2F1%2Fdeeplink%3Fclient%3Dbooth-library-manager".to_string(),
            "booth-vault-toolhub://deeplink?url=https%3A%2F%2F%5B%3A%3A1%5D%2Fdownloadables%2F1%2Fdeeplink%3Fclient%3Dbooth-library-manager".to_string(),
            // path traversal in tool scheme path or embedded url
            "booth-vault-toolhub://deeplink/../evil?url=https%3A%2F%2Fbooth.pm%2Fdownloadables%2F1%2Fdeeplink%3Fclient%3Dbooth-library-manager".to_string(),
            "booth-vault-toolhub://deeplink?url=https%3A%2F%2Fbooth.pm%2Ffoo%2F..%2Fdownloadables%2F1%2Fdeeplink%3Fclient%3Dbooth-library-manager".to_string(),
            "booth-vault-toolhub://deeplink?url=https%3A%2F%2Fbooth.pm%2Ffoo%2F%252e%252e%2Fdownloadables%2F1%2Fdeeplink%3Fclient%3Dbooth-library-manager".to_string(),
            // path traversal in handoff filename
            "booth-library-manager://item-import?dlurl=https%3A%2F%2Fs6.booth.pm%2F1.zip&downloadable_filename=..%2F..%2Fevil.zip&item_id=7437723".to_string(),
            "booth-library-manager://item-import?dlurl=https%3A%2F%2Fs6.booth.pm%2F1.zip&downloadable_filename=%2e%2e%2fevil.zip&item_id=7437723".to_string(),
            // paid order_id non-empty
            "booth-library-manager://item-import?dlurl=https%3A%2F%2Fs6.booth.pm%2F1.zip&item_id=7437723&order_id=999999".to_string(),
            // nested tool scheme
            "booth-vault-toolhub://deeplink?url=booth-vault-toolhub%3A%2F%2Fdeeplink%3Furl%3Dhttps%253A%252F%252Fbooth.pm%252Fdownloadables%252F1%252Fdeeplink%253Fclient%253Dx".to_string(),
            // non-booth host in handoff dlurl
            "booth-library-manager://item-import?dlurl=https%3A%2F%2Fevil.example%2F1.zip&item_id=7437723".to_string(),
        ];

        for bad in &cases {
            let verdict = classify_external_arg(bad, true);
            assert!(
                matches!(verdict, ExternalArgVerdict::Rejected(_)),
                "expected rejection for malicious input: {bad}, got {verdict:?}"
            );
        }
    }

    #[test]
    fn short_window_dedup_drops_duplicate_and_allows_after_window() {
        let store = PendingDeeplinks::default();
        let t0 = Instant::now();
        assert_eq!(store.take_pending_notices_at(t0), Vec::new());

        let first = store.ingest_at(VALID_TOOL_URL, false, t0);
        assert!(matches!(
            first,
            IngestOutcome::Emit(DeeplinkNotice::Pending { .. })
        ));

        let dup = store.ingest_at(VALID_TOOL_URL, false, t0 + Duration::from_secs(1));
        assert_eq!(dup, IngestOutcome::Duplicate);

        let after = store.ingest_at(
            VALID_TOOL_URL,
            false,
            t0 + DEDUP_WINDOW + Duration::from_millis(1),
        );
        assert!(matches!(
            after,
            IngestOutcome::Emit(DeeplinkNotice::Pending { .. })
        ));
    }

    #[test]
    fn dedup_treats_uppercase_scheme_and_url_normalized_form_as_duplicate() {
        let store = PendingDeeplinks::default();
        let t0 = Instant::now();
        let _ = store.take_pending_notices_at(t0);

        let upper = VALID_TOOL_URL.replacen(
            "booth-vault-toolhub://deeplink",
            "BOOTH-VAULT-TOOLHUB://DEEPLINK",
            1,
        );
        let normalized: String = tauri::Url::parse(&upper).unwrap().into();
        assert_ne!(upper, normalized);

        let first = store.ingest_at(&normalized, false, t0);
        assert!(matches!(
            first,
            IngestOutcome::Emit(DeeplinkNotice::Pending { .. })
        ));
        let second = store.ingest_at(&upper, false, t0 + Duration::from_millis(200));
        assert_eq!(second, IngestOutcome::Duplicate);
    }

    #[test]
    fn requeue_notice_resets_frontend_ready_for_redelivery() {
        let store = PendingDeeplinks::default();
        let t0 = Instant::now();
        let _ = store.take_pending_notices_at(t0);

        let IngestOutcome::Emit(notice) = store.ingest_at(VALID_TOOL_URL, false, t0) else {
            panic!("expected emit");
        };
        store.requeue_notice(notice.clone());

        assert_eq!(
            store.ingest_at(VALID_HANDOFF_URL, true, t0 + Duration::from_millis(10)),
            IngestOutcome::Queued
        );
        let drained = store.take_pending_notices_at(t0 + Duration::from_millis(20));
        assert_eq!(drained.len(), 2);
        assert_eq!(drained[0], notice);
    }

    #[test]
    fn opaque_token_hides_secrets_in_ipc_payload_and_consumes_once() {
        let store = PendingDeeplinks::default();
        let t0 = Instant::now();

        // Cold start before frontend ready -> queued
        assert_eq!(
            store.ingest_at(VALID_HANDOFF_URL, true, t0),
            IngestOutcome::Queued
        );
        let notices = store.take_pending_notices_at(t0);
        assert_eq!(notices.len(), 1);
        let json = serde_json::to_string(&notices[0]).unwrap();
        assert!(!json.contains("SENSITIVE_SIG_VALUE"));
        assert!(!json.contains("X-Amz-Signature"));
        assert!(!json.contains("s6.booth.pm"));
        assert!(!json.contains("dlurl"));

        let DeeplinkNotice::Pending { summary } = &notices[0] else {
            panic!("expected pending notice");
        };
        assert_eq!(summary.item_id.as_deref(), Some("7437723"));
        assert_eq!(summary.downloadable_id.as_deref(), Some("12345678"));
        assert_eq!(summary.variation_id.as_deref(), Some("9988"));
        assert_eq!(summary.filename.as_deref(), Some("avatar_v1.zip"));
        assert!(!summary.requires_cookie);

        // Single-use consume
        let first_take = store.take_token_at(&summary.token, t0 + Duration::from_secs(1));
        assert!(first_take.is_some());
        let second_take = store.take_token_at(&summary.token, t0 + Duration::from_secs(2));
        assert!(second_take.is_none());
    }

    #[test]
    fn token_expires_after_ttl_and_dismiss_drops_immediately() {
        let store = PendingDeeplinks::default();
        let t0 = Instant::now();
        let _ = store.take_pending_notices_at(t0);

        let IngestOutcome::Emit(DeeplinkNotice::Pending { summary: s1 }) =
            store.ingest_at(VALID_TOOL_URL, false, t0)
        else {
            panic!("expected pending");
        };
        assert!(store.dismiss_token(&s1.token));
        assert!(!store.dismiss_token(&s1.token));
        assert!(store.take_token_at(&s1.token, t0).is_none());

        let IngestOutcome::Emit(DeeplinkNotice::Pending { summary: s2 }) =
            store.ingest_at(VALID_HANDOFF_URL, true, t0)
        else {
            panic!("expected pending");
        };
        assert!(
            store
                .take_token_at(&s2.token, t0 + TOKEN_TTL + Duration::from_secs(1))
                .is_none()
        );
    }

    #[test]
    fn tool_scheme_ipc_summary_omits_raw_query_and_client_param() {
        let store = PendingDeeplinks::default();
        let t0 = Instant::now();
        let _ = store.take_pending_notices_at(t0);

        let IngestOutcome::Emit(notice) = store.ingest_at(VALID_TOOL_URL, false, t0) else {
            panic!("expected emit");
        };
        let json = serde_json::to_string(&notice).unwrap();
        assert!(!json.contains("client="));
        assert!(!json.contains("booth-vault-toolhub://"));
        assert!(!json.contains('?'));
        assert!(json.contains("12345678"));
        assert!(json.contains("9988"));
    }

    #[test]
    fn tool_scheme_handoff_accepted_without_official_opt_in_and_redacts_secrets() {
        let dl = "https%3A%2F%2Fs6.booth.pm%2Fdownloadables%2F12345678%2Favatar_v1.zip%3FX-Amz-Date%3D20261225T120000Z%26X-Amz-Expires%3D180%26X-Amz-Signature%3DSENSITIVE_SIG_VALUE";
        let raw = format!(
            "booth-vault-toolhub://handoff?dlurl={dl}&downloadable_filename=avatar_v1.zip&item_id=7437723&variation_id=9988&order_id="
        );
        let verdict = classify_external_arg(&raw, false);
        assert!(matches!(verdict, ExternalArgVerdict::Accepted(_)));

        let store = PendingDeeplinks::default();
        let t0 = Instant::now();
        let _ = store.take_pending_notices_at(t0);

        let IngestOutcome::Emit(notice) = store.ingest_at(&raw, false, t0) else {
            panic!("expected emit");
        };
        let json = serde_json::to_string(&notice).unwrap();
        assert!(!json.contains("SENSITIVE_SIG_VALUE"));
        assert!(!json.contains("X-Amz-Signature"));
        assert!(!json.contains("s6.booth.pm"));
        assert!(!json.contains("dlurl"));

        let DeeplinkNotice::Pending { summary } = notice else {
            panic!("expected pending");
        };
        assert!(!summary.requires_cookie);
        assert_eq!(summary.item_id.as_deref(), Some("7437723"));
        assert_eq!(summary.downloadable_id.as_deref(), Some("12345678"));
        assert_eq!(summary.variation_id.as_deref(), Some("9988"));
        assert_eq!(summary.filename.as_deref(), Some("avatar_v1.zip"));
    }

    #[test]
    fn pending_pings_round_trip_grace_window_dedup_and_expiry() {
        let pings = PendingPings::default();
        let t0 = Instant::now();
        let nonce = pings.issue_nonce_at(t0);

        let chromium = ExtensionClientInfo {
            kind: engine::deeplink::ExtensionClientKind::Chromium,
            version: Some("0.1.0".to_string()),
            handler: Some("Edge".to_string()),
        };
        let userscript = ExtensionClientInfo {
            kind: engine::deeplink::ExtensionClientKind::Userscript,
            version: Some("1.5.0".to_string()),
            handler: Some("Tampermonkey".to_string()),
        };

        let first = pings
            .verify_ping_at(
                PingPayload {
                    nonce: nonce.clone(),
                    client: chromium.clone(),
                },
                t0 + Duration::from_millis(250),
            )
            .expect("first valid ping should succeed");
        assert_eq!(first.nonce, nonce);
        assert_eq!(first.client, chromium);
        assert_eq!(first.elapsed_ms, 250);

        assert!(
            pings
                .verify_ping_at(
                    PingPayload {
                        nonce: nonce.clone(),
                        client: chromium.clone(),
                    },
                    t0 + Duration::from_millis(500),
                )
                .is_none(),
            "duplicate client for same nonce must be ignored"
        );

        let second = pings
            .verify_ping_at(
                PingPayload {
                    nonce: nonce.clone(),
                    client: userscript.clone(),
                },
                t0 + Duration::from_millis(800),
            )
            .expect("second distinct client within grace window should succeed");
        assert_eq!(second.client, userscript);
        assert_eq!(second.elapsed_ms, 800);

        let firefox = ExtensionClientInfo {
            kind: engine::deeplink::ExtensionClientKind::Firefox,
            version: Some("0.1.0".to_string()),
            handler: Some("Firefox".to_string()),
        };
        assert!(
            pings
                .verify_ping_at(
                    PingPayload {
                        nonce: nonce.clone(),
                        client: firefox,
                    },
                    t0 + Duration::from_millis(250) + PING_POST_HIT_GRACE,
                )
                .is_none(),
            "client after grace window must be rejected"
        );

        let expired_nonce = pings.issue_nonce_at(t0);
        assert!(
            pings
                .verify_ping_at(
                    PingPayload {
                        nonce: expired_nonce,
                        client: chromium.clone(),
                    },
                    t0 + PING_NONCE_TTL,
                )
                .is_none()
        );
        assert!(
            pings
                .verify_ping_at(
                    PingPayload {
                        nonce: "deadbeefdeadbeefdeadbeefdeadbeef".to_string(),
                        client: chromium,
                    },
                    t0,
                )
                .is_none()
        );
    }

    #[test]
    fn deeplink_summary_preserves_client_identity_for_handoff() {
        let dl = "https%3A%2F%2Fs6.booth.pm%2Fdownloadables%2F12345678%2Favatar_v1.zip%3FX-Amz-Date%3D20261225T120000Z%26X-Amz-Expires%3D180%26X-Amz-Signature%3DSENSITIVE_SIG_VALUE";
        let raw = format!(
            "booth-vault-toolhub://handoff?dlurl={dl}&item_id=7437723&bvt_client=chromium&bvt_ver=0.1.0&bvt_handler=Edge"
        );
        let store = PendingDeeplinks::default();
        let t0 = Instant::now();
        let _ = store.take_pending_notices_at(t0);

        let IngestOutcome::Emit(DeeplinkNotice::Pending { summary }) =
            store.ingest_at(&raw, false, t0)
        else {
            panic!("expected pending notice");
        };
        assert_eq!(
            summary.client.as_deref(),
            Some(&ExtensionClientInfo {
                kind: engine::deeplink::ExtensionClientKind::Chromium,
                version: Some("0.1.0".to_string()),
                handler: Some("Edge".to_string()),
            })
        );
    }

    #[test]
    fn poll_status_retains_matched_for_120s_while_verify_rejects_after_grace() {
        let pings = PendingPings::default();
        let t0 = Instant::now();
        let nonce = pings.issue_nonce_at(t0);

        let initial = pings.poll_status_at(&nonce, t0);
        assert!(!initial.matched);
        assert!(initial.clients.is_empty());
        assert_eq!(initial.elapsed_ms, None);

        let chromium = ExtensionClientInfo {
            kind: engine::deeplink::ExtensionClientKind::Chromium,
            version: Some("0.2.0".to_string()),
            handler: Some("Edge".to_string()),
        };
        let hit_at = t0 + Duration::from_millis(420);
        assert!(
            pings
                .verify_ping_at(
                    PingPayload {
                        nonce: nonce.clone(),
                        client: chromium.clone(),
                    },
                    hit_at,
                )
                .is_some()
        );

        let status_mid = pings.poll_status_at(&nonce, hit_at + Duration::from_secs(60));
        assert!(status_mid.matched);
        assert_eq!(status_mid.clients, vec![chromium]);
        assert_eq!(status_mid.elapsed_ms, Some(420));

        let firefox = ExtensionClientInfo {
            kind: engine::deeplink::ExtensionClientKind::Firefox,
            version: Some("0.2.0".to_string()),
            handler: Some("Firefox".to_string()),
        };
        assert!(
            pings
                .verify_ping_at(
                    PingPayload {
                        nonce: nonce.clone(),
                        client: firefox,
                    },
                    hit_at + PING_POST_HIT_GRACE,
                )
                .is_none()
        );

        let status_late = pings.poll_status_at(&nonce, hit_at + Duration::from_secs(119));
        assert!(status_late.matched);

        let status_expired = pings.poll_status_at(&nonce, hit_at + PING_STATUS_RETENTION);
        assert!(!status_expired.matched);
        assert!(status_expired.clients.is_empty());
        assert_eq!(status_expired.elapsed_ms, None);
    }
}
