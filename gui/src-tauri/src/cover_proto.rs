//! 受控本地封面与预览图协议 `booth-vault-toolhub-cover://`。
//!
//! 安全契约（BVT 2.0 §3.5 / §8 #3 / AGENTS #19）：
//! - 前端绝不传任意文件路径；封面按 `item_id` 经 daemon 解析库内真实目录，预览图按
//!   `preview/<fingerprint>/<filename>` 严格限定在 `preview_cache_dir()` 内；
//! - 拒绝 `..`、NUL、控制字符与符号链接逃逸，同时兼容 Windows 目录 junction（把另一块盘的库
//!   junction 进库根时仍判定为库内）。

use std::path::{Component, Path, PathBuf};

use tauri::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use tauri::http::{Request, Response, StatusCode};
use tauri::{UriSchemeContext, UriSchemeResponder};

pub const COVER_SCHEME: &str = "booth-vault-toolhub-cover";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CoverRoute {
    ItemCover(String),
    PreviewImage {
        fingerprint: String,
        filename: String,
    },
}

pub fn is_valid_item_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 32 && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

pub fn is_valid_preview_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg.len() <= 128
        && seg != "."
        && seg != ".."
        && !seg.contains("..")
        && seg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

pub fn parse_cover_route(host: Option<&str>, path: &str) -> Option<CoverRoute> {
    let raw_host = host.unwrap_or("");
    if raw_host.contains("..")
        || raw_host.contains('%')
        || raw_host.contains('\\')
        || raw_host.chars().any(|c| c == '\0' || c.is_control())
    {
        return None;
    }
    if path.contains("..")
        || path.contains('%')
        || path.contains('\\')
        || path.chars().any(|c| c == '\0' || c.is_control())
    {
        return None;
    }

    let trimmed = path.trim_matches('/');
    let segs: Vec<&str> = if trimmed.is_empty() {
        Vec::new()
    } else {
        trimmed.split('/').collect()
    };

    if raw_host.eq_ignore_ascii_case("preview") {
        if segs.len() == 2 && is_valid_preview_segment(segs[0]) && is_valid_preview_segment(segs[1])
        {
            return Some(CoverRoute::PreviewImage {
                fingerprint: segs[0].to_string(),
                filename: segs[1].to_string(),
            });
        }
        return None;
    }

    if segs.first().copied() == Some("preview") {
        if segs.len() == 3 && is_valid_preview_segment(segs[1]) && is_valid_preview_segment(segs[2])
        {
            return Some(CoverRoute::PreviewImage {
                fingerprint: segs[1].to_string(),
                filename: segs[2].to_string(),
            });
        }
        return None;
    }

    if segs.len() == 1 && is_valid_item_id(segs[0]) {
        return Some(CoverRoute::ItemCover(segs[0].to_string()));
    }

    if segs.is_empty()
        && !raw_host.is_empty()
        && !raw_host.eq_ignore_ascii_case("localhost")
        && !raw_host.contains('.')
        && is_valid_item_id(raw_host)
    {
        return Some(CoverRoute::ItemCover(raw_host.to_string()));
    }

    None
}

fn normalized_components(path: &Path) -> Option<Vec<String>> {
    let s = path.to_string_lossy();
    if s.chars().any(|c| c == '\0' || c.is_control()) {
        return None;
    }
    let stripped = s.strip_prefix(r"\\?\").unwrap_or(&s);
    let clean = Path::new(stripped);
    let mut out = Vec::new();
    for comp in clean.components() {
        match comp {
            Component::ParentDir => return None,
            Component::CurDir => {}
            Component::Prefix(p) => {
                let mut part = p.as_os_str().to_string_lossy().into_owned();
                if cfg!(windows) {
                    part.make_ascii_lowercase();
                }
                out.push(part);
            }
            Component::RootDir => out.push("/".to_string()),
            Component::Normal(n) => {
                let mut part = n.to_string_lossy().into_owned();
                if cfg!(windows) {
                    part.make_ascii_lowercase();
                }
                out.push(part);
            }
        }
    }
    Some(out)
}

fn lexical_within_root(target: &Path, root: &Path) -> bool {
    let (Some(t_comps), Some(r_comps)) =
        (normalized_components(target), normalized_components(root))
    else {
        return false;
    };
    !r_comps.is_empty() && t_comps.len() >= r_comps.len() && t_comps[..r_comps.len()] == r_comps[..]
}

/// 校验目标路径位于指定根目录内：防路径穿越与单文件符号链接逃逸，同时兼容目录 junction。
pub fn validate_path_in_root(target: &Path, root: &Path) -> bool {
    let raw = target.to_string_lossy();
    if raw.chars().any(|c| c == '\0' || c.is_control()) {
        return false;
    }
    if target
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return false;
    }

    let lexical_ok = lexical_within_root(target, root);

    let Ok(canon_root) = std::fs::canonicalize(root) else {
        return false;
    };
    let Ok(canon_target) = std::fs::canonicalize(target) else {
        return false;
    };

    if canon_target.starts_with(&canon_root) {
        return true;
    }

    // 目录 junction（如将另一块盘的分类目录 junction 进库根）会让 canonicalize 指向目标卷；
    // 仅在词法归属库根且目标自身非符号链接时放行，阻断单文件 symlink 逃逸。
    if lexical_ok
        && let Ok(sym_meta) = std::fs::symlink_metadata(target)
        && !sym_meta.file_type().is_symlink()
    {
        return true;
    }

    false
}

pub fn sniff_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return "image/png";
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return "image/jpeg";
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp";
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return "image/gif";
    }
    if bytes.starts_with(b"BM") {
        return "image/bmp";
    }
    "application/octet-stream"
}

fn build_response(status: StatusCode, mime: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, mime)
        .header(CACHE_CONTROL, "public, max-age=300")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn not_found() -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header(CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn bad_request() -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::BAD_REQUEST)
        .header(CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn resolve_route_file(route: CoverRoute) -> Option<PathBuf> {
    match route {
        CoverRoute::ItemCover(item_id) => {
            let config = engine::config::load_config();
            let root = engine::config::resolve_download_root(&config, None)?.path;
            if !root.is_dir() {
                return None;
            }
            let mut client = engine::daemon::DaemonClient::connect_or_spawn().ok()?;
            let item_dir = client.vault_resolve_item_path(&root, &item_id).ok()??;
            let cover_path = item_dir.join(engine::audit::COVER_FILENAME);
            if !validate_path_in_root(&cover_path, &root) || !cover_path.is_file() {
                return None;
            }
            Some(cover_path)
        }
        CoverRoute::PreviewImage {
            fingerprint,
            filename,
        } => {
            let cache_root = engine::config::preview_cache_dir()?;
            if !cache_root.is_dir() {
                return None;
            }
            let target = cache_root.join(&fingerprint).join(&filename);
            if !validate_path_in_root(&target, &cache_root) || !target.is_file() {
                return None;
            }
            Some(target)
        }
    }
}

pub fn handle_protocol<R: tauri::Runtime>(
    _ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let host = request.uri().host().map(str::to_string);
    let path = request.uri().path().to_string();
    let Some(route) = parse_cover_route(host.as_deref(), &path) else {
        responder.respond(bad_request());
        return;
    };

    tauri::async_runtime::spawn_blocking(move || {
        let Some(file_path) = resolve_route_file(route) else {
            responder.respond(not_found());
            return;
        };
        match std::fs::read(&file_path) {
            Ok(bytes) if !bytes.is_empty() => {
                let mime = sniff_image_mime(&bytes);
                responder.respond(build_response(StatusCode::OK, mime, bytes));
            }
            _ => responder.respond(not_found()),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_parsing_supports_windows_and_unix_origins() {
        assert_eq!(
            parse_cover_route(Some("booth-vault-toolhub-cover.localhost"), "/7437723"),
            Some(CoverRoute::ItemCover("7437723".to_string()))
        );
        assert_eq!(
            parse_cover_route(Some("localhost"), "/7437723"),
            Some(CoverRoute::ItemCover("7437723".to_string()))
        );
        assert_eq!(
            parse_cover_route(Some("7437723"), ""),
            Some(CoverRoute::ItemCover("7437723".to_string()))
        );
        assert_eq!(
            parse_cover_route(
                Some("booth-vault-toolhub-cover.localhost"),
                "/preview/0123456789abcdef/abc123.png"
            ),
            Some(CoverRoute::PreviewImage {
                fingerprint: "0123456789abcdef".to_string(),
                filename: "abc123.png".to_string(),
            })
        );
        assert_eq!(
            parse_cover_route(Some("preview"), "/0123456789abcdef/k_deadbeef.webp"),
            Some(CoverRoute::PreviewImage {
                fingerprint: "0123456789abcdef".to_string(),
                filename: "k_deadbeef.webp".to_string(),
            })
        );
    }

    #[test]
    fn route_parsing_rejects_traversal_and_invalid_ids() {
        assert_eq!(parse_cover_route(Some("localhost"), "/../secret"), None);
        assert_eq!(
            parse_cover_route(Some("localhost"), "/preview/../etc/passwd"),
            None
        );
        assert_eq!(
            parse_cover_route(Some("localhost"), "/preview/abc/..%2fsecret.png"),
            None
        );
        assert_eq!(parse_cover_route(Some("localhost"), "/7437723/extra"), None);
        assert_eq!(parse_cover_route(Some("localhost"), "/"), None);
        assert_eq!(parse_cover_route(Some("localhost"), "/id\0bad"), None);
        assert_eq!(parse_cover_route(Some("localhost"), "/a\\b"), None);
    }

    #[test]
    fn sniff_mime_handles_common_image_formats() {
        assert_eq!(sniff_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0]), "image/jpeg");
        assert_eq!(
            sniff_image_mime(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]),
            "image/png"
        );
        assert_eq!(sniff_image_mime(b"RIFF\x00\x00\x00\x00WEBP"), "image/webp");
        assert_eq!(sniff_image_mime(b"GIF89a"), "image/gif");
    }

    #[test]
    fn validate_path_in_root_allows_inside_and_rejects_escape() {
        let base = std::env::temp_dir().join(format!("bvt-cover-proto-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root = base.join("vault");
        let item_dir = root.join("3D衣装").join("7437723_Test");
        let outside = base.join("outside.jpg");
        std::fs::create_dir_all(&item_dir).unwrap();
        let cover = item_dir.join("cover.jpg");
        std::fs::write(&cover, [0xFF, 0xD8, 0xFF]).unwrap();
        std::fs::write(&outside, [0xFF, 0xD8, 0xFF]).unwrap();

        assert!(validate_path_in_root(&cover, &root));
        assert!(!validate_path_in_root(&outside, &root));
        assert!(!validate_path_in_root(
            &root.join("..").join("outside.jpg"),
            &root
        ));

        let _ = std::fs::remove_dir_all(&base);
    }
}
