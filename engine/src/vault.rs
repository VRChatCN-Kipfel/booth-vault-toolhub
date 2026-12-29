//! 本地侧车元数据索引、用户覆写、合集与多维排序（`vault.redb`）。
//!
//! 权威性与安全契约：
//! - `vault.redb` 仅落盘在用户配置目录，绝不写入 BOOTH 库目录；
//! - 打开失败绝不自动删除、改名或重建（防止丢失用户覆写与合集）；
//! - 写事务按批提交（每批 ≤ 200 条），`upsert` 合并绝不覆盖已有远程字段、`added_at` 或 `UserOverrides`；
//! - 磁盘遍历复用 `audit::walk_library_dirs` 与 `audit::root_key_of`，结果集必须与 `audit::scan_library` 一致。

use std::cmp::{Ordering, Reverse};
use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::time::{SystemTime, UNIX_EPOCH};

use redb::{
    CompactionError, Database, DatabaseError, ReadableDatabase, ReadableTable,
    ReadableTableMetadata, StorageError, TableDefinition, TableError,
};
use serde::{Deserialize, Serialize};

use crate::audit::{
    COVER_FILENAME, DESKTOP_INI, FOLDER_ICO, folder_icon_present, ini_required, read_ini_text,
    root_key_of, walk_library_dirs,
};
use crate::clean::extract_version_tag;
use crate::fetch::{ItemJson, parse_published_at};
use crate::norm::norm_query;
use crate::organize::{is_sidecar_name, latest_version_tag};
use crate::search::unescape_html;
use crate::version::ver_gt;

pub const ADDED_AT_BOOTH_TXT: u8 = 0;
pub const ADDED_AT_DIR_MTIME: u8 = 1;
pub const ADDED_AT_MIGRATION: u8 = 2;

pub const META_SOURCE_DIR_NAME: u8 = 0;
pub const META_SOURCE_BOOTH_TXT: u8 = 1;
pub const META_SOURCE_BOOTH_JSON: u8 = 2;

pub const CURRENT_SOURCE_VERSION: u32 = 1;
pub const DEFAULT_EXCERPT_MAX_CHARS: usize = 320;

const VAULT_CACHE_BYTES: usize = 64 * 1024 * 1024;
const UPSERT_BATCH_SIZE: usize = 200;
const BACKUP_FORMAT_VERSION: u32 = 1;

// 表名带 schema 版本号：redb 校验键值类型元数据，若更改值类型须换表名并迁移。
const ITEMS_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("vault_items_v1");
const OVERRIDES_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("vault_overrides_v1");
const LISTS_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("vault_lists_v1");

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct ItemMeta {
    pub root_key: String,
    pub item_id: String,
    pub dir_rel: String,
    pub category_dir: String,
    pub title: String,
    pub shop_name: String,
    pub shop_avatar_url: Option<String>,
    pub shop_avatar_local: Option<String>,
    pub category_official: Option<String>,
    pub sub_category_official: Option<String>,
    pub is_adult: Option<bool>,
    pub tags: Vec<String>,
    pub description_excerpt: Option<String>,
    pub published_at: Option<String>,
    pub added_at: u64,
    pub added_at_source: u8,
    pub modified_at: u64,
    pub size_bytes: u64,
    pub archive_exts: Vec<String>,
    pub has_cover: bool,
    pub meta_fetched_at: Option<u64>,
    pub meta_source: u8,
    pub source_version: u32,
    pub missing_three_piece: Vec<String>,
    pub remote_version: Option<String>,
    pub local_version: Option<String>,
    pub missing_free_count: usize,
    pub last_version_check_at: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct UserOverrides {
    pub category: Option<String>,
    pub sub_category: Option<String>,
    pub is_adult: Option<bool>,
    pub added_tags: Vec<String>,
    pub removed_tags: Vec<String>,
    pub note: Option<String>,
}

impl UserOverrides {
    pub fn is_empty(&self) -> bool {
        self.category.is_none()
            && self.sub_category.is_none()
            && self.is_adult.is_none()
            && self.added_tags.is_empty()
            && self.removed_tags.is_empty()
            && self.note.is_none()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EffectiveItem {
    pub meta: ItemMeta,
    #[serde(default)]
    pub overrides: Option<UserOverrides>,
}

impl EffectiveItem {
    pub fn effective_category(&self) -> String {
        self.overrides
            .as_ref()
            .and_then(|o| o.category.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                self.meta
                    .category_official
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .map(str::to_string)
            .unwrap_or_else(|| self.meta.category_dir.clone())
    }

    pub fn effective_sub_category(&self) -> Option<String> {
        self.overrides
            .as_ref()
            .and_then(|o| o.sub_category.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                self.meta
                    .sub_category_official
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .map(str::to_string)
    }

    pub fn effective_is_adult(&self) -> Option<bool> {
        self.overrides
            .as_ref()
            .and_then(|o| o.is_adult)
            .or(self.meta.is_adult)
    }

    pub fn effective_tags(&self) -> Vec<String> {
        let removed: HashSet<&str> = self
            .overrides
            .as_ref()
            .map(|o| {
                o.removed_tags
                    .iter()
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();

        let mut seen: HashSet<String> = HashSet::new();
        let mut out = Vec::new();
        for tag in &self.meta.tags {
            let t = tag.trim();
            if t.is_empty() || removed.contains(t) {
                continue;
            }
            if seen.insert(t.to_string()) {
                out.push(t.to_string());
            }
        }
        if let Some(ov) = &self.overrides {
            for tag in &ov.added_tags {
                let t = tag.trim();
                if t.is_empty() {
                    continue;
                }
                if seen.insert(t.to_string()) {
                    out.push(t.to_string());
                }
            }
        }
        out
    }

    pub fn is_missing_three_piece(&self) -> bool {
        !self.meta.missing_three_piece.is_empty()
    }

    pub fn is_outdated(&self) -> bool {
        if self.meta.missing_free_count > 0 {
            return true;
        }
        match (
            self.meta.remote_version.as_deref(),
            self.meta.local_version.as_deref(),
        ) {
            (Some(remote), Some(local)) => ver_gt(remote, local),
            _ => false,
        }
    }

    pub fn abs_path(&self, root: &Path) -> PathBuf {
        let mut path = root.to_path_buf();
        for seg in self.meta.dir_rel.split('/').filter(|s| !s.is_empty()) {
            path.push(seg);
        }
        path
    }
}

impl crate::query::QueryableItem for EffectiveItem {
    fn item_id(&self) -> &str {
        &self.meta.item_id
    }

    fn title(&self) -> &str {
        &self.meta.title
    }

    fn shop_name(&self) -> &str {
        &self.meta.shop_name
    }

    fn category_dir(&self) -> &str {
        &self.meta.category_dir
    }

    fn category_official(&self) -> Option<&str> {
        self.meta.category_official.as_deref()
    }

    fn category_override(&self) -> Option<&str> {
        self.overrides
            .as_ref()
            .and_then(|o| o.category.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    fn sub_category_official(&self) -> Option<&str> {
        self.meta.sub_category_official.as_deref()
    }

    fn sub_category_override(&self) -> Option<&str> {
        self.overrides
            .as_ref()
            .and_then(|o| o.sub_category.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    fn effective_tags(&self) -> Vec<String> {
        EffectiveItem::effective_tags(self)
    }

    fn description_excerpt(&self) -> Option<&str> {
        self.meta.description_excerpt.as_deref()
    }

    fn effective_is_adult(&self) -> Option<bool> {
        EffectiveItem::effective_is_adult(self)
    }

    fn archive_exts(&self) -> &[String] {
        &self.meta.archive_exts
    }

    fn is_missing_three_piece(&self) -> bool {
        EffectiveItem::is_missing_three_piece(self)
    }

    fn is_unindexed(&self) -> bool {
        self.meta.meta_fetched_at.is_none()
    }

    fn is_outdated(&self) -> bool {
        EffectiveItem::is_outdated(self)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ListKind {
    Manual {
        #[serde(default)]
        item_ids: Vec<String>,
    },
    Smart {
        query: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VaultList {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub kind: ListKind,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub updated_at: u64,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SortOrder {
    #[default]
    AddedDesc,
    AddedAsc,
    ModifiedDesc,
    ModifiedAsc,
    NameAsc,
    NameDesc,
    ShopAsc,
    ShopDesc,
    PublishedDesc,
    PublishedAsc,
    IdDesc,
    IdAsc,
    SizeDesc,
    SizeAsc,
}

impl FromStr for SortOrder {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "added_desc" => Ok(Self::AddedDesc),
            "added_asc" => Ok(Self::AddedAsc),
            "modified_desc" => Ok(Self::ModifiedDesc),
            "modified_asc" => Ok(Self::ModifiedAsc),
            "name_asc" => Ok(Self::NameAsc),
            "name_desc" => Ok(Self::NameDesc),
            "shop_asc" => Ok(Self::ShopAsc),
            "shop_desc" => Ok(Self::ShopDesc),
            "published_desc" => Ok(Self::PublishedDesc),
            "published_asc" => Ok(Self::PublishedAsc),
            "id_desc" => Ok(Self::IdDesc),
            "id_asc" => Ok(Self::IdAsc),
            "size_desc" => Ok(Self::SizeDesc),
            "size_asc" => Ok(Self::SizeAsc),
            other => Err(match crate::i18n::current_locale() {
                crate::i18n::Locale::ZhCn => format!("未知排序方式: {other}"),
                crate::i18n::Locale::Ja => format!("不明な並び順: {other}"),
                crate::i18n::Locale::En => format!("Unknown sort order: {other}"),
            }),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
enum IdSortKey {
    Numeric(u64, String),
    Text(String),
}

fn id_sort_key(id: &str) -> IdSortKey {
    match id.parse::<u64>() {
        Ok(n) => IdSortKey::Numeric(n, id.to_string()),
        Err(_) => IdSortKey::Text(id.to_string()),
    }
}

fn cmp_id(a: &str, b: &str) -> Ordering {
    match (a.parse::<u64>(), b.parse::<u64>()) {
        (Ok(x), Ok(y)) => x.cmp(&y).then_with(|| a.cmp(b)),
        (Ok(_), Err(_)) => Ordering::Less,
        (Err(_), Ok(_)) => Ordering::Greater,
        (Err(_), Err(_)) => a.cmp(b),
    }
}

pub fn sort_items(items: &mut [EffectiveItem], order: SortOrder) {
    match order {
        SortOrder::AddedDesc => items.sort_by(|a, b| {
            b.meta
                .added_at
                .cmp(&a.meta.added_at)
                .then_with(|| cmp_id(&a.meta.item_id, &b.meta.item_id))
        }),
        SortOrder::AddedAsc => items.sort_by(|a, b| {
            a.meta
                .added_at
                .cmp(&b.meta.added_at)
                .then_with(|| cmp_id(&a.meta.item_id, &b.meta.item_id))
        }),
        SortOrder::ModifiedDesc => items.sort_by(|a, b| {
            b.meta
                .modified_at
                .cmp(&a.meta.modified_at)
                .then_with(|| cmp_id(&a.meta.item_id, &b.meta.item_id))
        }),
        SortOrder::ModifiedAsc => items.sort_by(|a, b| {
            a.meta
                .modified_at
                .cmp(&b.meta.modified_at)
                .then_with(|| cmp_id(&a.meta.item_id, &b.meta.item_id))
        }),
        SortOrder::NameAsc => items.sort_by_cached_key(|it| {
            (
                norm_query(&it.meta.title),
                it.meta.title.clone(),
                id_sort_key(&it.meta.item_id),
            )
        }),
        SortOrder::NameDesc => items.sort_by_cached_key(|it| {
            (
                Reverse(norm_query(&it.meta.title)),
                Reverse(it.meta.title.clone()),
                id_sort_key(&it.meta.item_id),
            )
        }),
        SortOrder::ShopAsc => items.sort_by_cached_key(|it| {
            (
                norm_query(&it.meta.shop_name),
                it.meta.shop_name.clone(),
                id_sort_key(&it.meta.item_id),
            )
        }),
        SortOrder::ShopDesc => items.sort_by_cached_key(|it| {
            (
                Reverse(norm_query(&it.meta.shop_name)),
                Reverse(it.meta.shop_name.clone()),
                id_sort_key(&it.meta.item_id),
            )
        }),
        SortOrder::PublishedDesc => items.sort_by_cached_key(|it| {
            let ts = parse_published_at(it.meta.published_at.as_deref());
            (
                ts.is_none(),
                Reverse(ts.unwrap_or(i64::MIN)),
                id_sort_key(&it.meta.item_id),
            )
        }),
        SortOrder::PublishedAsc => items.sort_by_cached_key(|it| {
            let ts = parse_published_at(it.meta.published_at.as_deref());
            (
                ts.is_none(),
                ts.unwrap_or(i64::MAX),
                id_sort_key(&it.meta.item_id),
            )
        }),
        SortOrder::IdDesc => items.sort_by(|a, b| cmp_id(&b.meta.item_id, &a.meta.item_id)),
        SortOrder::IdAsc => items.sort_by(|a, b| cmp_id(&a.meta.item_id, &b.meta.item_id)),
        SortOrder::SizeDesc => items.sort_by(|a, b| {
            b.meta
                .size_bytes
                .cmp(&a.meta.size_bytes)
                .then_with(|| cmp_id(&a.meta.item_id, &b.meta.item_id))
        }),
        SortOrder::SizeAsc => items.sort_by(|a, b| {
            a.meta
                .size_bytes
                .cmp(&b.meta.size_bytes)
                .then_with(|| cmp_id(&a.meta.item_id, &b.meta.item_id))
        }),
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct BoothTxtMeta {
    pub title: Option<String>,
    pub shop_name: Option<String>,
    pub description_excerpt: Option<String>,
}

pub fn strip_html_to_excerpt(raw: &str, max_chars: usize) -> String {
    if max_chars == 0 || raw.is_empty() {
        return String::new();
    }
    let stripped = strip_html_tags(raw);
    let unescaped = unescape_html(&stripped).replace("&apos;", "'");
    let collapsed = unescaped.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max_chars {
        collapsed
    } else {
        collapsed
            .chars()
            .take(max_chars)
            .collect::<String>()
            .trim_end()
            .to_string()
    }
}

fn strip_html_tags(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if bytes[i] == b'<' {
            if bytes[i..].starts_with(b"<!--") {
                if let Some(rel_end) = find_bytes(&bytes[i + 4..], b"-->") {
                    i = i + 4 + rel_end + 3;
                } else {
                    break;
                }
                out.push(' ');
                continue;
            }
            if let Some(skip_to) =
                skip_raw_block(bytes, i, b"script").or_else(|| skip_raw_block(bytes, i, b"style"))
            {
                i = skip_to;
                out.push(' ');
                continue;
            }
            if i + 1 < len
                && (bytes[i + 1].is_ascii_alphabetic()
                    || bytes[i + 1] == b'/'
                    || bytes[i + 1] == b'!')
                && let Some(end) = find_tag_end(bytes, i + 1)
            {
                let tag_body = &input[i + 1..end];
                if is_block_tag(tag_body) {
                    out.push(' ');
                }
                i = end + 1;
                continue;
            }
        }
        let Some(ch) = input[i..].chars().next() else {
            break;
        };
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn find_tag_end(bytes: &[u8], mut i: usize) -> Option<usize> {
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        match quote {
            Some(q) if b == q => quote = None,
            Some(_) => {}
            None if b == b'"' || b == b'\'' => quote = Some(b),
            None if b == b'>' => return Some(i),
            None => {}
        }
        i += 1;
    }
    None
}

fn skip_raw_block(bytes: &[u8], start: usize, tag: &[u8]) -> Option<usize> {
    let after_lt = start + 1;
    if after_lt + tag.len() > bytes.len() {
        return None;
    }
    if !bytes[after_lt..after_lt + tag.len()].eq_ignore_ascii_case(tag) {
        return None;
    }
    let delim = *bytes.get(after_lt + tag.len())?;
    if !(delim == b'>' || delim == b'/' || delim.is_ascii_whitespace()) {
        return None;
    }
    let open_end = find_tag_end(bytes, after_lt + tag.len())?;
    if open_end > start + 1 && bytes[open_end - 1] == b'/' {
        return Some(open_end + 1);
    }
    let mut j = open_end + 1;
    while j + 2 + tag.len() < bytes.len() {
        if bytes[j] == b'<'
            && bytes[j + 1] == b'/'
            && bytes[j + 2..j + 2 + tag.len()].eq_ignore_ascii_case(tag)
        {
            let mut k = j + 2 + tag.len();
            while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < bytes.len() && bytes[k] == b'>' {
                return Some(k + 1);
            }
        }
        j += 1;
    }
    Some(bytes.len())
}

fn is_block_tag(tag_body: &str) -> bool {
    let trimmed = tag_body.trim_start().trim_start_matches('/').trim_start();
    let name: String = trimmed
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    matches!(
        name.as_str(),
        "br" | "p"
            | "div"
            | "li"
            | "ul"
            | "ol"
            | "tr"
            | "td"
            | "th"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "blockquote"
            | "pre"
            | "hr"
            | "section"
            | "article"
            | "header"
            | "footer"
    )
}

pub fn parse_booth_txt(text: &str) -> BoothTxtMeta {
    let cleaned = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    let lines: Vec<&str> = cleaned.lines().collect();
    let Some(first_non_empty) = lines.iter().position(|l| !l.trim().is_empty()) else {
        return BoothTxtMeta::default();
    };

    let header_end = lines[first_non_empty..]
        .iter()
        .position(|l| l.trim().is_empty())
        .map(|rel| first_non_empty + rel)
        .unwrap_or(lines.len());
    let header = &lines[first_non_empty..header_end];

    let mut has_anchor = false;
    let mut title: Option<String> = None;
    let mut shop_name: Option<String> = None;

    for (idx, raw_line) in header.iter().enumerate() {
        let line = raw_line.trim();
        if let Some(val) = strip_key_prefix(line, &["id"]) {
            if !val.is_empty() && val.chars().all(|c| c.is_ascii_digit()) {
                has_anchor = true;
            }
            continue;
        }
        if let Some(val) = strip_key_prefix(line, &["店铺", "店舗", "shop"]) {
            has_anchor = true;
            if !val.is_empty() {
                shop_name = Some(val.to_string());
            }
            continue;
        }
        if is_booth_url_line(line) {
            has_anchor = true;
            continue;
        }
        if idx == 0 && !line.is_empty() {
            title = Some(line.to_string());
        }
    }

    if !has_anchor {
        return BoothTxtMeta::default();
    }

    let description_excerpt = if header_end < lines.len() {
        let body = lines[header_end + 1..].join("\n");
        let excerpt = strip_html_to_excerpt(&body, DEFAULT_EXCERPT_MAX_CHARS);
        (!excerpt.is_empty()).then_some(excerpt)
    } else {
        None
    };

    BoothTxtMeta {
        title,
        shop_name,
        description_excerpt,
    }
}

fn strip_key_prefix<'a>(line: &'a str, keys: &[&str]) -> Option<&'a str> {
    let (lhs, rhs) = line.split_once(':').or_else(|| line.split_once('：'))?;
    let key = lhs.trim();
    if keys.iter().any(|k| key.eq_ignore_ascii_case(k)) {
        Some(rhs.trim())
    } else {
        None
    }
}

fn is_booth_url_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    (lower.starts_with("https://") || lower.starts_with("http://")) && lower.contains("booth.pm")
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn metadata_mtime_secs(meta: &std::fs::Metadata) -> Option<u64> {
    meta.modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_secs())
}

fn path_to_slash(path: &Path) -> String {
    let s = path.to_string_lossy().replace('\\', "/");
    s.trim_matches('/').to_string()
}

pub fn scan_item_dir_offline(
    root: &Path,
    root_key: &str,
    cat_path: &Path,
    dir_name: &str,
    item_id: &str,
    dir_title: &str,
) -> Result<ItemMeta, String> {
    let item_dir = cat_path.join(dir_name);
    let rd = std::fs::read_dir(&item_dir)
        .map_err(|e| format!("读取商品目录失败 {}: {e}", item_dir.display()))?;

    let mut size_bytes: u64 = 0;
    let mut exts: BTreeSet<String> = BTreeSet::new();
    let mut version_tags: Vec<String> = Vec::new();
    let mut has_cover = false;
    let mut has_desktop_ini = false;
    let mut has_folder_ico = false;
    let mut booth_txt_path: Option<PathBuf> = None;
    let mut booth_txt_mtime: Option<u64> = None;

    for entry in rd.filter_map(Result::ok) {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let meta = if ft.is_symlink() {
            match std::fs::metadata(entry.path()) {
                Ok(m) => m,
                Err(_) => continue,
            }
        } else {
            match entry.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            }
        };
        if !meta.is_file() {
            continue;
        }
        let Some(fname) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };

        if fname.eq_ignore_ascii_case(COVER_FILENAME) {
            has_cover = true;
            continue;
        }
        if fname.eq_ignore_ascii_case(DESKTOP_INI) {
            has_desktop_ini = true;
            continue;
        }
        if fname.eq_ignore_ascii_case(FOLDER_ICO) {
            has_folder_ico = true;
            continue;
        }
        if fname.eq_ignore_ascii_case("booth.txt") {
            booth_txt_mtime = metadata_mtime_secs(&meta);
            booth_txt_path = Some(entry.path());
            continue;
        }
        if is_sidecar_name(&fname) {
            continue;
        }

        size_bytes = size_bytes.saturating_add(meta.len());
        if let Some(ext) = Path::new(&fname)
            .extension()
            .and_then(|e| e.to_str())
            .filter(|e| !e.is_empty())
        {
            exts.insert(ext.to_ascii_lowercase());
        }
        let tag = extract_version_tag(&fname);
        if !tag.is_empty() {
            version_tags.push(tag);
        }
    }

    let has_icon = has_folder_ico || folder_icon_present(&item_dir);
    let mut missing_three_piece = Vec::new();
    if !has_cover {
        missing_three_piece.push("封面".to_string());
    }
    if !has_icon {
        missing_three_piece.push("图标".to_string());
    }
    if ini_required() && !has_desktop_ini {
        missing_three_piece.push("ini".to_string());
    }

    let booth_meta = booth_txt_path
        .as_deref()
        .map(read_ini_text)
        .map(|s| parse_booth_txt(&s))
        .unwrap_or_default();

    let has_booth_meta = booth_meta.title.is_some()
        || booth_meta.shop_name.is_some()
        || booth_meta.description_excerpt.is_some();

    let title = booth_meta
        .title
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| dir_title.to_string());
    let shop_name = booth_meta.shop_name.unwrap_or_default();
    let description_excerpt = booth_meta.description_excerpt;
    let meta_source = if has_booth_meta {
        META_SOURCE_BOOTH_TXT
    } else {
        META_SOURCE_DIR_NAME
    };

    let dir_mtime = std::fs::metadata(&item_dir)
        .ok()
        .and_then(|m| metadata_mtime_secs(&m));
    let (added_at, added_at_source) = match (booth_txt_mtime, dir_mtime) {
        (Some(t), _) => (t, ADDED_AT_BOOTH_TXT),
        (None, Some(t)) => (t, ADDED_AT_DIR_MTIME),
        (None, None) => (now_secs(), ADDED_AT_MIGRATION),
    };
    let modified_at = dir_mtime.unwrap_or(added_at);

    let category_dir = cat_path
        .strip_prefix(root)
        .map(path_to_slash)
        .unwrap_or_else(|_| path_to_slash(cat_path));
    let dir_rel = if category_dir.is_empty() {
        dir_name.to_string()
    } else {
        format!("{category_dir}/{dir_name}")
    };

    let latest_ver = latest_version_tag(version_tags);
    let local_version = (!latest_ver.is_empty()).then_some(latest_ver);

    Ok(ItemMeta {
        root_key: root_key.to_string(),
        item_id: item_id.to_string(),
        dir_rel,
        category_dir,
        title,
        shop_name,
        shop_avatar_url: None,
        shop_avatar_local: None,
        category_official: None,
        sub_category_official: None,
        is_adult: None,
        tags: Vec::new(),
        description_excerpt,
        published_at: None,
        added_at,
        added_at_source,
        modified_at,
        size_bytes,
        archive_exts: exts.into_iter().collect(),
        has_cover,
        meta_fetched_at: None,
        meta_source,
        source_version: CURRENT_SOURCE_VERSION,
        missing_three_piece,
        remote_version: None,
        local_version,
        missing_free_count: 0,
        last_version_check_at: None,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VaultMigrationFailure {
    pub item_id: String,
    pub dir_rel: String,
    pub error: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct MigrationBatchReport {
    pub scanned_total: usize,
    pub migrated: usize,
    pub remaining: usize,
    pub failures: Vec<VaultMigrationFailure>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct VaultStats {
    pub item_count: usize,
    pub override_count: usize,
    pub list_count: usize,
    pub unindexed_count: usize,
    pub db_bytes: u64,
}

#[derive(Debug, Serialize, Deserialize)]
struct BackupOverrideEntry {
    root_key: String,
    item_id: String,
    overrides: UserOverrides,
}

#[derive(Debug, Serialize, Deserialize)]
struct VaultBackupPayload {
    format_version: u32,
    exported_at: u64,
    #[serde(default)]
    overrides: Vec<BackupOverrideEntry>,
    #[serde(default)]
    lists: Vec<VaultList>,
}

#[derive(Deserialize)]
struct DirRelOnly {
    dir_rel: String,
}

#[derive(Deserialize)]
struct FetchStampOnly {
    #[serde(default)]
    meta_fetched_at: Option<u64>,
}

fn item_key(root_key: &str, item_id: &str) -> String {
    format!("{root_key}\x1f{item_id}")
}

fn split_item_key(key: &str) -> Option<(&str, &str)> {
    key.split_once('\x1f')
}

fn root_key_range(root_key: &str) -> (String, String) {
    (format!("{root_key}\x1f"), format!("{root_key}\x20"))
}

fn panic_payload_message(payload: Box<dyn std::any::Any + Send>) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "未知 panic".to_string()
    }
}

fn merge_item_meta(existing: &ItemMeta, incoming: &ItemMeta) -> ItemMeta {
    let keep_existing_text = existing.meta_source > incoming.meta_source;

    let title = if keep_existing_text && !existing.title.trim().is_empty() {
        existing.title.clone()
    } else if !incoming.title.trim().is_empty() {
        incoming.title.clone()
    } else {
        existing.title.clone()
    };

    let shop_name = if keep_existing_text && !existing.shop_name.trim().is_empty() {
        existing.shop_name.clone()
    } else if !incoming.shop_name.trim().is_empty() {
        incoming.shop_name.clone()
    } else {
        existing.shop_name.clone()
    };

    let description_excerpt = if keep_existing_text
        && existing
            .description_excerpt
            .as_deref()
            .is_some_and(|s| !s.is_empty())
    {
        existing.description_excerpt.clone()
    } else {
        incoming
            .description_excerpt
            .clone()
            .filter(|s| !s.is_empty())
            .or_else(|| existing.description_excerpt.clone())
    };

    let (added_at, added_at_source) = if existing.added_at > 0 {
        (existing.added_at, existing.added_at_source)
    } else {
        (incoming.added_at, incoming.added_at_source)
    };

    let (missing_free_count, last_version_check_at) = if incoming.last_version_check_at.is_some() {
        (incoming.missing_free_count, incoming.last_version_check_at)
    } else {
        (existing.missing_free_count, existing.last_version_check_at)
    };

    ItemMeta {
        root_key: incoming.root_key.clone(),
        item_id: incoming.item_id.clone(),
        dir_rel: incoming.dir_rel.clone(),
        category_dir: incoming.category_dir.clone(),
        title,
        shop_name,
        shop_avatar_url: incoming
            .shop_avatar_url
            .clone()
            .filter(|s| !s.is_empty())
            .or_else(|| existing.shop_avatar_url.clone()),
        shop_avatar_local: incoming
            .shop_avatar_local
            .clone()
            .filter(|s| !s.is_empty())
            .or_else(|| existing.shop_avatar_local.clone()),
        category_official: incoming
            .category_official
            .clone()
            .filter(|s| !s.is_empty())
            .or_else(|| existing.category_official.clone()),
        sub_category_official: incoming
            .sub_category_official
            .clone()
            .filter(|s| !s.is_empty())
            .or_else(|| existing.sub_category_official.clone()),
        is_adult: incoming.is_adult.or(existing.is_adult),
        tags: if !incoming.tags.is_empty() {
            incoming.tags.clone()
        } else {
            existing.tags.clone()
        },
        description_excerpt,
        published_at: incoming
            .published_at
            .clone()
            .filter(|s| !s.is_empty())
            .or_else(|| existing.published_at.clone()),
        added_at,
        added_at_source,
        modified_at: incoming.modified_at,
        size_bytes: incoming.size_bytes,
        archive_exts: incoming.archive_exts.clone(),
        has_cover: incoming.has_cover,
        meta_fetched_at: incoming.meta_fetched_at.or(existing.meta_fetched_at),
        meta_source: existing.meta_source.max(incoming.meta_source),
        source_version: existing.source_version.max(incoming.source_version),
        missing_three_piece: incoming.missing_three_piece.clone(),
        remote_version: incoming
            .remote_version
            .clone()
            .filter(|s| !s.is_empty())
            .or_else(|| existing.remote_version.clone()),
        local_version: incoming.local_version.clone(),
        missing_free_count,
        last_version_check_at,
    }
}

pub struct VaultDb {
    db: Database,
    path: PathBuf,
}

impl VaultDb {
    /// 打开或创建 `vault.redb`。
    ///
    /// 失败绝不自动删除、改名或重建：库内保存不可从磁盘恢复的用户覆写与合集；
    /// 打开本身以 `catch_unwind` 隔离，防止被外部改坏的文件导致 daemon 崩溃循环。
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建 vault 目录失败 {}: {e}", parent.display()))?;
        }

        let path_owned = path.to_path_buf();
        let attempt = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            Database::builder()
                .set_cache_size(VAULT_CACHE_BYTES)
                .create(&path_owned)
        }));

        match attempt {
            Ok(Ok(db)) => Ok(Self {
                db,
                path: path_owned,
            }),
            Ok(Err(DatabaseError::DatabaseAlreadyOpen)) => {
                Err(match crate::i18n::current_locale() {
                    crate::i18n::Locale::ZhCn => format!(
                        "vault 数据库已被另一进程占用（并非文件损坏）: {}。请先运行 `booth vault daemon stop` 或结束残留进程后重试。",
                        path.display()
                    ),
                    crate::i18n::Locale::Ja => format!(
                        "vault データベースは別プロセスで使用中です（破損ではありません）: {}。`booth vault daemon stop` を実行するか残存プロセスを終了して再試行してください。",
                        path.display()
                    ),
                    crate::i18n::Locale::En => format!(
                        "Vault database is already open in another process (not corrupt): {}. Run `booth vault daemon stop` or terminate the leftover process and retry.",
                        path.display()
                    ),
                })
            }
            Ok(Err(DatabaseError::Storage(StorageError::Corrupted(detail)))) => {
                Err(match crate::i18n::current_locale() {
                    crate::i18n::Locale::ZhCn => format!(
                        "vault 数据库疑似损坏: {}（{detail}）。未自动删除或重建原文件；请先手动备份，再运行 `booth vault check` 诊断（注意：重建后用户覆写与合集无法从磁盘恢复）。",
                        path.display()
                    ),
                    crate::i18n::Locale::Ja => format!(
                        "vault データベースが破損している可能性があります: {}（{detail}）。元ファイルは自動削除・再作成していません。バックアップ後に `booth vault check` を実行してください（再作成するとユーザー上書き・コレクションは復元できません）。",
                        path.display()
                    ),
                    crate::i18n::Locale::En => format!(
                        "Vault database appears corrupt: {} ({detail}). Original file was not deleted or recreated; back it up manually and run `booth vault check` (rebuilding loses overrides and lists).",
                        path.display()
                    ),
                })
            }
            Ok(Err(e)) => Err(match crate::i18n::current_locale() {
                crate::i18n::Locale::ZhCn => format!(
                    "打开 vault 数据库失败: {}（{e}）。原文件已保持不动，请检查文件权限或磁盘状态，或运行 `booth vault check` 诊断。",
                    path.display()
                ),
                crate::i18n::Locale::Ja => format!(
                    "vault データベースを開けませんでした: {}（{e}）。元ファイルは変更していません。権限・ディスク状態を確認するか `booth vault check` を実行してください。",
                    path.display()
                ),
                crate::i18n::Locale::En => format!(
                    "Failed to open vault database: {} ({e}). Original file was kept untouched; check permissions/disk or run `booth vault check`.",
                    path.display()
                ),
            }),
            Err(panic_payload) => {
                let msg = panic_payload_message(panic_payload);
                Err(match crate::i18n::current_locale() {
                    crate::i18n::Locale::ZhCn => format!(
                        "打开 vault 数据库时发生异常中断（文件可能损坏）: {}（{msg}）。未自动删除或重建原文件；请先备份原文件再诊断。",
                        path.display()
                    ),
                    crate::i18n::Locale::Ja => format!(
                        "vault データベースを開く際に異常終了しました（破損の可能性）: {}（{msg}）。元ファイルは自動削除していません。バックアップ後に診断してください。",
                        path.display()
                    ),
                    crate::i18n::Locale::En => format!(
                        "Unexpected panic while opening vault database (file may be corrupt): {} ({msg}). Original file was kept untouched; back it up before diagnosing.",
                        path.display()
                    ),
                })
            }
        }
    }

    pub fn db_path(&self) -> &Path {
        &self.path
    }

    pub fn check_integrity(&mut self) -> Result<bool, String> {
        let attempt =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.db.check_integrity()));
        match attempt {
            Ok(Ok(clean)) => Ok(clean),
            Ok(Err(DatabaseError::Storage(StorageError::Corrupted(detail)))) => {
                Err(format!("vault 完整性校验确证损坏: {detail}"))
            }
            Ok(Err(e)) => Err(format!("vault 完整性校验失败: {e}")),
            Err(panic_payload) => Err(format!(
                "vault 完整性校验触发异常（确证损坏风险）: {}",
                panic_payload_message(panic_payload)
            )),
        }
    }

    pub fn compact(&mut self) -> Result<bool, String> {
        match self.db.compact() {
            Ok(compacted) => Ok(compacted),
            Err(CompactionError::PersistentSavepointExists)
            | Err(CompactionError::TransactionInProgress) => Err(
                crate::i18n::pick(
                    "vault 库忙（存在进行中的事务或保存点），请稍后重试",
                    "vault データベースがビジーです（進行中のトランザクションあり）。しばらくして再試行してください",
                    "Vault database is busy (transaction or savepoint in progress); try again later",
                )
                .to_string(),
            ),
            Err(e) => Err(format!("vault 压缩失败: {e}")),
        }
    }

    pub fn list_items(&self, root_key: &str) -> Result<Vec<EffectiveItem>, String> {
        let txn = self
            .db
            .begin_read()
            .map_err(|e| format!("vault 开启读事务失败: {e}"))?;
        let items_table = match txn.open_table(ITEMS_TABLE) {
            Ok(t) => t,
            Err(TableError::TableDoesNotExist(_)) => return Ok(Vec::new()),
            Err(e) => return Err(format!("打开 items 表失败: {e}")),
        };
        let overrides_table = match txn.open_table(OVERRIDES_TABLE) {
            Ok(t) => Some(t),
            Err(TableError::TableDoesNotExist(_)) => None,
            Err(e) => return Err(format!("打开 overrides 表失败: {e}")),
        };

        let (start, end) = root_key_range(root_key);
        let range = items_table
            .range(start.as_str()..end.as_str())
            .map_err(|e| format!("读取 items 范围失败: {e}"))?;

        let mut out = Vec::new();
        for entry in range {
            let (k_guard, v_guard) = entry.map_err(|e| format!("遍历 items 失败: {e}"))?;
            let k = k_guard.value();
            if !k.starts_with(&start) {
                continue;
            }
            let meta: ItemMeta = serde_json::from_slice(v_guard.value())
                .map_err(|e| format!("反序列化商品元数据失败 ({k}): {e}"))?;
            let overrides = match &overrides_table {
                Some(ot) => match ot.get(k) {
                    Ok(Some(ov_guard)) => {
                        let ov: UserOverrides = serde_json::from_slice(ov_guard.value())
                            .map_err(|e| format!("反序列化用户覆写失败 ({k}): {e}"))?;
                        (!ov.is_empty()).then_some(ov)
                    }
                    Ok(None) => None,
                    Err(e) => return Err(format!("读取用户覆写失败 ({k}): {e}")),
                },
                None => None,
            };
            out.push(EffectiveItem { meta, overrides });
        }
        Ok(out)
    }

    pub fn get_item(&self, root_key: &str, item_id: &str) -> Result<Option<EffectiveItem>, String> {
        let txn = self
            .db
            .begin_read()
            .map_err(|e| format!("vault 开启读事务失败: {e}"))?;
        let items_table = match txn.open_table(ITEMS_TABLE) {
            Ok(t) => t,
            Err(TableError::TableDoesNotExist(_)) => return Ok(None),
            Err(e) => return Err(format!("打开 items 表失败: {e}")),
        };

        let key = item_key(root_key, item_id);
        let Some(v_guard) = items_table
            .get(key.as_str())
            .map_err(|e| format!("读取商品失败 ({key}): {e}"))?
        else {
            return Ok(None);
        };
        let meta: ItemMeta = serde_json::from_slice(v_guard.value())
            .map_err(|e| format!("反序列化商品元数据失败 ({key}): {e}"))?;

        let overrides = match txn.open_table(OVERRIDES_TABLE) {
            Ok(ot) => match ot.get(key.as_str()) {
                Ok(Some(ov_guard)) => {
                    let ov: UserOverrides = serde_json::from_slice(ov_guard.value())
                        .map_err(|e| format!("反序列化用户覆写失败 ({key}): {e}"))?;
                    (!ov.is_empty()).then_some(ov)
                }
                Ok(None) => None,
                Err(e) => return Err(format!("读取用户覆写失败 ({key}): {e}")),
            },
            Err(TableError::TableDoesNotExist(_)) => None,
            Err(e) => return Err(format!("打开 overrides 表失败: {e}")),
        };

        Ok(Some(EffectiveItem { meta, overrides }))
    }

    pub fn get_item_dir_rel(
        &self,
        root_key: &str,
        item_id: &str,
    ) -> Result<Option<String>, String> {
        let txn = self
            .db
            .begin_read()
            .map_err(|e| format!("vault 开启读事务失败: {e}"))?;
        let items_table = match txn.open_table(ITEMS_TABLE) {
            Ok(t) => t,
            Err(TableError::TableDoesNotExist(_)) => return Ok(None),
            Err(e) => return Err(format!("打开 items 表失败: {e}")),
        };
        let key = item_key(root_key, item_id);
        let Some(v_guard) = items_table
            .get(key.as_str())
            .map_err(|e| format!("读取商品路径失败 ({key}): {e}"))?
        else {
            return Ok(None);
        };
        let parsed: DirRelOnly = serde_json::from_slice(v_guard.value())
            .map_err(|e| format!("反序列化 dir_rel 失败 ({key}): {e}"))?;
        Ok(Some(parsed.dir_rel))
    }

    pub fn upsert_items_batch(&self, items: &[ItemMeta]) -> Result<usize, String> {
        if items.is_empty() {
            return Ok(0);
        }
        let mut written = 0usize;
        for chunk in items.chunks(UPSERT_BATCH_SIZE) {
            let txn = self
                .db
                .begin_write()
                .map_err(|e| format!("vault 开启写事务失败: {e}"))?;
            {
                let mut table = txn
                    .open_table(ITEMS_TABLE)
                    .map_err(|e| format!("打开 items 写表失败: {e}"))?;
                for incoming in chunk {
                    let key = item_key(&incoming.root_key, &incoming.item_id);
                    let existing: Option<ItemMeta> = match table
                        .get(key.as_str())
                        .map_err(|e| format!("读取已有商品失败 ({key}): {e}"))?
                    {
                        Some(g) => serde_json::from_slice(g.value()).ok(),
                        None => None,
                    };
                    let merged = match existing {
                        Some(ref prev) => merge_item_meta(prev, incoming),
                        None => incoming.clone(),
                    };
                    let bytes = serde_json::to_vec(&merged)
                        .map_err(|e| format!("序列化商品元数据失败 ({key}): {e}"))?;
                    table
                        .insert(key.as_str(), bytes.as_slice())
                        .map_err(|e| format!("写入商品元数据失败 ({key}): {e}"))?;
                    written += 1;
                }
            }
            txn.commit()
                .map_err(|e| format!("提交 items 批事务失败: {e}"))?;
        }
        Ok(written)
    }

    pub fn apply_remote_meta(
        &self,
        root_key: &str,
        item_id: &str,
        remote: &ItemJson,
        shop_avatar_local: Option<String>,
    ) -> Result<Option<ItemMeta>, String> {
        let txn = self
            .db
            .begin_write()
            .map_err(|e| format!("vault 开启写事务失败: {e}"))?;
        let key = item_key(root_key, item_id);
        let updated = {
            let mut table = txn
                .open_table(ITEMS_TABLE)
                .map_err(|e| format!("打开 items 写表失败: {e}"))?;
            let existing: Option<ItemMeta> = match table
                .get(key.as_str())
                .map_err(|e| format!("读取商品失败 ({key}): {e}"))?
            {
                Some(g) => Some(
                    serde_json::from_slice(g.value())
                        .map_err(|e| format!("反序列化商品元数据失败 ({key}): {e}"))?,
                ),
                None => None,
            };
            let Some(mut meta) = existing else {
                return Ok(None);
            };

            if !remote.name.trim().is_empty() {
                meta.title = remote.name.trim().to_string();
            }
            let shop = if !remote.shop.name.trim().is_empty() {
                remote.shop.name.trim()
            } else {
                remote.shop.subdomain.trim()
            };
            if !shop.is_empty() {
                meta.shop_name = shop.to_string();
            }
            let avatar_url = remote.shop.thumbnail_url.trim();
            if !avatar_url.is_empty() {
                meta.shop_avatar_url = Some(avatar_url.to_string());
            }
            if let Some(local) = shop_avatar_local.filter(|s| !s.trim().is_empty()) {
                meta.shop_avatar_local = Some(local);
            }

            let parent_name = remote
                .category
                .parent
                .as_ref()
                .map(|p| p.name.trim())
                .filter(|s| !s.is_empty());
            let cat_name = remote.category.name.trim();
            match (parent_name, !cat_name.is_empty()) {
                (Some(parent), true) => {
                    meta.category_official = Some(parent.to_string());
                    meta.sub_category_official = Some(cat_name.to_string());
                }
                (Some(parent), false) => {
                    meta.category_official = Some(parent.to_string());
                    meta.sub_category_official = None;
                }
                (None, true) => {
                    meta.category_official = Some(cat_name.to_string());
                    meta.sub_category_official = None;
                }
                (None, false) => {}
            }

            if remote.is_adult.is_some() {
                meta.is_adult = remote.is_adult;
            }
            let mut seen = HashSet::new();
            meta.tags = remote
                .tags
                .iter()
                .map(|t| t.name.trim())
                .filter(|s| !s.is_empty())
                .filter(|s| seen.insert((*s).to_string()))
                .map(str::to_string)
                .collect();

            let excerpt = strip_html_to_excerpt(&remote.description, DEFAULT_EXCERPT_MAX_CHARS);
            if !excerpt.is_empty() {
                meta.description_excerpt = Some(excerpt);
            }
            if let Some(published) = remote
                .published_at
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                meta.published_at = Some(published.to_string());
            }

            meta.meta_fetched_at = Some(now_secs());
            meta.meta_source = META_SOURCE_BOOTH_JSON;

            let bytes = serde_json::to_vec(&meta)
                .map_err(|e| format!("序列化商品元数据失败 ({key}): {e}"))?;
            table
                .insert(key.as_str(), bytes.as_slice())
                .map_err(|e| format!("写入商品元数据失败 ({key}): {e}"))?;
            meta
        };
        txn.commit()
            .map_err(|e| format!("提交远程元数据事务失败: {e}"))?;
        Ok(Some(updated))
    }

    pub fn update_version_status(
        &self,
        root_key: &str,
        item_id: &str,
        remote_version: Option<String>,
        missing_free_count: usize,
        checked_at: u64,
    ) -> Result<bool, String> {
        let txn = self
            .db
            .begin_write()
            .map_err(|e| format!("vault 开启写事务失败: {e}"))?;
        let key = item_key(root_key, item_id);
        let found = {
            let mut table = txn
                .open_table(ITEMS_TABLE)
                .map_err(|e| format!("打开 items 写表失败: {e}"))?;
            let existing: Option<ItemMeta> = match table
                .get(key.as_str())
                .map_err(|e| format!("读取商品失败 ({key}): {e}"))?
            {
                Some(g) => Some(
                    serde_json::from_slice(g.value())
                        .map_err(|e| format!("反序列化商品元数据失败 ({key}): {e}"))?,
                ),
                None => None,
            };
            let Some(mut meta) = existing else {
                return Ok(false);
            };
            meta.remote_version = remote_version.filter(|s| !s.trim().is_empty());
            meta.missing_free_count = missing_free_count;
            meta.last_version_check_at = Some(checked_at);
            let bytes = serde_json::to_vec(&meta)
                .map_err(|e| format!("序列化版本状态失败 ({key}): {e}"))?;
            table
                .insert(key.as_str(), bytes.as_slice())
                .map_err(|e| format!("写入版本状态失败 ({key}): {e}"))?;
            true
        };
        txn.commit()
            .map_err(|e| format!("提交版本状态事务失败: {e}"))?;
        Ok(found)
    }

    pub fn delete_missing_items(
        &self,
        root_key: &str,
        live_ids: &HashSet<String>,
    ) -> Result<usize, String> {
        let txn = self
            .db
            .begin_write()
            .map_err(|e| format!("vault 开启写事务失败: {e}"))?;
        let removed = {
            let mut table = txn
                .open_table(ITEMS_TABLE)
                .map_err(|e| format!("打开 items 写表失败: {e}"))?;
            let (start, end) = root_key_range(root_key);
            let mut stale_keys = Vec::new();
            {
                let range = table
                    .range(start.as_str()..end.as_str())
                    .map_err(|e| format!("扫描待清理商品失败: {e}"))?;
                for entry in range {
                    let (k_guard, _) = entry.map_err(|e| format!("遍历 items 失败: {e}"))?;
                    let k = k_guard.value();
                    if let Some((rk, id)) = split_item_key(k)
                        && rk == root_key
                        && !live_ids.contains(id)
                    {
                        stale_keys.push(k.to_string());
                    }
                }
            }
            let mut count = 0usize;
            for k in &stale_keys {
                if table
                    .remove(k.as_str())
                    .map_err(|e| format!("删除失效商品失败 ({k}): {e}"))?
                    .is_some()
                {
                    count += 1;
                }
            }
            count
        };
        txn.commit().map_err(|e| format!("提交清理事务失败: {e}"))?;
        Ok(removed)
    }

    pub fn set_overrides(
        &self,
        root_key: &str,
        item_id: &str,
        ov: &UserOverrides,
    ) -> Result<(), String> {
        let txn = self
            .db
            .begin_write()
            .map_err(|e| format!("vault 开启写事务失败: {e}"))?;
        {
            let mut table = txn
                .open_table(OVERRIDES_TABLE)
                .map_err(|e| format!("打开 overrides 写表失败: {e}"))?;
            let key = item_key(root_key, item_id);
            if ov.is_empty() {
                table
                    .remove(key.as_str())
                    .map_err(|e| format!("清除用户覆写失败 ({key}): {e}"))?;
            } else {
                let bytes = serde_json::to_vec(ov)
                    .map_err(|e| format!("序列化用户覆写失败 ({key}): {e}"))?;
                table
                    .insert(key.as_str(), bytes.as_slice())
                    .map_err(|e| format!("写入用户覆写失败 ({key}): {e}"))?;
            }
        }
        txn.commit()
            .map_err(|e| format!("提交用户覆写事务失败: {e}"))?;
        Ok(())
    }

    pub fn list_lists(&self) -> Result<Vec<VaultList>, String> {
        let txn = self
            .db
            .begin_read()
            .map_err(|e| format!("vault 开启读事务失败: {e}"))?;
        let table = match txn.open_table(LISTS_TABLE) {
            Ok(t) => t,
            Err(TableError::TableDoesNotExist(_)) => return Ok(Vec::new()),
            Err(e) => return Err(format!("打开 lists 表失败: {e}")),
        };
        let mut out = Vec::new();
        for entry in table
            .iter()
            .map_err(|e| format!("遍历 lists 表失败: {e}"))?
        {
            let (k_guard, v_guard) = entry.map_err(|e| format!("读取 list 条目失败: {e}"))?;
            let list: VaultList = serde_json::from_slice(v_guard.value())
                .map_err(|e| format!("反序列化合集失败 ({}): {e}", k_guard.value()))?;
            out.push(list);
        }
        out.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(out)
    }

    pub fn upsert_list(&self, list: &VaultList) -> Result<(), String> {
        if list.id.trim().is_empty() {
            return Err(crate::i18n::pick(
                "合集 id 不能为空",
                "コレクション ID は空にできません",
                "List ID cannot be empty",
            )
            .to_string());
        }
        let txn = self
            .db
            .begin_write()
            .map_err(|e| format!("vault 开启写事务失败: {e}"))?;
        {
            let mut table = txn
                .open_table(LISTS_TABLE)
                .map_err(|e| format!("打开 lists 写表失败: {e}"))?;
            let bytes = serde_json::to_vec(list)
                .map_err(|e| format!("序列化合集失败 ({}): {e}", list.id))?;
            table
                .insert(list.id.as_str(), bytes.as_slice())
                .map_err(|e| format!("写入合集失败 ({}): {e}", list.id))?;
        }
        txn.commit().map_err(|e| format!("提交合集事务失败: {e}"))?;
        Ok(())
    }

    pub fn delete_list(&self, list_id: &str) -> Result<bool, String> {
        let txn = self
            .db
            .begin_write()
            .map_err(|e| format!("vault 开启写事务失败: {e}"))?;
        let existed = {
            let mut table = txn
                .open_table(LISTS_TABLE)
                .map_err(|e| format!("打开 lists 写表失败: {e}"))?;
            table
                .remove(list_id)
                .map_err(|e| format!("删除合集失败 ({list_id}): {e}"))?
                .is_some()
        };
        txn.commit()
            .map_err(|e| format!("提交删除合集事务失败: {e}"))?;
        Ok(existed)
    }

    pub fn export_backup(&self) -> Result<serde_json::Value, String> {
        let txn = self
            .db
            .begin_read()
            .map_err(|e| format!("vault 开启读事务失败: {e}"))?;

        let mut overrides = Vec::new();
        match txn.open_table(OVERRIDES_TABLE) {
            Ok(table) => {
                for entry in table
                    .iter()
                    .map_err(|e| format!("遍历 overrides 表失败: {e}"))?
                {
                    let (k_guard, v_guard) =
                        entry.map_err(|e| format!("读取 overrides 条目失败: {e}"))?;
                    let k = k_guard.value();
                    let Some((rk, item_id)) = split_item_key(k) else {
                        continue;
                    };
                    let ov: UserOverrides = serde_json::from_slice(v_guard.value())
                        .map_err(|e| format!("反序列化用户覆写失败 ({k}): {e}"))?;
                    if !ov.is_empty() {
                        overrides.push(BackupOverrideEntry {
                            root_key: rk.to_string(),
                            item_id: item_id.to_string(),
                            overrides: ov,
                        });
                    }
                }
            }
            Err(TableError::TableDoesNotExist(_)) => {}
            Err(e) => return Err(format!("打开 overrides 表失败: {e}")),
        }

        let mut lists = Vec::new();
        match txn.open_table(LISTS_TABLE) {
            Ok(table) => {
                for entry in table
                    .iter()
                    .map_err(|e| format!("遍历 lists 表失败: {e}"))?
                {
                    let (k_guard, v_guard) =
                        entry.map_err(|e| format!("读取 list 条目失败: {e}"))?;
                    let list: VaultList = serde_json::from_slice(v_guard.value())
                        .map_err(|e| format!("反序列化合集失败 ({}): {e}", k_guard.value()))?;
                    lists.push(list);
                }
            }
            Err(TableError::TableDoesNotExist(_)) => {}
            Err(e) => return Err(format!("打开 lists 表失败: {e}")),
        }
        lists.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });

        let payload = VaultBackupPayload {
            format_version: BACKUP_FORMAT_VERSION,
            exported_at: now_secs(),
            overrides,
            lists,
        };
        serde_json::to_value(&payload).map_err(|e| format!("序列化备份 JSON 失败: {e}"))
    }

    pub fn import_backup(&self, val: &serde_json::Value) -> Result<(usize, usize), String> {
        let payload: VaultBackupPayload =
            serde_json::from_value(val.clone()).map_err(|e| format!("备份 JSON 格式非法: {e}"))?;
        if payload.format_version == 0 || payload.format_version > BACKUP_FORMAT_VERSION {
            return Err(format!(
                "不支持的备份格式版本: {}（当前支持 <= {BACKUP_FORMAT_VERSION}）",
                payload.format_version
            ));
        }

        let txn = self
            .db
            .begin_write()
            .map_err(|e| format!("vault 开启写事务失败: {e}"))?;
        let mut ov_count = 0usize;
        let mut list_count = 0usize;
        {
            let mut ov_table = txn
                .open_table(OVERRIDES_TABLE)
                .map_err(|e| format!("打开 overrides 写表失败: {e}"))?;
            for entry in &payload.overrides {
                if entry.item_id.trim().is_empty() || entry.overrides.is_empty() {
                    continue;
                }
                let key = item_key(&entry.root_key, &entry.item_id);
                let bytes = serde_json::to_vec(&entry.overrides)
                    .map_err(|e| format!("序列化用户覆写失败 ({key}): {e}"))?;
                ov_table
                    .insert(key.as_str(), bytes.as_slice())
                    .map_err(|e| format!("导入用户覆写失败 ({key}): {e}"))?;
                ov_count += 1;
            }

            let mut list_table = txn
                .open_table(LISTS_TABLE)
                .map_err(|e| format!("打开 lists 写表失败: {e}"))?;
            for list in &payload.lists {
                if list.id.trim().is_empty() {
                    continue;
                }
                let bytes = serde_json::to_vec(list)
                    .map_err(|e| format!("序列化合集失败 ({}): {e}", list.id))?;
                list_table
                    .insert(list.id.as_str(), bytes.as_slice())
                    .map_err(|e| format!("导入合集失败 ({}): {e}", list.id))?;
                list_count += 1;
            }
        }
        txn.commit()
            .map_err(|e| format!("提交导入备份事务失败: {e}"))?;
        Ok((ov_count, list_count))
    }

    pub fn stats(&self) -> Result<VaultStats, String> {
        let txn = self
            .db
            .begin_read()
            .map_err(|e| format!("vault 开启读事务失败: {e}"))?;

        let mut item_count = 0usize;
        let mut unindexed_count = 0usize;
        match txn.open_table(ITEMS_TABLE) {
            Ok(table) => {
                for entry in table
                    .iter()
                    .map_err(|e| format!("统计 items 表失败: {e}"))?
                {
                    let (_, v_guard) = entry.map_err(|e| format!("读取 items 条目失败: {e}"))?;
                    item_count += 1;
                    let is_unindexed = serde_json::from_slice::<FetchStampOnly>(v_guard.value())
                        .map(|s| s.meta_fetched_at.is_none())
                        .unwrap_or(true);
                    if is_unindexed {
                        unindexed_count += 1;
                    }
                }
            }
            Err(TableError::TableDoesNotExist(_)) => {}
            Err(e) => return Err(format!("打开 items 表失败: {e}")),
        }

        let override_count = match txn.open_table(OVERRIDES_TABLE) {
            Ok(table) => table.len().unwrap_or(0) as usize,
            Err(TableError::TableDoesNotExist(_)) => 0,
            Err(e) => return Err(format!("打开 overrides 表失败: {e}")),
        };

        let list_count = match txn.open_table(LISTS_TABLE) {
            Ok(table) => table.len().unwrap_or(0) as usize,
            Err(TableError::TableDoesNotExist(_)) => 0,
            Err(e) => return Err(format!("打开 lists 表失败: {e}")),
        };

        let db_bytes = std::fs::metadata(&self.path).map(|m| m.len()).unwrap_or(0);
        Ok(VaultStats {
            item_count,
            override_count,
            list_count,
            unindexed_count,
            db_bytes,
        })
    }

    fn existing_item_fingerprints(
        &self,
        root_key: &str,
    ) -> Result<std::collections::HashMap<String, (u64, bool)>, String> {
        let txn = self
            .db
            .begin_read()
            .map_err(|e| format!("vault 开启读事务失败: {e}"))?;
        let table = match txn.open_table(ITEMS_TABLE) {
            Ok(t) => t,
            Err(TableError::TableDoesNotExist(_)) => return Ok(std::collections::HashMap::new()),
            Err(e) => return Err(format!("打开 items 表失败: {e}")),
        };
        let (start, end) = root_key_range(root_key);
        let range = table
            .range(start.as_str()..end.as_str())
            .map_err(|e| format!("扫描已有商品指纹失败: {e}"))?;
        let mut out = std::collections::HashMap::new();
        for entry in range {
            let (k_guard, v_guard) = entry.map_err(|e| format!("遍历 items 失败: {e}"))?;
            if let Some((rk, id)) = split_item_key(k_guard.value())
                && rk == root_key
            {
                let (mtime, dirty) = serde_json::from_slice::<ItemMeta>(v_guard.value())
                    .map(|m| {
                        let dirty = m.archive_exts.iter().any(|e| e == "part");
                        (m.modified_at, dirty)
                    })
                    .unwrap_or((0, true));
                out.insert(id.to_string(), (mtime, dirty));
            }
        }
        Ok(out)
    }
}

pub fn migrate_root_batch(
    db: &VaultDb,
    root: &Path,
    max_items: usize,
    force_rescan: bool,
) -> Result<MigrationBatchReport, String> {
    let root_key = root_key_of(root);
    let walked = walk_library_dirs(root);

    let mut all_entries: Vec<(PathBuf, crate::audit::CachedItem)> = Vec::new();
    for (cat_path, items) in walked {
        for item in items {
            all_entries.push((cat_path.clone(), item));
        }
    }
    let scanned_total = all_entries.len();

    let existing = if force_rescan {
        std::collections::HashMap::new()
    } else {
        db.existing_item_fingerprints(&root_key)?
    };

    let candidates: Vec<(PathBuf, crate::audit::CachedItem)> = if force_rescan {
        all_entries
    } else {
        all_entries
            .into_iter()
            .filter(|(cat_path, it)| {
                let Some(&(stored_mtime, dirty)) = existing.get(&it.id) else {
                    return true;
                };
                if dirty {
                    return true;
                }
                let cur_mtime = std::fs::metadata(cat_path.join(&it.dir))
                    .ok()
                    .and_then(|m| metadata_mtime_secs(&m))
                    .unwrap_or(0);
                cur_mtime > stored_mtime
            })
            .collect()
    };

    let (to_process, remaining) = if max_items > 0 && candidates.len() > max_items {
        let rem = candidates.len() - max_items;
        (&candidates[..max_items], rem)
    } else {
        (&candidates[..], 0)
    };

    let mut batch: Vec<ItemMeta> = Vec::with_capacity(to_process.len());
    let mut failures: Vec<VaultMigrationFailure> = Vec::new();

    for (cat_path, item) in to_process {
        match scan_item_dir_offline(root, &root_key, cat_path, &item.dir, &item.id, &item.name) {
            Ok(meta) => batch.push(meta),
            Err(error) => {
                let cat_rel = cat_path
                    .strip_prefix(root)
                    .map(path_to_slash)
                    .unwrap_or_else(|_| path_to_slash(cat_path));
                let dir_rel = if cat_rel.is_empty() {
                    item.dir.clone()
                } else {
                    format!("{cat_rel}/{}", item.dir)
                };
                failures.push(VaultMigrationFailure {
                    item_id: item.id.clone(),
                    dir_rel,
                    error,
                });
            }
        }
    }

    let migrated = db.upsert_items_batch(&batch)?;
    Ok(MigrationBatchReport {
        scanned_total,
        migrated,
        remaining,
        failures,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::collections::HashMap;

    use crate::audit::scan_library;
    use crate::fetch::{CategoryJson, ParentCategory, ShopJson, TagJson};
    use crate::organize::write_booth_txt;

    fn tmpdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "bvt_vault_{tag}_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_item(id: &str, title: &str) -> EffectiveItem {
        EffectiveItem {
            meta: ItemMeta {
                root_key: "r".to_string(),
                item_id: id.to_string(),
                dir_rel: format!("3D服饰/{id}_{title}"),
                category_dir: "3D服饰".to_string(),
                title: title.to_string(),
                shop_name: String::new(),
                ..Default::default()
            },
            overrides: None,
        }
    }

    #[test]
    fn strip_html_strips_tags_scripts_styles_and_truncates_by_chars() {
        let raw = "<script>alert('bad')</script><style>.x{color:red}</style>\
            <!-- comment --><p>Hello <b>World</b>!</p><br>1 < 2 &amp; &quot;OK&quot; &#12354;";
        assert_eq!(
            strip_html_to_excerpt(raw, 320),
            "Hello World! 1 < 2 & \"OK\" あ"
        );

        let ja = "日本語のテスト文字列です。";
        assert_eq!(strip_html_to_excerpt(ja, 5), "日本語のテ");
        assert_eq!(strip_html_to_excerpt(ja, 0), "");
    }

    #[test]
    fn parse_booth_txt_handles_standard_crlf_and_missing_fields() {
        let standard = "テスト衣装 Ver1.0\nID: 1234567\n店铺: MyShop\nhttps://booth.pm/ja/items/1234567\n\n<p>説明文</p>\n二行目\n";
        let m = parse_booth_txt(standard);
        assert_eq!(m.title.as_deref(), Some("テスト衣装 Ver1.0"));
        assert_eq!(m.shop_name.as_deref(), Some("MyShop"));
        assert_eq!(m.description_excerpt.as_deref(), Some("説明文 二行目"));

        let crlf_bom = "\u{FEFF}CRLF Title\r\nID: 7654321\r\n店铺: Studio: Alpha\r\nhttps://booth.pm/ja/items/7654321\r\n\r\nLine A\r\nLine B\r\n";
        let m2 = parse_booth_txt(crlf_bom);
        assert_eq!(m2.title.as_deref(), Some("CRLF Title"));
        assert_eq!(m2.shop_name.as_deref(), Some("Studio: Alpha"));
        assert_eq!(m2.description_excerpt.as_deref(), Some("Line A Line B"));

        let no_title = "ID: 1111111\n店铺: OnlyShop\nhttps://booth.pm/ja/items/1111111\n";
        let m3 = parse_booth_txt(no_title);
        assert_eq!(m3.title, None);
        assert_eq!(m3.shop_name.as_deref(), Some("OnlyShop"));
        assert_eq!(m3.description_excerpt, None);

        let no_shop = "OnlyTitle\nID: 2222222\nhttps://booth.pm/ja/items/2222222\n\nBody text\n";
        let m4 = parse_booth_txt(no_shop);
        assert_eq!(m4.title.as_deref(), Some("OnlyTitle"));
        assert_eq!(m4.shop_name, None);
        assert_eq!(m4.description_excerpt.as_deref(), Some("Body text"));

        let ambiguous = "Random note without booth headers\nJust another line\n";
        assert_eq!(parse_booth_txt(ambiguous), BoothTxtMeta::default());
    }

    #[test]
    fn parse_booth_txt_roundtrips_write_booth_txt() {
        let dir = tmpdir("booth_txt_rt");
        let item = ItemJson {
            id: "9502788".to_string(),
            name: "White Make Set".to_string(),
            description: "lilToon 対応<br><b>テスト</b>".to_string(),
            shop: ShopJson {
                name: "pomumu".to_string(),
                ..Default::default()
            },
            ..Default::default()
        };
        write_booth_txt(&dir, &item);
        let text = read_ini_text(&dir.join("booth.txt"));
        let parsed = parse_booth_txt(&text);
        assert_eq!(parsed.title.as_deref(), Some("White Make Set"));
        assert_eq!(parsed.shop_name.as_deref(), Some("pomumu"));
        assert_eq!(
            parsed.description_excerpt.as_deref(),
            Some("lilToon 対応 テスト")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn effective_item_override_merging_and_helpers() {
        let mut it = make_item("1234567", "Dress");
        it.meta.category_dir = "3D服饰".to_string();
        it.meta.category_official = Some("3Dモデル".to_string());
        it.meta.sub_category_official = Some("3D衣装".to_string());
        it.meta.is_adult = Some(false);
        it.meta.tags = vec![
            "VRChat".to_string(),
            "衣装".to_string(),
            "VRChat".to_string(),
        ];
        it.meta.missing_three_piece = vec!["封面".to_string()];
        it.meta.local_version = Some("Ver_1.0".to_string());
        it.meta.remote_version = Some("Ver_1.2".to_string());

        assert_eq!(it.effective_category(), "3Dモデル");
        assert_eq!(it.effective_sub_category().as_deref(), Some("3D衣装"));
        assert_eq!(it.effective_is_adult(), Some(false));
        assert_eq!(it.effective_tags(), vec!["VRChat", "衣装"]);
        assert!(it.is_missing_three_piece());
        assert!(it.is_outdated());

        it.overrides = Some(UserOverrides {
            category: Some("自定大类".to_string()),
            sub_category: Some("自定小类".to_string()),
            is_adult: Some(true),
            added_tags: vec!["最爱".to_string(), "衣装".to_string()],
            removed_tags: vec!["VRChat".to_string()],
            note: Some("备注".to_string()),
        });
        assert_eq!(it.effective_category(), "自定大类");
        assert_eq!(it.effective_sub_category().as_deref(), Some("自定小类"));
        assert_eq!(it.effective_is_adult(), Some(true));
        assert_eq!(it.effective_tags(), vec!["衣装", "最爱"]);

        it.meta.remote_version = Some("Ver_1.0".to_string());
        assert!(!it.is_outdated());
        it.meta.missing_free_count = 1;
        assert!(it.is_outdated());

        it.meta.dir_rel = "3D服饰/子分类/1234567-Dress".to_string();
        assert_eq!(
            it.abs_path(Path::new("root")),
            PathBuf::from("root")
                .join("3D服饰")
                .join("子分类")
                .join("1234567-Dress")
        );
    }

    #[test]
    fn sort_items_published_missing_always_last_and_numeric_id() {
        let mut a = make_item("100", "Beta");
        a.meta.published_at = Some("2024-01-01T00:00:00+09:00".to_string());
        a.meta.added_at = 200;
        a.meta.size_bytes = 500;
        a.meta.shop_name = "ShopB".to_string();

        let mut b = make_item("20", "alpha");
        b.meta.published_at = Some("2025-05-01T00:00:00+09:00".to_string());
        b.meta.added_at = 100;
        b.meta.size_bytes = 1000;
        b.meta.shop_name = "shopA".to_string();

        let mut c = make_item("3", "Gamma");
        c.meta.published_at = None;
        c.meta.added_at = 300;
        c.meta.size_bytes = 100;
        c.meta.shop_name = "ShopC".to_string();

        let mut d = make_item("4", "Delta");
        d.meta.published_at = Some("not-a-timestamp".to_string());
        d.meta.added_at = 150;
        d.meta.size_bytes = 250;
        d.meta.shop_name = "ShopD".to_string();

        let mut items = vec![a, b, c, d];

        sort_items(&mut items, SortOrder::PublishedDesc);
        let ids: Vec<&str> = items.iter().map(|i| i.meta.item_id.as_str()).collect();
        assert_eq!(ids, vec!["20", "100", "3", "4"]);

        sort_items(&mut items, SortOrder::PublishedAsc);
        let ids: Vec<&str> = items.iter().map(|i| i.meta.item_id.as_str()).collect();
        assert_eq!(ids, vec!["100", "20", "3", "4"]);

        sort_items(&mut items, SortOrder::IdAsc);
        let ids: Vec<&str> = items.iter().map(|i| i.meta.item_id.as_str()).collect();
        assert_eq!(ids, vec!["3", "4", "20", "100"]);

        sort_items(&mut items, SortOrder::IdDesc);
        let ids: Vec<&str> = items.iter().map(|i| i.meta.item_id.as_str()).collect();
        assert_eq!(ids, vec!["100", "20", "4", "3"]);

        sort_items(&mut items, SortOrder::NameAsc);
        let ids: Vec<&str> = items.iter().map(|i| i.meta.item_id.as_str()).collect();
        assert_eq!(ids, vec!["20", "100", "4", "3"]);

        sort_items(&mut items, SortOrder::ShopAsc);
        let ids: Vec<&str> = items.iter().map(|i| i.meta.item_id.as_str()).collect();
        assert_eq!(ids, vec!["20", "100", "3", "4"]);

        sort_items(&mut items, SortOrder::SizeDesc);
        let ids: Vec<&str> = items.iter().map(|i| i.meta.item_id.as_str()).collect();
        assert_eq!(ids, vec!["20", "100", "4", "3"]);

        assert_eq!(SortOrder::default(), SortOrder::AddedDesc);
        assert_eq!(
            "published_asc".parse::<SortOrder>(),
            Ok(SortOrder::PublishedAsc)
        );
        assert!("bogus".parse::<SortOrder>().is_err());
    }

    #[test]
    fn vault_db_corrupt_file_is_never_deleted_or_recreated() {
        let dir = tmpdir("corrupt");
        let db_path = dir.join("vault.redb");
        let garbage = b"corrupted-vault-payload-do-not-delete-me";
        std::fs::write(&db_path, garbage).unwrap();

        let err = VaultDb::open(&db_path)
            .err()
            .expect("corrupt file must fail");
        assert!(!err.is_empty());
        assert!(
            db_path.is_file(),
            "corrupt file must not be deleted or renamed"
        );
        assert_eq!(std::fs::read(&db_path).unwrap(), garbage);
        assert!(!db_path.with_extension("corrupt").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn vault_db_upsert_preserves_remote_meta_added_at_and_overrides() {
        let dir = tmpdir("upsert");
        let db_path = dir.join("vault.redb");
        let mut db = VaultDb::open(&db_path).unwrap();
        assert_eq!(db.db_path(), db_path.as_path());
        assert!(db.check_integrity().unwrap());

        let mut initial = make_item("1234567", "DirTitle").meta;
        initial.added_at = 1_700_000_000;
        initial.added_at_source = ADDED_AT_BOOTH_TXT;
        initial.size_bytes = 1024;
        assert_eq!(db.upsert_items_batch(&[initial]).unwrap(), 1);

        let ov = UserOverrides {
            category: Some("我的收藏".to_string()),
            added_tags: vec!["常用".to_string()],
            ..Default::default()
        };
        db.set_overrides("r", "1234567", &ov).unwrap();

        let remote = ItemJson {
            id: "1234567".to_string(),
            name: "Official Title".to_string(),
            description: "<p>Official desc</p>".to_string(),
            category: CategoryJson {
                name: "3D衣装".to_string(),
                parent: Some(ParentCategory {
                    name: "3Dモデル".to_string(),
                }),
            },
            shop: ShopJson {
                name: "OfficialShop".to_string(),
                thumbnail_url: "https://example.com/a.png".to_string(),
                ..Default::default()
            },
            tags: vec![TagJson {
                name: "VRChat".to_string(),
                url: String::new(),
            }],
            is_adult: Some(true),
            published_at: Some("2025-09-18T03:52:10.000+09:00".to_string()),
            ..Default::default()
        };
        let applied = db
            .apply_remote_meta("r", "1234567", &remote, Some("avatar.png".to_string()))
            .unwrap()
            .unwrap();
        assert_eq!(applied.title, "Official Title");
        assert_eq!(applied.category_official.as_deref(), Some("3Dモデル"));
        assert_eq!(applied.sub_category_official.as_deref(), Some("3D衣装"));
        assert_eq!(applied.meta_source, META_SOURCE_BOOTH_JSON);
        assert!(applied.meta_fetched_at.is_some());

        // 离线重扫再次 upsert：保留远程元数据、added_at 与 UserOverrides，仅刷新磁盘派生字段。
        let mut rescan = make_item("1234567", "DirTitle").meta;
        rescan.added_at = 1_800_000_000;
        rescan.added_at_source = ADDED_AT_DIR_MTIME;
        rescan.size_bytes = 2048;
        rescan.has_cover = true;
        db.upsert_items_batch(&[rescan]).unwrap();

        let got = db.get_item("r", "1234567").unwrap().unwrap();
        assert_eq!(got.meta.title, "Official Title");
        assert_eq!(got.meta.shop_name, "OfficialShop");
        assert_eq!(got.meta.tags, vec!["VRChat"]);
        assert_eq!(got.meta.is_adult, Some(true));
        assert_eq!(got.meta.added_at, 1_700_000_000);
        assert_eq!(got.meta.added_at_source, ADDED_AT_BOOTH_TXT);
        assert_eq!(got.meta.size_bytes, 2048);
        assert!(got.meta.has_cover);
        assert_eq!(got.overrides, Some(ov));
        assert_eq!(got.effective_category(), "我的收藏");
        assert_eq!(
            db.get_item_dir_rel("r", "1234567").unwrap().as_deref(),
            Some("3D服饰/1234567_DirTitle")
        );

        assert!(
            db.update_version_status(
                "r",
                "1234567",
                Some("Ver_2.0".to_string()),
                2,
                1_900_000_000
            )
            .unwrap()
        );
        let got2 = db.get_item("r", "1234567").unwrap().unwrap();
        assert!(got2.is_outdated());
        assert_eq!(got2.meta.missing_free_count, 2);

        let stats = db.stats().unwrap();
        assert_eq!(stats.item_count, 1);
        assert_eq!(stats.override_count, 1);
        assert_eq!(stats.unindexed_count, 0);
        assert!(stats.db_bytes > 0);

        let bulk: Vec<ItemMeta> = (0..205)
            .map(|i| make_item(&format!("{}", 2_000_000 + i), &format!("Bulk{i}")).meta)
            .collect();
        assert_eq!(db.upsert_items_batch(&bulk).unwrap(), 205);
        assert_eq!(db.list_items("r").unwrap().len(), 206);

        let _ = db.compact().unwrap();

        let removed = db.delete_missing_items("r", &HashSet::new()).unwrap();
        assert_eq!(removed, 206);
        assert!(db.get_item("r", "1234567").unwrap().is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn vault_db_lists_and_backup_roundtrip() {
        let dir = tmpdir("backup");
        let db1 = VaultDb::open(&dir.join("v1.redb")).unwrap();
        db1.set_overrides(
            "root_a",
            "1234567",
            &UserOverrides {
                is_adult: Some(false),
                added_tags: vec!["tag1".to_string()],
                note: Some("note1".to_string()),
                ..Default::default()
            },
        )
        .unwrap();

        let manual = VaultList {
            id: "list-manual".to_string(),
            name: "最爱衣装".to_string(),
            description: Some("手动合集".to_string()),
            kind: ListKind::Manual {
                item_ids: vec!["1234567".to_string()],
            },
            created_at: 100,
            updated_at: 200,
        };
        let smart = VaultList {
            id: "list-smart".to_string(),
            name: "未补齐".to_string(),
            description: None,
            kind: ListKind::Smart {
                query: "status:unindexed".to_string(),
            },
            created_at: 150,
            updated_at: 150,
        };
        db1.upsert_list(&manual).unwrap();
        db1.upsert_list(&smart).unwrap();
        assert_eq!(
            db1.list_lists().unwrap(),
            vec![manual.clone(), smart.clone()]
        );

        let exported = db1.export_backup().unwrap();

        let db2 = VaultDb::open(&dir.join("v2.redb")).unwrap();
        let (ov_n, list_n) = db2.import_backup(&exported).unwrap();
        assert_eq!((ov_n, list_n), (1, 2));
        assert_eq!(db2.list_lists().unwrap(), vec![manual, smart]);
        let stats2 = db2.stats().unwrap();
        assert_eq!(stats2.override_count, 1);
        assert_eq!(stats2.list_count, 2);

        assert!(db2.delete_list("list-manual").unwrap());
        assert!(!db2.delete_list("list-manual").unwrap());
        assert_eq!(db2.list_lists().unwrap().len(), 1);

        let bad = serde_json::json!({ "format_version": 999, "exported_at": 0 });
        assert!(db2.import_backup(&bad).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrate_root_batch_matches_scan_library_and_chunks_incrementally() {
        let dir = tmpdir("migrate_diff");
        let root = dir.join("lib");
        let d1 = root.join("3D服饰").join("1234567-Dress");
        let d2 = root.join("3D服饰").join("2345678　Hair");
        let d3 = root.join("3D服饰").join("4567890ーーFoo");
        let d4 = root.join("3D服饰").join("子分类").join("5678901_Nested");
        let d5 = root.join("3D工具").join("6789012_Tool");
        let hidden = root.join(".hidden").join("1111111_Ghost");
        for p in [&d1, &d2, &d3, &d4, &d5, &hidden] {
            std::fs::create_dir_all(p).unwrap();
        }
        std::fs::write(d1.join("cover.jpg"), b"img").unwrap();
        std::fs::write(d1.join("Dress_v1.2.unitypackage"), vec![0u8; 300]).unwrap();
        std::fs::write(d1.join("Extra.ZIP"), vec![0u8; 200]).unwrap();
        std::fs::create_dir_all(d1.join("extracted_sub")).unwrap();
        std::fs::write(
            d1.join("extracted_sub").join("ignored.bin"),
            vec![0u8; 9999],
        )
        .unwrap();
        std::fs::write(
            d1.join("booth.txt"),
            "Dress Official\nID: 1234567\n店铺: ShopOne\nhttps://booth.pm/ja/items/1234567\n\n<p>Desc</p>\n",
        )
        .unwrap();

        let db = VaultDb::open(&dir.join("vault.redb")).unwrap();
        let r1 = migrate_root_batch(&db, &root, 2, false).unwrap();
        assert_eq!(r1.scanned_total, 5);
        assert_eq!(r1.migrated, 2);
        assert_eq!(r1.remaining, 3);
        assert!(r1.failures.is_empty());

        let r2 = migrate_root_batch(&db, &root, 2, false).unwrap();
        assert_eq!(r2.migrated, 2);
        assert_eq!(r2.remaining, 1);

        let r3 = migrate_root_batch(&db, &root, 2, false).unwrap();
        assert_eq!(r3.migrated, 1);
        assert_eq!(r3.remaining, 0);

        let r4 = migrate_root_batch(&db, &root, 0, false).unwrap();
        assert_eq!(r4.migrated, 0);
        assert_eq!(r4.remaining, 0);

        let root_key = root_key_of(&root);
        let vaulted = db.list_items(&root_key).unwrap();
        let scanned = scan_library(&root);

        let expected_map: HashMap<String, (PathBuf, Vec<String>)> = scanned
            .into_iter()
            .map(|s| {
                (
                    s.id,
                    (s.path, s.missing.into_iter().map(str::to_string).collect()),
                )
            })
            .collect();
        let got_map: HashMap<String, (PathBuf, Vec<String>)> = vaulted
            .iter()
            .map(|v| {
                (
                    v.meta.item_id.clone(),
                    (v.abs_path(&root), v.meta.missing_three_piece.clone()),
                )
            })
            .collect();
        assert_eq!(got_map, expected_map);

        let item1 = db.get_item(&root_key, "1234567").unwrap().unwrap();
        assert_eq!(item1.meta.title, "Dress Official");
        assert_eq!(item1.meta.shop_name, "ShopOne");
        assert_eq!(item1.meta.description_excerpt.as_deref(), Some("Desc"));
        assert_eq!(item1.meta.size_bytes, 500);
        assert_eq!(item1.meta.archive_exts, vec!["unitypackage", "zip"]);
        assert_eq!(item1.meta.local_version.as_deref(), Some("Ver_1.2"));
        assert!(item1.meta.has_cover);
        assert_eq!(item1.meta.added_at_source, ADDED_AT_BOOTH_TXT);
        assert_eq!(item1.meta.meta_source, META_SOURCE_BOOTH_TXT);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
