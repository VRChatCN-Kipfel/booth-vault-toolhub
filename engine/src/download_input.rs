//! 下载输入解析：从聊天/散链文本中拆出商品 ID 与脱敏错误，CLI / MCP / GUI 共用这一份实现。
//!
//! 规则：URL 只按 BOOTH path 解析；URL span 内绝不回退到裸数字；deeplink / handoff 走 fail-closed。

use std::sync::OnceLock;

use fancy_regex::Regex;
use reqwest::Url;
use serde::Serialize;

use crate::id::shop_subdomain;

#[derive(Copy, Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InputErrorKind {
    DeeplinkUnsupported,
    HandoffUnsupported,
    InvalidItemUrl,
    UnsupportedUrl,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InputError {
    pub token: String,
    pub kind: InputErrorKind,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadInput {
    pub targets: Vec<String>,
    pub errors: Vec<InputError>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadRequest {
    pub item_ids: Vec<String>,
    pub shop: Option<String>,
    pub errors: Vec<InputError>,
}

pub const EMPTY_TARGET_MESSAGE: &str = "提供店铺 URL/子域名，或用 items 提供商品链接/ID";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolveError {
    Invalid(Vec<InputError>),
    EmptyTarget,
}

const SCHEME_URL_RE: &str = r"[A-Za-z][A-Za-z0-9+.\-]*://[A-Za-z0-9\-._~:/?#\[\]@!$&()*+;=%]+";
const OPAQUE_URL_RE: &str = r"(?i)(?<![A-Za-z0-9+.\-])(?:booth-library-manager|javascript|file|data|vbscript|blob|mailto|tel|magnet|about|ftp|ws|wss|urn|view-source|ms-settings|ms-msdt|smb|news|irc|sip|skype|steam|chrome|edge|vscode|obsidian|discord|vrchat):[A-Za-z0-9\-._~:/?#\[\]@!$&()*+;=%]+";
const HOST_URL_RE: &str = r"(?<![A-Za-z0-9_@.\-])(?:[A-Za-z0-9\-._~%!$&()*+;=:]+@)?(?:[A-Za-z][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}(?::[0-9]+)?(?:[/?#][A-Za-z0-9\-._~:/?#\[\]@!$&()*+;=%]*)?";
const BOOTH_HOST_URL_RE: &str = r"(?i)(?<![A-Za-z0-9_@.\-])(?:[A-Za-z0-9_][A-Za-z0-9_\-]*\.)+booth\.pm(?::[0-9]+)?(?:[/?#][A-Za-z0-9\-._~:/?#\[\]@!$&()*+;=%]*)?";
const RELATIVE_URL_RE: &str = r"(?i)(?<![A-Za-z0-9_@.\-])/(?:items|downloadables)(?![A-Za-z0-9\-_])[A-Za-z0-9\-._~:/?#\[\]@!$&()*+;=%]*";

struct Patterns {
    scheme: Regex,
    opaque: Regex,
    host: Regex,
    booth_host: Regex,
    relative: Regex,
}

fn patterns() -> &'static Patterns {
    static PATTERNS: OnceLock<Patterns> = OnceLock::new();
    PATTERNS.get_or_init(|| Patterns {
        scheme: Regex::new(SCHEME_URL_RE).expect("valid regex"),
        opaque: Regex::new(OPAQUE_URL_RE).expect("valid regex"),
        host: Regex::new(HOST_URL_RE).expect("valid regex"),
        booth_host: Regex::new(BOOTH_HOST_URL_RE).expect("valid regex"),
        relative: Regex::new(RELATIVE_URL_RE).expect("valid regex"),
    })
}

enum Outcome {
    Ignore,
    Target(String),
    Error(InputErrorKind),
}

pub fn parse_download_input(text: &str) -> DownloadInput {
    let spans = url_spans(text);
    let mut targets = Vec::new();
    let mut errors = Vec::new();
    for &(start, end) in &spans {
        let raw = &text[start..end];
        match classify_span(raw) {
            Outcome::Ignore => {}
            Outcome::Target(id) => push_unique(&mut targets, id),
            Outcome::Error(kind) => push_unique_error(&mut errors, error_for(kind, raw)),
        }
    }
    for id in bare_ids(text, &spans) {
        push_unique(&mut targets, id);
    }
    DownloadInput { targets, errors }
}

pub fn resolve_download_request(items: &[String], shop: Option<&str>) -> DownloadRequest {
    let mut item_ids = Vec::new();
    let mut errors = Vec::new();
    for item in items {
        let parsed = parse_download_input(item);
        for id in parsed.targets {
            push_unique(&mut item_ids, id);
        }
        for error in parsed.errors {
            push_unique_error(&mut errors, error);
        }
    }
    let mut shop_out = None;
    if let Some(raw) = shop.map(str::trim).filter(|value| !value.is_empty()) {
        let parsed = parse_download_input(raw);
        let has_targets = !parsed.targets.is_empty();
        let has_errors = !parsed.errors.is_empty();
        for id in parsed.targets {
            push_unique(&mut item_ids, id);
        }
        for error in parsed.errors {
            push_unique_error(&mut errors, error);
        }
        if !has_targets && !has_errors {
            shop_out = shop_fallback(raw);
        }
    }
    DownloadRequest {
        item_ids,
        shop: shop_out,
        errors,
    }
}

pub fn format_input_errors(errors: &[InputError]) -> String {
    errors
        .iter()
        .map(|error| error.message.as_str())
        .collect::<Vec<_>>()
        .join("；")
}

pub fn resolve_non_empty(
    items: &[String],
    shop: Option<&str>,
) -> Result<DownloadRequest, ResolveError> {
    let request = resolve_download_request(items, shop);
    if !request.errors.is_empty() {
        return Err(ResolveError::Invalid(request.errors));
    }
    if request.item_ids.is_empty() && request.shop.is_none() {
        return Err(ResolveError::EmptyTarget);
    }
    Ok(request)
}

pub fn resolve_or_message(items: &[String], shop: Option<&str>) -> Result<DownloadRequest, String> {
    resolve_non_empty(items, shop).map_err(|error| match error {
        ResolveError::Invalid(errors) => format_input_errors(&errors),
        ResolveError::EmptyTarget => EMPTY_TARGET_MESSAGE.to_string(),
    })
}

fn push_unique(list: &mut Vec<String>, value: String) {
    if !list.contains(&value) {
        list.push(value);
    }
}

fn push_unique_error(errors: &mut Vec<InputError>, error: InputError) {
    if !errors.contains(&error) {
        errors.push(error);
    }
}

fn url_spans(text: &str) -> Vec<(usize, usize)> {
    let patterns = patterns();
    let mut raw = Vec::new();
    for regex in [
        &patterns.scheme,
        &patterns.opaque,
        &patterns.host,
        &patterns.booth_host,
        &patterns.relative,
    ] {
        for matched in regex.find_iter(text).filter_map(|item| item.ok()) {
            raw.push((matched.start(), matched.end()));
        }
    }
    raw.sort_unstable();
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for (start, end) in raw {
        if let Some(last) = merged.last_mut()
            && start <= last.1
        {
            last.1 = last.1.max(end);
        } else {
            merged.push((start, end));
        }
    }
    merged
        .into_iter()
        .filter_map(|(start, end)| {
            let trimmed = trim_url_end(&text[start..end]);
            (!trimmed.is_empty()).then(|| (start, start + trimmed.len()))
        })
        .collect()
}

fn trim_url_end(mut span: &str) -> &str {
    loop {
        let next = span.trim_end_matches(|ch: char| {
            matches!(
                ch,
                ',' | ';' | ':' | '!' | '?' | ')' | ']' | '}' | '\'' | '"' | '*' | '_' | '~'
            )
        });
        if next.len() != span.len() {
            span = next;
            continue;
        }
        let without_dots = span.trim_end_matches('.');
        let dot_count = span.len() - without_dots.len();
        if dot_count == 0 || (dot_count == 2 && without_dots.ends_with('/')) {
            return span;
        }
        span = without_dots;
    }
}

fn classify_span(raw: &str) -> Outcome {
    if let Some((scheme, has_slashes)) = leading_scheme(raw) {
        let lower = scheme.to_ascii_lowercase();
        if lower == "booth-library-manager" {
            return Outcome::Error(InputErrorKind::HandoffUnsupported);
        }
        if !matches!(lower.as_str(), "http" | "https") || !has_slashes {
            return Outcome::Ignore;
        }
        return match Url::parse(raw) {
            Ok(url) => analyze_booth_url(&url),
            Err(_) => {
                fallback_authority_outcome(raw.split_once("://").map_or(raw, |(_, rest)| rest))
            }
        };
    }
    if raw.starts_with('/') {
        return match Url::parse(&format!("https://booth.pm{raw}")) {
            Ok(url) => analyze_path(url.path()),
            Err(_) => analyze_path(raw.split(['?', '#']).next().unwrap_or(raw)),
        };
    }
    match Url::parse(&format!("https://{raw}")) {
        Ok(url) => analyze_booth_url(&url),
        Err(_) => fallback_authority_outcome(raw),
    }
}

fn analyze_booth_url(url: &Url) -> Outcome {
    let Some(host) = url.host_str() else {
        return Outcome::Ignore;
    };
    if !is_booth_host(host) {
        return Outcome::Ignore;
    }
    analyze_path(url.path())
}

fn fallback_authority_outcome(rest: &str) -> Outcome {
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, ""),
    };
    let Some(host) = fallback_host(authority) else {
        return Outcome::Ignore;
    };
    if !is_booth_host(&host) {
        return Outcome::Ignore;
    }
    analyze_path(path.split(['?', '#']).next().unwrap_or(path))
}

fn fallback_host(rest: &str) -> Option<String> {
    let authority = rest.split('/').next().unwrap_or(rest);
    let host_port = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    let host = host_port
        .split_once(':')
        .map_or(host_port, |(host, _)| host);
    if host.is_empty() {
        None
    } else {
        Some(host.to_string())
    }
}

fn analyze_path(path: &str) -> Outcome {
    let segments: Vec<&str> = path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    if let Some(index) = segments
        .iter()
        .position(|segment| segment.eq_ignore_ascii_case("items"))
    {
        return match segments.get(index + 1) {
            None => Outcome::Ignore,
            Some(next) if is_ascii_digits(next) => Outcome::Target((*next).to_string()),
            Some(_) => Outcome::Error(InputErrorKind::InvalidItemUrl),
        };
    }
    if let Some(index) = segments
        .iter()
        .position(|segment| segment.eq_ignore_ascii_case("downloadables"))
    {
        let has_id = segments
            .get(index + 1)
            .is_some_and(|segment| !segment.is_empty());
        let is_deeplink = segments
            .get(index + 2)
            .is_some_and(|segment| segment.eq_ignore_ascii_case("deeplink"));
        return Outcome::Error(if has_id && is_deeplink {
            InputErrorKind::DeeplinkUnsupported
        } else {
            InputErrorKind::UnsupportedUrl
        });
    }
    Outcome::Ignore
}

fn is_ascii_digits(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn is_booth_host(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    host == "booth.pm" || host.ends_with(".booth.pm")
}

fn leading_scheme(raw: &str) -> Option<(&str, bool)> {
    let bytes = raw.as_bytes();
    let first = bytes.first()?;
    if !first.is_ascii_alphabetic() {
        return None;
    }
    let mut end = 1;
    while end < bytes.len()
        && (bytes[end].is_ascii_alphanumeric() || matches!(bytes[end], b'+' | b'-' | b'.'))
    {
        end += 1;
    }
    if bytes.get(end).copied() != Some(b':') {
        return None;
    }
    let scheme = &raw[..end];
    let has_slashes = raw[end + 1..].starts_with("//");
    if !has_slashes && scheme.contains('.') {
        return None;
    }
    Some((scheme, has_slashes))
}

fn bare_ids(text: &str, spans: &[(usize, usize)]) -> Vec<String> {
    let mut ids = Vec::new();
    let mut cursor = 0usize;
    for &(start, end) in spans {
        if cursor < start {
            scan_bare_segment(&text[cursor..start], &mut ids);
        }
        cursor = end;
    }
    if cursor < text.len() {
        scan_bare_segment(&text[cursor..], &mut ids);
    }
    ids
}

fn scan_bare_segment(segment: &str, ids: &mut Vec<String>) {
    let mut run_start = None;
    let mut run_end = 0usize;
    for (index, ch) in segment.char_indices() {
        if ch.is_numeric() {
            if run_start.is_none() {
                run_start = Some(index);
            }
            run_end = index + ch.len_utf8();
        } else if let Some(start) = run_start.take() {
            push_bare_run(&segment[start..run_end], ids);
        }
    }
    if let Some(start) = run_start {
        push_bare_run(&segment[start..run_end], ids);
    }
}

fn push_bare_run(run: &str, ids: &mut Vec<String>) {
    if run.len() >= 5 && run.bytes().all(|byte| byte.is_ascii_digit()) {
        push_unique(ids, run.to_string());
    }
}

fn error_for(kind: InputErrorKind, raw: &str) -> InputError {
    let token = sanitize_token(raw);
    let message = match kind {
        InputErrorKind::DeeplinkUnsupported => {
            format!("暂不支持 BOOTH deeplink 下载链接，请改用商品页链接或裸 ID：{token}")
        }
        InputErrorKind::HandoffUnsupported => {
            format!("暂不支持 BOOTH Library Manager 协议链接，请改用商品页链接或裸 ID：{token}")
        }
        InputErrorKind::InvalidItemUrl => {
            format!("BOOTH 商品链接缺少有效商品 ID，请使用 /items/<id> 形式：{token}")
        }
        InputErrorKind::UnsupportedUrl => {
            format!("暂不支持该 BOOTH 下载链接，请改用商品页链接或裸 ID：{token}")
        }
    };
    InputError {
        token,
        kind,
        message,
    }
}

fn sanitize_token(raw: &str) -> String {
    let without_fragment = raw.split('#').next().unwrap_or(raw);
    let without_query = without_fragment
        .split('?')
        .next()
        .unwrap_or(without_fragment);
    let mut cleaned = without_query.to_string();
    if let Some(scheme_end) = cleaned.find("://") {
        let authority_start = scheme_end + 3;
        let at = {
            let rest = &cleaned[authority_start..];
            let authority_end = rest.find('/').unwrap_or(rest.len());
            rest[..authority_end].rfind('@')
        };
        if let Some(at) = at {
            let keep_from = authority_start + at + 1;
            cleaned = format!("{}{}", &cleaned[..authority_start], &cleaned[keep_from..]);
        }
    } else if !cleaned.starts_with('/') {
        let at = {
            let authority_end = cleaned.find('/').unwrap_or(cleaned.len());
            cleaned[..authority_end].rfind('@')
        };
        if let Some(at) = at {
            cleaned = cleaned[at + 1..].to_string();
        }
    }
    cleaned.chars().take(80).collect()
}

fn shop_fallback(trimmed: &str) -> Option<String> {
    let patterns = patterns();
    let looks_like_url = leading_scheme(trimmed).is_some()
        || [&patterns.host, &patterns.booth_host].iter().any(|regex| {
            regex
                .find(trimmed)
                .ok()
                .flatten()
                .is_some_and(|matched| matched.start() == 0 && matched.end() == trimmed.len())
        });
    if !looks_like_url {
        return Some(shop_subdomain(trimmed));
    }
    let (schemeless, host) = if let Some((_, has_slashes)) = leading_scheme(trimmed) {
        if !has_slashes {
            return None;
        }
        (
            false,
            Url::parse(trimmed)
                .ok()
                .and_then(|url| url.host_str().map(str::to_string))
                .or_else(|| {
                    fallback_host(trimmed.split_once("://").map_or(trimmed, |(_, rest)| rest))
                }),
        )
    } else {
        (
            true,
            Url::parse(&format!("https://{trimmed}"))
                .ok()
                .and_then(|url| url.host_str().map(str::to_string))
                .or_else(|| fallback_host(trimmed)),
        )
    };
    if !host.is_some_and(|value| is_booth_host(&value)) {
        return None;
    }
    let bare_host = !trimmed
        .bytes()
        .any(|byte| matches!(byte, b'/' | b'?' | b'#' | b':' | b'@'));
    if schemeless && !bare_host {
        Some(shop_subdomain(&format!("https://{trimmed}")))
    } else {
        Some(shop_subdomain(trimmed))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(text: &str) -> DownloadInput {
        parse_download_input(text)
    }

    fn targets(text: &str) -> Vec<String> {
        parse(text).targets
    }

    fn single_error(text: &str) -> InputError {
        let input = parse(text);
        assert!(
            input.targets.is_empty(),
            "不应产出 target: {:?}",
            input.targets
        );
        assert_eq!(input.errors.len(), 1, "应恰好一个错误: {:?}", input.errors);
        input.errors.into_iter().next().unwrap()
    }

    fn assert_no_leak(err: &InputError, secrets: &[&str]) {
        for secret in secrets {
            assert!(!err.token.contains(secret), "token 泄漏");
            assert!(!err.message.contains(secret), "message 泄漏");
        }
    }

    #[test]
    fn item_urls_only_take_path_id() {
        let cases = [
            ("https://booth.pm/ja/items/7437723", "7437723"),
            (
                "https://booth.pm/ja/items/7437723?variation_id=7654321&utm_source=x#reviews",
                "7437723",
            ),
            (
                "https://booth.pm/ja/items/7437723?next=https://booth.pm/items/8888888",
                "7437723",
            ),
            ("https://booth.pm/ja/items/7437723/reviews", "7437723"),
            ("https://muffin.booth.pm/items/7437723", "7437723"),
            ("https://BOOTH.PM/ja/items/7437723", "7437723"),
            ("booth.pm/ja/items/7437723", "7437723"),
            ("www.booth.pm/ja/items/7437723", "7437723"),
            ("/items/7437723", "7437723"),
            ("**https://booth.pm/ja/items/7437723**", "7437723"),
            ("_https://booth.pm/ja/items/7437723_", "7437723"),
            ("~~https://booth.pm/ja/items/7437723~~", "7437723"),
            (
                "https://booth.pm/ja/items/7437723?ref=1234567&order_id=20260101",
                "7437723",
            ),
        ];
        for (input, expected) in cases {
            let got = parse(input);
            assert_eq!(got.targets, vec![expected.to_string()], "input={input}");
            assert!(
                got.errors.is_empty(),
                "input={input} errors={:?}",
                got.errors
            );
        }
    }

    #[test]
    fn deeplink_is_rejected_with_redacted_token() {
        let deeplink = "https://booth.pm/downloadables/12345678/deeplink?client=booth-library-manager&variation_id=7654321&X-Amz-Signature=SECRET";
        let err = single_error(deeplink);
        assert_eq!(err.kind, InputErrorKind::DeeplinkUnsupported);
        assert_eq!(
            err.token,
            "https://booth.pm/downloadables/12345678/deeplink"
        );
        assert_eq!(
            err.message,
            "暂不支持 BOOTH deeplink 下载链接，请改用商品页链接或裸 ID：https://booth.pm/downloadables/12345678/deeplink"
        );
        assert_no_leak(
            &err,
            &[
                "SECRET",
                "X-Amz-Signature",
                "variation_id",
                "?",
                "dlurl",
                "7654321",
            ],
        );

        let encoded_dlurl = "https://booth.pm/downloadables/12345678/deeplink?dlurl=https%3A%2F%2Fbooth.pm%2Fdownloadables%2F9999999%3FX-Amz-Signature%3DSECRET&item_id=7437723&order_id=20260101";
        let err = single_error(encoded_dlurl);
        assert_eq!(err.kind, InputErrorKind::DeeplinkUnsupported);
        assert_eq!(
            err.token,
            "https://booth.pm/downloadables/12345678/deeplink"
        );
        assert_no_leak(
            &err,
            &[
                "SECRET", "dlurl", "9999999", "7437723", "20260101", "order_id",
            ],
        );

        let plain_dlurl = "https://booth.pm/downloadables/12345678/deeplink?dlurl=https://booth.pm/downloadables/9999999?X-Amz-Signature=SECRET&order_id=20260101";
        let err = single_error(plain_dlurl);
        assert_eq!(err.kind, InputErrorKind::DeeplinkUnsupported);
        assert_eq!(
            err.token,
            "https://booth.pm/downloadables/12345678/deeplink"
        );
        assert_no_leak(&err, &["SECRET", "dlurl", "9999999", "20260101"]);

        let dated = "https://booth.pm/downloadables/12345678/deeplink?expires=20260101&order_id=98765&item_id=7437723&variation_id=7654321";
        let err = single_error(dated);
        assert_eq!(err.kind, InputErrorKind::DeeplinkUnsupported);
        assert_no_leak(&err, &["20260101", "98765", "7437723", "7654321"]);

        let relative = "/downloadables/12345678/deeplink?X-Amz-Signature=SECRET";
        let err = single_error(relative);
        assert_eq!(err.kind, InputErrorKind::DeeplinkUnsupported);
        assert_eq!(err.token, "/downloadables/12345678/deeplink");
        assert_no_leak(&err, &["SECRET", "X-Amz-Signature"]);

        let subdomain =
            "https://muffin.booth.pm/downloadables/12345678/deeplink?X-Amz-Signature=SECRET";
        let err = single_error(subdomain);
        assert_eq!(err.kind, InputErrorKind::DeeplinkUnsupported);
        assert_eq!(
            err.token,
            "https://muffin.booth.pm/downloadables/12345678/deeplink"
        );
        assert_no_leak(&err, &["SECRET"]);

        let markdown =
            "**https://booth.pm/downloadables/12345678/deeplink?X-Amz-Signature=SECRET**";
        let err = single_error(markdown);
        assert_eq!(err.kind, InputErrorKind::DeeplinkUnsupported);
        assert_eq!(
            err.token,
            "https://booth.pm/downloadables/12345678/deeplink"
        );
        assert_no_leak(&err, &["SECRET", "X-Amz-Signature"]);
    }

    #[test]
    fn handoff_is_rejected_with_redacted_token() {
        let handoff = "booth-library-manager://item-import?dlurl=REDACTED&downloadable_filename=7437723_sample.zip&item_id=7437723&variation_id=7654321";
        let err = single_error(handoff);
        assert_eq!(err.kind, InputErrorKind::HandoffUnsupported);
        assert_eq!(err.token, "booth-library-manager://item-import");
        assert_eq!(
            err.message,
            "暂不支持 BOOTH Library Manager 协议链接，请改用商品页链接或裸 ID：booth-library-manager://item-import"
        );
        assert_no_leak(
            &err,
            &[
                "REDACTED",
                "dlurl",
                "7437723",
                "7654321",
                "sample.zip",
                "downloadable_filename",
            ],
        );

        let encoded_dlurl = "booth-library-manager://item-import?dlurl=https%3A%2F%2Fbooth.pm%2Fdownloadables%2F12345678%2Fdeeplink%3FX-Amz-Signature%3DSECRET&item_id=7437723&order_id=20260101";
        let err = single_error(encoded_dlurl);
        assert_eq!(err.kind, InputErrorKind::HandoffUnsupported);
        assert_eq!(err.token, "booth-library-manager://item-import");
        assert_no_leak(
            &err,
            &["SECRET", "dlurl", "12345678", "7437723", "20260101"],
        );

        let plain_dlurl = "booth-library-manager://item-import?dlurl=https://booth.pm/downloadables/12345678/deeplink?X-Amz-Signature=SECRET&build_date=20260101&variation_id=7654321";
        let err = single_error(plain_dlurl);
        assert_eq!(err.kind, InputErrorKind::HandoffUnsupported);
        assert_eq!(err.token, "booth-library-manager://item-import");
        assert_no_leak(
            &err,
            &["SECRET", "dlurl", "12345678", "20260101", "7654321"],
        );

        let no_slashes = "booth-library-manager:item-import?dlurl=REDACTED&item_id=7437723";
        let err = single_error(no_slashes);
        assert_eq!(err.kind, InputErrorKind::HandoffUnsupported);
        assert_eq!(err.token, "booth-library-manager:item-import");
        assert_no_leak(&err, &["REDACTED", "dlurl", "7437723"]);

        let upper = "BOOTH-LIBRARY-MANAGER://item-import?dlurl=REDACTED&item_id=7437723";
        let err = single_error(upper);
        assert_eq!(err.kind, InputErrorKind::HandoffUnsupported);
        assert_eq!(err.token, "BOOTH-LIBRARY-MANAGER://item-import");
        assert_no_leak(&err, &["REDACTED", "dlurl", "7437723"]);
    }

    #[test]
    fn external_and_non_http_urls_are_ignored() {
        let cases = [
            "https://example.com/items/9999999",
            "https://example.com/ja/items/7437723?variation_id=7654321",
            "http://example.com/items/9999999",
            "example.com/items/9999999",
            "https://example.com/?next=https://booth.pm/items/7437723",
            "https://example.com/booth.pm/items/7437723",
            "https://booth.pm.evil.com/items/7437723",
            "https://evilbooth.pm/items/7437723",
            "https://booth.pm@evil.com/items/7437723",
            "booth.pm.evil.com/items/7437723",
            "notbooth.pm/items/7437723",
            "file:///tmp/booth.pm/items/7437723",
            "file:/C:/booth/items/7437723",
            "javascript:alert(7437723)",
            "mailto:7437723@example.com",
            "magnet:?xt=urn:btih:7437723",
        ];
        for input in cases {
            let got = parse(input);
            assert!(
                got.targets.is_empty(),
                "input={input} targets={:?}",
                got.targets
            );
            assert!(
                got.errors.is_empty(),
                "input={input} errors={:?}",
                got.errors
            );
        }
    }

    #[test]
    fn booth_pages_without_item_id_are_ignored() {
        let cases = [
            "https://booth.pm/ja/items",
            "https://booth.pm/ja/items?page=1",
            "https://booth.pm/items/",
            "https://booth.pm/items?page=1",
            "https://muffin.booth.pm/items?page=1",
            "https://shop12345.booth.pm/items?page=1",
            "https://booth.pm/",
            "https://booth.pm/search?q=7437723",
            "https://booth.pm/shops?q=7437723",
            "booth.pm/items?page=1",
            "muffin.booth.pm/items?page=1",
            "shop12345.booth.pm/items?page=1",
            "muffin.booth.pm",
            "booth.pm",
            "/items",
            "/items?page=1",
        ];
        for input in cases {
            let got = parse(input);
            assert!(
                got.targets.is_empty(),
                "input={input} targets={:?}",
                got.targets
            );
            assert!(
                got.errors.is_empty(),
                "input={input} errors={:?}",
                got.errors
            );
        }
    }

    #[test]
    fn schemeless_booth_hosts_cover_digits_and_underscores() {
        let got = parse("my_shop.booth.pm/items/7437723?variation_id=7654321");
        assert_eq!(got.targets, vec!["7437723"]);
        assert!(got.errors.is_empty());

        for input in [
            "12345shop.booth.pm/items?page=1",
            "my_shop.booth.pm/items?page=1",
            "muffin.booth.pm?page=1",
        ] {
            let got = parse(input);
            assert!(
                got.targets.is_empty(),
                "input={input} targets={:?}",
                got.targets
            );
            assert!(
                got.errors.is_empty(),
                "input={input} errors={:?}",
                got.errors
            );
        }

        let deeplink = "12345shop.booth.pm/downloadables/12345678/deeplink?X-Amz-Signature=SECRET";
        let err = single_error(deeplink);
        assert_eq!(err.kind, InputErrorKind::DeeplinkUnsupported);
        assert_eq!(
            err.token,
            "12345shop.booth.pm/downloadables/12345678/deeplink"
        );
        assert_no_leak(&err, &["SECRET", "X-Amz-Signature"]);
    }

    #[test]
    fn invalid_item_urls_fail_closed() {
        let invalid = "https://booth.pm/ja/items/abc";
        let err = single_error(invalid);
        assert_eq!(err.kind, InputErrorKind::InvalidItemUrl);
        assert_eq!(err.token, invalid);
        assert_eq!(
            err.message,
            "BOOTH 商品链接缺少有效商品 ID，请使用 /items/<id> 形式：https://booth.pm/ja/items/abc"
        );

        let err = single_error("https://booth.pm/ja/items/7437723abc");
        assert_eq!(err.kind, InputErrorKind::InvalidItemUrl);
        assert_eq!(err.token, "https://booth.pm/ja/items/7437723abc");

        let err = single_error(
            "https://booth.pm/ja/items/abc?X-Amz-Signature=SECRET&variation_id=7654321",
        );
        assert_eq!(err.kind, InputErrorKind::InvalidItemUrl);
        assert_eq!(err.token, "https://booth.pm/ja/items/abc");
        assert_no_leak(&err, &["SECRET", "X-Amz-Signature", "7654321", "?"]);

        let err = single_error("booth.pm/ja/items/abc");
        assert_eq!(err.kind, InputErrorKind::InvalidItemUrl);
        assert_eq!(err.token, "booth.pm/ja/items/abc");

        let err = single_error("/items/abc");
        assert_eq!(err.kind, InputErrorKind::InvalidItemUrl);
        assert_eq!(err.token, "/items/abc");

        let err = single_error("https://booth.pm/ja/items/abcはこちら");
        assert_eq!(err.kind, InputErrorKind::InvalidItemUrl);
        assert_eq!(err.token, "https://booth.pm/ja/items/abc");

        let err = single_error("https://user:secret@booth.pm/ja/items/abc?token=SECRET");
        assert_eq!(err.kind, InputErrorKind::InvalidItemUrl);
        assert_eq!(err.token, "https://booth.pm/ja/items/abc");
        assert_no_leak(&err, &["user", "secret", "SECRET", "token"]);
    }

    #[test]
    fn downloadable_urls_without_deeplink_fail_closed() {
        let unsupported = "https://booth.pm/downloadables/12345";
        let err = single_error(unsupported);
        assert_eq!(err.kind, InputErrorKind::UnsupportedUrl);
        assert_eq!(err.token, unsupported);
        assert_eq!(
            err.message,
            "暂不支持该 BOOTH 下载链接，请改用商品页链接或裸 ID：https://booth.pm/downloadables/12345"
        );

        let err = single_error(
            "https://booth.pm/downloadables/12345?X-Amz-Signature=SECRET&order_id=20260101",
        );
        assert_eq!(err.kind, InputErrorKind::UnsupportedUrl);
        assert_eq!(err.token, "https://booth.pm/downloadables/12345");
        assert_no_leak(&err, &["SECRET", "20260101", "order_id", "?"]);

        let err = single_error("/downloadables/12345");
        assert_eq!(err.kind, InputErrorKind::UnsupportedUrl);
        assert_eq!(err.token, "/downloadables/12345");

        let err = single_error("https://muffin.booth.pm/downloadables/12345");
        assert_eq!(err.kind, InputErrorKind::UnsupportedUrl);
        assert_eq!(err.token, "https://muffin.booth.pm/downloadables/12345");

        let err = single_error("https://booth.pm/downloadables");
        assert_eq!(err.kind, InputErrorKind::UnsupportedUrl);
        assert_eq!(err.token, "https://booth.pm/downloadables");
    }

    #[test]
    fn bare_ids_preserve_legacy_boundaries() {
        assert_eq!(
            targets("follow 7437723 plus 88888"),
            vec!["7437723", "88888"]
        );
        assert_eq!(targets("id88888name"), vec!["88888"]);
        assert_eq!(targets("7437723, 88888"), vec!["7437723", "88888"]);
        assert_eq!(targets("123888889"), vec!["123888889"]);
        assert_eq!(targets("88"), Vec::<String>::new());
        assert_eq!(targets("7437723 7437723 7437723"), vec!["7437723"]);
        assert_eq!(targets("88888"), vec!["88888"]);
        assert_eq!(targets("2026-01-01 order 7437723"), vec!["7437723"]);
    }

    #[test]
    fn fullwidth_and_mixed_numeric_runs_are_ignored() {
        assert_eq!(targets("１２３４５"), Vec::<String>::new());
        assert_eq!(targets("１7437723１"), Vec::<String>::new());
        assert_eq!(targets("7437723１"), Vec::<String>::new());
        assert_eq!(targets("１7437723"), Vec::<String>::new());
        assert_eq!(
            targets("7437723 １２３４５ 88888"),
            vec!["7437723", "88888"]
        );
        assert_eq!(
            targets("文字１２３４５https://booth.pm/items/7437723"),
            vec!["7437723"]
        );
        for input in ["１２３４５", "１7437723１", "7437723１"] {
            assert!(parse(input).errors.is_empty(), "input={input}");
        }
    }

    #[test]
    fn mixed_url_and_bare_ids_put_urls_first() {
        assert_eq!(
            targets("7437723 https://booth.pm/ja/items/88888"),
            vec!["88888", "7437723"]
        );
        assert_eq!(
            targets("https://booth.pm/ja/items/7437723 and 88888"),
            vec!["7437723", "88888"]
        );
        assert_eq!(
            targets("88888 and https://booth.pm/ja/items/7437723"),
            vec!["7437723", "88888"]
        );
        assert_eq!(
            targets("https://booth.pm/ja/items/7437723 88888 7437723"),
            vec!["7437723", "88888"]
        );
        assert_eq!(
            targets("https://booth.pm/ja/items/7437723, 88888"),
            vec!["7437723", "88888"]
        );
        assert_eq!(
            targets("https://booth.pm/ja/items/7437723. 88888"),
            vec!["7437723", "88888"]
        );
    }

    #[test]
    fn chat_paste_surroundings_are_tolerated() {
        assert_eq!(
            targets("链接：https://booth.pm/ja/items/7437723"),
            vec!["7437723"]
        );
        assert_eq!(
            targets("（https://booth.pm/ja/items/7437723）"),
            vec!["7437723"]
        );
        assert_eq!(
            targets("(https://booth.pm/ja/items/7437723)"),
            vec!["7437723"]
        );
        assert_eq!(
            targets("https://booth.pm/ja/items/7437723はこちら"),
            vec!["7437723"]
        );
        assert_eq!(
            targets("参见 https://booth.pm/ja/items/7437723。"),
            vec!["7437723"]
        );
        assert_eq!(
            targets("[商品](https://booth.pm/ja/items/7437723)"),
            vec!["7437723"]
        );
        assert_eq!(
            targets("<https://booth.pm/ja/items/7437723>"),
            vec!["7437723"]
        );
        assert_eq!(
            targets("「https://booth.pm/ja/items/7437723」"),
            vec!["7437723"]
        );
    }

    #[test]
    fn mixed_valid_item_and_deeplink_keep_both_targets_and_errors() {
        let deeplink = "https://booth.pm/downloadables/12345678/deeplink?client=booth-library-manager&variation_id=7654321&X-Amz-Signature=SECRET";
        let text = format!("https://booth.pm/ja/items/7437723 {deeplink}");
        let got = parse(&text);
        assert_eq!(got.targets, vec!["7437723"]);
        assert_eq!(got.errors.len(), 1);
        assert_eq!(got.errors[0].kind, InputErrorKind::DeeplinkUnsupported);
        assert_eq!(
            got.errors[0].token,
            "https://booth.pm/downloadables/12345678/deeplink"
        );
        assert_no_leak(&got.errors[0], &["SECRET", "7654321", "variation_id"]);

        let reversed = format!("{deeplink} https://booth.pm/ja/items/7437723");
        let got = parse(&reversed);
        assert_eq!(got.targets, vec!["7437723"]);
        assert_eq!(got.errors.len(), 1);
        assert_eq!(got.errors[0].kind, InputErrorKind::DeeplinkUnsupported);

        let handoff = "booth-library-manager://item-import?dlurl=REDACTED&item_id=7437723";
        let got = parse(&format!("7437723 {handoff}"));
        assert_eq!(got.targets, vec!["7437723"]);
        assert_eq!(got.errors.len(), 1);
        assert_eq!(got.errors[0].kind, InputErrorKind::HandoffUnsupported);
        assert_no_leak(&got.errors[0], &["REDACTED", "dlurl", "7437723"]);
    }

    #[test]
    fn duplicate_errors_are_deduplicated() {
        let deeplink = "https://booth.pm/downloadables/12345678/deeplink?X-Amz-Signature=SECRET";
        let got = parse(&format!("{deeplink} {deeplink}"));
        assert!(got.targets.is_empty());
        assert_eq!(got.errors.len(), 1);

        let handoff = "booth-library-manager://item-import?dlurl=REDACTED";
        let got = parse(&format!("{handoff} {handoff}"));
        assert!(got.targets.is_empty());
        assert_eq!(got.errors.len(), 1);
    }

    #[test]
    fn distinct_errors_keep_text_order() {
        let text = "booth-library-manager://item-import?dlurl=REDACTED https://booth.pm/downloadables/1/deeplink?X-Amz-Signature=SECRET /items/abc";
        let got = parse(text);
        assert!(got.targets.is_empty());
        let kinds: Vec<_> = got.errors.iter().map(|error| error.kind).collect();
        assert_eq!(
            kinds,
            vec![
                InputErrorKind::HandoffUnsupported,
                InputErrorKind::DeeplinkUnsupported,
                InputErrorKind::InvalidItemUrl,
            ]
        );
    }

    #[test]
    fn long_tokens_truncate_to_80_chars() {
        let invalid = format!("https://booth.pm/ja/items/{}", "a".repeat(100));
        let err = single_error(&invalid);
        assert_eq!(err.kind, InputErrorKind::InvalidItemUrl);
        assert_eq!(err.token.chars().count(), 80);
        assert!(err.token.starts_with("https://booth.pm/ja/items/"));
        assert!(err.message.ends_with(&err.token));

        let deeplink = format!(
            "https://booth.pm/downloadables/1/deeplink?X-Amz-Signature={}",
            "S".repeat(200)
        );
        let err = single_error(&deeplink);
        assert_eq!(err.token, "https://booth.pm/downloadables/1/deeplink");
        assert!(!err.message.contains("SSSS"));
    }

    #[test]
    fn userinfo_is_stripped_from_tokens() {
        let got = parse("https://user:secret@booth.pm/ja/items/7437723");
        assert_eq!(got.targets, vec!["7437723"]);
        assert!(got.errors.is_empty());

        let err = single_error("https://user:secret@booth.pm/ja/items/abc?token=SECRET");
        assert_eq!(err.token, "https://booth.pm/ja/items/abc");
        assert_no_leak(&err, &["user", "secret", "SECRET", "token"]);
    }

    #[test]
    fn resolve_merges_items_and_dedupes() {
        let request = resolve_download_request(
            &[
                "7437723".to_string(),
                "https://booth.pm/ja/items/88888".to_string(),
                "7437723".to_string(),
                "https://booth.pm/items/88888".to_string(),
            ],
            None,
        );
        assert_eq!(request.item_ids, vec!["7437723", "88888"]);
        assert_eq!(request.shop, None);
        assert!(request.errors.is_empty());
    }

    #[test]
    fn resolve_shop_fallbacks_preserve_legacy() {
        let cases = [
            ("muffin", "muffin"),
            ("  muffin  ", "muffin"),
            ("https://muffin.booth.pm/", "muffin"),
            ("https://muffin.booth.pm", "muffin"),
            ("muffin.booth.pm", "muffin.booth.pm"),
            ("https://shop12345.booth.pm/items?page=1", "shop12345"),
            ("shop12345.booth.pm/items?page=1", "shop12345"),
            ("12345shop.booth.pm/items?page=1", "12345shop"),
            ("my_shop.booth.pm/items?page=1", "my_shop"),
            ("muffin.booth.pm/items?page=1", "muffin"),
            ("muffin.booth.pm?page=1", "muffin"),
            ("muffin/", "muffin"),
        ];
        for (raw, expected) in cases {
            let request = resolve_download_request(&[], Some(raw));
            assert_eq!(request.shop.as_deref(), Some(expected), "raw={raw}");
            assert!(request.item_ids.is_empty(), "raw={raw}");
            assert!(request.errors.is_empty(), "raw={raw}");
        }
    }

    #[test]
    fn resolve_empty_shop_is_none() {
        for shop in [None, Some(""), Some("   ")] {
            let request = resolve_download_request(&[], shop);
            assert!(request.item_ids.is_empty());
            assert_eq!(request.shop, None);
            assert!(request.errors.is_empty());
        }
    }

    #[test]
    fn resolve_shop_item_link_merges_into_items() {
        let request = resolve_download_request(
            &["7437723".to_string()],
            Some("https://booth.pm/ja/items/8888888?variation_id=7654321"),
        );
        assert_eq!(request.item_ids, vec!["7437723", "8888888"]);
        assert_eq!(request.shop, None);
        assert!(request.errors.is_empty());
    }

    #[test]
    fn resolve_shop_deeplink_or_handoff_never_becomes_shop() {
        let deeplink = "https://booth.pm/downloadables/12345678/deeplink?X-Amz-Signature=SECRET";
        let request = resolve_download_request(&[], Some(deeplink));
        assert!(request.item_ids.is_empty());
        assert_eq!(request.shop, None);
        assert_eq!(request.errors.len(), 1);
        assert_eq!(request.errors[0].kind, InputErrorKind::DeeplinkUnsupported);
        assert_no_leak(&request.errors[0], &["SECRET"]);

        let handoff = "booth-library-manager://item-import?dlurl=REDACTED&item_id=7437723";
        let request = resolve_download_request(&[], Some(handoff));
        assert!(request.item_ids.is_empty());
        assert_eq!(request.shop, None);
        assert_eq!(request.errors.len(), 1);
        assert_eq!(request.errors[0].kind, InputErrorKind::HandoffUnsupported);
        assert_no_leak(&request.errors[0], &["REDACTED", "dlurl", "7437723"]);
    }

    #[test]
    fn resolve_shop_with_item_and_deeplink_keeps_both() {
        let request = resolve_download_request(
            &[],
            Some(
                "https://booth.pm/ja/items/8888888 https://booth.pm/downloadables/12345678/deeplink?X-Amz-Signature=SECRET",
            ),
        );
        assert_eq!(request.item_ids, vec!["8888888"]);
        assert_eq!(request.shop, None);
        assert_eq!(request.errors.len(), 1);
        assert_eq!(request.errors[0].kind, InputErrorKind::DeeplinkUnsupported);
    }

    #[test]
    fn resolve_items_external_urls_are_ignored() {
        let request =
            resolve_download_request(&["https://example.com/items/9999999".to_string()], None);
        assert!(request.item_ids.is_empty());
        assert_eq!(request.shop, None);
        assert!(request.errors.is_empty());

        let request = resolve_download_request(
            &["https://example.com/items/9999999 https://booth.pm/ja/items/7437723".to_string()],
            None,
        );
        assert_eq!(request.item_ids, vec!["7437723"]);
        assert!(request.errors.is_empty());
    }

    #[test]
    fn resolve_non_booth_shop_url_is_not_a_shop() {
        let request = resolve_download_request(&[], Some("https://example.com/items/9999999"));
        assert!(request.item_ids.is_empty());
        assert_eq!(request.shop, None);
        assert!(request.errors.is_empty());

        let request = resolve_download_request(&[], Some("example.com"));
        assert_eq!(request.shop, None);
        assert!(request.errors.is_empty());
    }

    #[test]
    fn resolve_items_errors_keep_valid_shop_but_errors_surface() {
        let deeplink = "https://booth.pm/downloadables/12345678/deeplink?X-Amz-Signature=SECRET";
        let request = resolve_download_request(&[deeplink.to_string()], Some("muffin"));
        assert!(request.item_ids.is_empty());
        assert_eq!(request.shop.as_deref(), Some("muffin"));
        assert_eq!(request.errors.len(), 1);
        assert_eq!(request.errors[0].kind, InputErrorKind::DeeplinkUnsupported);
    }

    #[test]
    fn resolve_dedupes_errors_across_items_and_shop() {
        let deeplink = "https://booth.pm/downloadables/12345678/deeplink?X-Amz-Signature=SECRET";
        let request = resolve_download_request(
            &[deeplink.to_string(), deeplink.to_string()],
            Some(deeplink),
        );
        assert!(request.item_ids.is_empty());
        assert_eq!(request.shop, None);
        assert_eq!(request.errors.len(), 1);
    }

    #[test]
    fn format_input_errors_joins_messages_with_chinese_semicolon() {
        let got = parse("https://booth.pm/downloadables/1/deeplink /items/abc");
        assert_eq!(got.errors.len(), 2);
        let joined = format_input_errors(&got.errors);
        assert_eq!(
            joined,
            format!("{}；{}", got.errors[0].message, got.errors[1].message)
        );
        assert_eq!(format_input_errors(&[]), "");
    }

    #[test]
    fn error_kind_serializes_snake_case() {
        let cases = [
            (InputErrorKind::DeeplinkUnsupported, "deeplink_unsupported"),
            (InputErrorKind::HandoffUnsupported, "handoff_unsupported"),
            (InputErrorKind::InvalidItemUrl, "invalid_item_url"),
            (InputErrorKind::UnsupportedUrl, "unsupported_url"),
        ];
        for (kind, expected) in cases {
            assert_eq!(
                serde_json::to_string(&kind).unwrap(),
                format!("\"{expected}\"")
            );
        }
        let error = parse("https://booth.pm/downloadables/12345")
            .errors
            .into_iter()
            .next()
            .unwrap();
        let value = serde_json::to_value(&error).unwrap();
        assert_eq!(value["token"], "https://booth.pm/downloadables/12345");
        assert_eq!(value["kind"], "unsupported_url");
        assert!(
            value["message"]
                .as_str()
                .unwrap()
                .contains("暂不支持该 BOOTH 下载链接")
        );
    }

    #[test]
    fn path_segments_match_ascii_case_insensitively() {
        for input in [
            "https://booth.pm/ja/ITEMS/7437723",
            "https://booth.pm/Items/7437723?variation_id=7654321",
            "/ITEMS/7437723",
        ] {
            let got = parse(input);
            assert_eq!(got.targets, vec!["7437723"], "input={input}");
            assert!(got.errors.is_empty(), "input={input}");
        }

        for input in [
            "https://booth.pm/DOWNLOADABLES/12345678/DEEPLINK?X-Amz-Signature=SECRET",
            "/Downloadables/12345678/Deeplink?X-Amz-Signature=SECRET",
        ] {
            let err = single_error(input);
            assert_eq!(err.kind, InputErrorKind::DeeplinkUnsupported);
            assert_no_leak(&err, &["SECRET", "X-Amz-Signature"]);
        }

        let err = single_error("https://booth.pm/DOWNLOADABLES/12345");
        assert_eq!(err.kind, InputErrorKind::UnsupportedUrl);
    }

    #[test]
    fn path_dot_segments_are_normalized_before_matching() {
        for input in [
            "https://booth.pm/items/7437723/../8888888",
            "/items/7437723/../8888888",
        ] {
            let got = parse(input);
            assert_eq!(got.targets, vec!["8888888"], "input={input}");
            assert!(got.errors.is_empty(), "input={input}");
        }

        for input in [
            "https://booth.pm/ja/items/7437723/..",
            "https://booth.pm/ja/items/7437723/../",
        ] {
            let collapsed = parse(input);
            assert!(collapsed.targets.is_empty(), "input={input}");
            assert!(collapsed.errors.is_empty(), "input={input}");
        }

        let traversed = parse(
            "https://booth.pm/items/7437723/../../downloadables/12345678/deeplink?X-Amz-Signature=SECRET",
        );
        assert!(traversed.targets.is_empty());
        assert_eq!(traversed.errors.len(), 1);
        assert_eq!(
            traversed.errors[0].kind,
            InputErrorKind::DeeplinkUnsupported
        );
        assert_no_leak(&traversed.errors[0], &["SECRET", "X-Amz-Signature"]);
    }

    #[test]
    fn resolve_or_message_unifies_validation() {
        let ok =
            resolve_or_message(&["7437723".to_string()], Some("muffin")).expect("合法输入应通过");
        assert_eq!(ok.item_ids, vec!["7437723"]);
        assert_eq!(ok.shop.as_deref(), Some("muffin"));

        assert_eq!(
            resolve_or_message(&[], None).unwrap_err(),
            EMPTY_TARGET_MESSAGE
        );
        assert_eq!(
            resolve_non_empty(&["https://example.com/items/9999999".to_string()], None)
                .unwrap_err(),
            ResolveError::EmptyTarget
        );

        let err = resolve_or_message(
            &[
                "https://booth.pm/downloadables/12345678/deeplink?X-Amz-Signature=SECRET"
                    .to_string(),
            ],
            None,
        )
        .unwrap_err();
        assert!(err.contains("暂不支持 BOOTH deeplink 下载链接"));
        assert!(!err.contains("SECRET"));
    }
}
