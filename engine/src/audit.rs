//! 文件夹图标三件套完整性巡检（纯文件系统检查，无 Windows FFI）。
//!
//! 属性位检查经回调注入：`audit_one_with_attrs` 是平台无关的纯逻辑核心，
//! `audit_one` / `audit_tree` 提供平台默认（Windows 下读取真实属性，
//! 其余平台返回 0）。desktop.ini 按 utf-16 → utf-8 → gbk 三编码读回，
//! 兼容历史遗留编码契约（当前写入为 UTF-8 无 BOM，旧版曾写 UTF-16）。

use fancy_regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

use crate::clean::extract_version_tag;
use crate::organize::{LocalScan, remote_free_version_tag};
use crate::version;

/// HIDDEN 属性位。
const ATTR_HIDDEN: u32 = 0x02;
/// SYSTEM 属性位。
const ATTR_SYSTEM: u32 = 0x04;
/// READONLY 属性位。
const ATTR_READONLY: u32 = 0x01;

/// 图标文件名。
pub const FOLDER_ICO: &str = ".folder_icon.ico";
/// desktop.ini 文件名。
pub const DESKTOP_INI: &str = "desktop.ini";
/// 封面文件名。
pub const COVER_FILENAME: &str = "cover.jpg";

/// 是否已有文件夹图标：Windows 看 `.folder_icon.ico`；macOS 还认 Finder `Icon\r` / `.folder_icon.png`。
pub(crate) fn folder_icon_present(dir: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        dir.join(FOLDER_ICO).is_file() || shell_mac::folder_icon::has_folder_icon(dir)
    }
    #[cfg(not(target_os = "macos"))]
    {
        dir.join(FOLDER_ICO).is_file()
    }
}

/// macOS 不写 desktop.ini，巡检不把它当缺失项。
pub(crate) fn ini_required() -> bool {
    !cfg!(target_os = "macos")
}

/// 修复动作。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FixAction {
    /// 找到 cover.jpg，走 make_folder_icon 重写。
    Rewrite,
    /// 缺 cover.jpg，需人工补齐。
    NeedsCover,
}

/// 单目录巡检结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuditResult {
    pub dir: PathBuf,
    pub issues: Vec<String>,
    pub suggested_fix: Option<FixAction>,
}

/// 三编码读回 desktop.ini：utf-16（要求 BOM）→ utf-8 → gbk。
///
/// 文件不存在或读取失败返回空串。
pub fn read_ini_text(path: &Path) -> String {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(_) => return String::new(),
    };
    if bytes.is_empty() {
        return String::new();
    }
    // utf-16：带 BOM 时按 BOM 判断端序（LE 为主流）。
    if bytes.starts_with(&[0xFF, 0xFE]) {
        return decode_utf16(&bytes[2..], true);
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        return decode_utf16(&bytes[2..], false);
    }
    // utf-8：严格解码成功即用。
    if let Ok(s) = String::from_utf8(bytes.clone()) {
        return s;
    }
    // gbk 兜底（历史遗留编码）。
    let (s, _, _) = encoding_rs::GBK.decode(&bytes);
    s.into_owned()
}

/// UTF-16 解码为 String（无效代理以 U+FFFD 替换，容忍截断的尾字节）。
fn decode_utf16(bytes: &[u8], little: bool) -> String {
    let (chunks, _) = bytes.as_chunks::<2>();
    let units: Vec<u16> = chunks
        .iter()
        .map(|&c| {
            if little {
                u16::from_le_bytes(c)
            } else {
                u16::from_be_bytes(c)
            }
        })
        .collect();
    String::from_utf16_lossy(&units)
}

/// 属性位 → "H/S/R" 字符串；全空返回 "-"。
fn attr_str(a: u32) -> String {
    let mut s = String::new();
    if a & ATTR_HIDDEN != 0 {
        s.push('H');
    }
    if a & ATTR_SYSTEM != 0 {
        s.push('S');
    }
    if a & ATTR_READONLY != 0 {
        s.push('R');
    }
    if s.is_empty() { "-".to_string() } else { s }
}

/// 巡检单个目录（属性位经 `attr_fn` 注入）。
///
/// 检查项：ini 缺失/缺 IconResource 字段、ico 缺失/过小（<1KB）、
/// ini 缺 H+S、ico 缺 H、文件夹缺 R。`fix=true` 且有问题时给出修复动作：
/// 有 cover.jpg → Rewrite，否则 NeedsCover。
pub fn audit_one_with_attrs(dir: &Path, fix: bool, attr_fn: impl Fn(&Path) -> u32) -> AuditResult {
    let ico = dir.join(FOLDER_ICO);
    let ini = dir.join(DESKTOP_INI);
    let cover = dir.join(COVER_FILENAME);
    let mut issues: Vec<String> = Vec::new();

    if ini.exists() {
        let text = read_ini_text(&ini);
        if !text.contains("IconResource=.folder_icon.ico") {
            issues.push("ini 缺 IconResource=.folder_icon.ico 字段".to_string());
        }
    } else {
        issues.push("ini 缺失".to_string());
    }

    if ico.exists() {
        let size = std::fs::metadata(&ico).map(|m| m.len()).unwrap_or(0);
        if size < 1024 {
            issues.push(format!("ico 过小（<1KB，实际 {size}B）"));
        }
    } else {
        issues.push("ico 缺失".to_string());
    }

    if ini.exists() {
        let a = attr_fn(&ini);
        if a & ATTR_HIDDEN == 0 || a & ATTR_SYSTEM == 0 {
            issues.push(format!("ini 属性 {}（缺 H/S）", attr_str(a)));
        }
    }
    if ico.exists() {
        let a = attr_fn(&ico);
        if a & ATTR_HIDDEN == 0 {
            issues.push(format!("ico 属性 {}（缺 H）", attr_str(a)));
        }
    }
    let fa = attr_fn(dir);
    if fa & ATTR_READONLY == 0 {
        issues.push(format!("文件夹属性 {}（缺 R）", attr_str(fa)));
    }

    let suggested_fix = if fix && !issues.is_empty() {
        Some(if cover.exists() {
            FixAction::Rewrite
        } else {
            FixAction::NeedsCover
        })
    } else {
        None
    };

    AuditResult {
        dir: dir.to_path_buf(),
        issues,
        suggested_fix,
    }
}

/// 巡检单个目录（平台默认属性读取）。
pub fn audit_one(dir: &Path, fix: bool) -> AuditResult {
    #[cfg(target_os = "macos")]
    {
        audit_one_macos(dir, fix)
    }
    #[cfg(not(target_os = "macos"))]
    {
        audit_one_with_attrs(dir, fix, default_attr)
    }
}

#[cfg(target_os = "macos")]
fn audit_one_macos(dir: &Path, fix: bool) -> AuditResult {
    let cover = dir.join(COVER_FILENAME);
    let mut issues: Vec<String> = Vec::new();
    if !cover.is_file() {
        issues.push("封面缺失".to_string());
    }
    if !shell_mac::folder_icon::has_folder_icon(dir) {
        issues.push("Finder 自定义图标缺失".to_string());
    }
    let suggested_fix = if fix && !issues.is_empty() {
        Some(if cover.is_file() {
            FixAction::Rewrite
        } else {
            FixAction::NeedsCover
        })
    } else {
        None
    };
    AuditResult {
        dir: dir.to_path_buf(),
        issues,
        suggested_fix,
    }
}

#[cfg(windows)]
fn default_attr(p: &Path) -> u32 {
    shell_win::attributes::get_attrs(p)
}

#[cfg(not(windows))]
fn default_attr(_p: &Path) -> u32 {
    0
}

/// 遍历 base 下所有分类目录（一级）/商品目录（二级），返回有问题的目录。
///
/// 跳过隐藏目录与非目录项。
pub fn audit_tree(base: &Path) -> Vec<AuditResult> {
    audit_tree_with_fix(base, false)
}

/// 遍历 `base` 下的商品目录；`fix=true` 时为每个问题目录给出修复建议。
pub fn audit_tree_with_fix(base: &Path, fix: bool) -> Vec<AuditResult> {
    #[cfg(target_os = "macos")]
    {
        audit_tree_macos(base, fix)
    }
    #[cfg(not(target_os = "macos"))]
    {
        audit_tree_with_attrs(base, fix, default_attr)
    }
}

#[cfg(target_os = "macos")]
fn audit_tree_macos(base: &Path, fix: bool) -> Vec<AuditResult> {
    let mut out = Vec::new();
    let Ok(cats) = sorted_dirs(base) else {
        return out;
    };
    for cat in cats {
        if is_dot_hidden(&cat) {
            continue;
        }
        let Ok(items) = sorted_dirs(&cat) else {
            continue;
        };
        for d in items {
            if is_dot_hidden(&d) {
                continue;
            }
            let result = audit_one(&d, fix);
            if !result.issues.is_empty() {
                out.push(result);
            }
        }
    }
    out
}

#[cfg(target_os = "macos")]
fn is_dot_hidden(p: &Path) -> bool {
    p.file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.starts_with('.'))
        .unwrap_or(false)
}

/// `audit_tree` 的属性注入版本（平台无关，便于测试）。
#[cfg(not(target_os = "macos"))]
fn audit_tree_with_attrs(
    base: &Path,
    fix: bool,
    attr_fn: impl Fn(&Path) -> u32,
) -> Vec<AuditResult> {
    let mut out = Vec::new();
    let Ok(cats) = sorted_dirs(base) else {
        return out;
    };
    for cat in cats {
        if attr_fn(&cat) & ATTR_HIDDEN != 0 {
            continue;
        }
        let Ok(items) = sorted_dirs(&cat) else {
            continue;
        };
        for d in items {
            if attr_fn(&d) & ATTR_HIDDEN != 0 {
                continue;
            }
            let result = audit_one_with_attrs(&d, fix, &attr_fn);
            if !result.issues.is_empty() {
                out.push(result);
            }
        }
    }
    out
}

/// 商品目录名匹配：`7 位 ID + 分隔符 + 名称`。
///
/// 分隔符为 `\s`（含全角空格）、下划线、ASCII 连字符、全角连字符、日文长音。
const ID_DIR_RE: &str = r"^(\d{7})[\s_\-－　ー]+(.+)$";
/// ID_DIR_RE 编译缓存。
static ID_RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();

/// 按目录名解析商品目录，返回 `(7 位 ID, 分隔符之后的名称)`。
///
/// 公开是为了让 intake 的 `AlreadyArchived` 判定与本模块共用**同一份**正则：
/// 各自抄一份字面量，会在「全角空格 / 日文长音 / 可重复分隔符」这些边角上分叉，
/// 症状是同一目录被 intake 当成散落文件、被 scan_library 当成已入库。
pub fn id_dir_of(name: &str) -> Option<(String, String)> {
    let caps = ID_RE
        .get_or_init(|| Regex::new(ID_DIR_RE).expect("valid regex"))
        .captures(name)
        .ok()
        .flatten()?;
    let id = caps.get(1)?.as_str().to_string();
    let nm = caps.get(2)?.as_str().to_string();
    Some((id, nm))
}

/// 递归扫描结果：单个商品目录（ID 目录名）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScannedDir {
    /// 7 位商品 ID。
    pub id: String,
    /// 分隔符之后的目录名。
    pub name: String,
    /// 目录绝对路径。
    pub path: PathBuf,
    /// 缺失的三件套项（0-3 个）："封面"/"图标"/"ini"。
    pub missing: Vec<&'static str>,
    /// 目录名提取的版本标记（`extract_version_tag`）。
    pub local_tag: String,
}

/// 递归扫描 `root` 下所有 ID 目录，统计三件套缺失。
///
/// 遍历所有子目录（含深层嵌套），跳过隐藏目录（点前缀或 Windows 隐藏属性）与非目录项。
/// 与 `audit_tree` 不同：只按目录名匹配 ID，不做属性位/字段级检查。
pub fn scan_library(root: &Path) -> Vec<ScannedDir> {
    let mut out = Vec::new();
    let mut visited = HashSet::new();
    walk_dirs(root, &mut out, &mut visited);
    // 按 id 稳定排序：跨平台目录枚举顺序不一致（Windows vs Linux/macOS），
    // 巡检结果必须有确定顺序，否则测试与后续处理依赖枚举顺序。
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

/// 递归遍历目录树：匹配 ID 目录名则记录，并继续深入所有非隐藏子目录。
fn walk_dirs(dir: &Path, out: &mut Vec<ScannedDir>, visited: &mut HashSet<PathBuf>) {
    // `is_dir` 会跟随符号链接和 Windows junction；按规范化路径去重以避免环路。
    if let Ok(canonical) = dir.canonicalize()
        && !visited.insert(canonical)
    {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        if !path.is_dir() || is_hidden(&path) {
            continue;
        }
        if let Some(name) = path.file_name().and_then(|n| n.to_str())
            && let Ok(Some(caps)) = ID_RE
                .get_or_init(|| Regex::new(ID_DIR_RE).expect("valid regex"))
                .captures(name)
            && let (Some(id), Some(nm)) = (caps.get(1), caps.get(2))
        {
            let mut missing = Vec::new();
            if !path.join(COVER_FILENAME).exists() {
                missing.push("封面");
            }
            if !folder_icon_present(&path) {
                missing.push("图标");
            }
            if ini_required() && !path.join(DESKTOP_INI).exists() {
                missing.push("ini");
            }
            out.push(ScannedDir {
                id: id.as_str().to_string(),
                name: nm.as_str().to_string(),
                path: path.clone(),
                missing,
                local_tag: extract_version_tag(name),
            });
        }
        walk_dirs(&path, out, visited);
    }
}

/// 是否隐藏目录：点前缀（跨平台约定）或 Windows 隐藏属性。
pub(crate) fn is_hidden(p: &Path) -> bool {
    let dot = p
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.starts_with('.'));
    dot || default_attr(p) & ATTR_HIDDEN != 0
}

/// 目录下的子目录（按名称排序，过滤非目录项）。
fn sorted_dirs(dir: &Path) -> std::io::Result<Vec<PathBuf>> {
    let mut dirs: Vec<PathBuf> = std::fs::read_dir(dir)?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();
    dirs.sort();
    Ok(dirs)
}

pub use version::ver_gt;

/// 版本巡检结果：本地免费文件落后于远程免费文件的商品。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VersionInfo {
    /// 7 位商品 ID。
    pub id: String,
    /// 目录名分隔符之后的名称。
    pub name: String,
    /// 本地文件名提取的版本标记。
    pub local_tag: String,
    /// 远程免费文件名提取的版本标记。
    pub official_tag: String,
    /// 商品目录。
    pub path: PathBuf,
    /// 缺失的远程免费文件数。
    pub missing: usize,
}

/// 版本巡检：经 `fetch` 注入联网比对远程免费文件版本，返回可补全/可更新的商品。
///
/// 本地版本取目录内文件名，远程版本取 `free_downloads` 文件名。
/// `updateable` = 存在远程免费文件且（`missing_free_files` 非空或远程版本 `ver_gt` 本地）。
pub fn version_audit(
    root: &Path,
    fetch: impl Fn(&str) -> Option<crate::fetch::ItemJson>,
) -> Vec<VersionInfo> {
    version_audit_with_progress(
        root,
        0.0,
        |id| match fetch(id) {
            Some(i) => Ok(i),
            None => Err(crate::i18n::pick(
                "未获取到官方信息",
                "公式情報を取得できませんでした",
                "Failed to fetch official metadata",
            )
            .to_string()),
        },
        |_| true,
    )
}

/// 版本巡检进度事件（供 GUI 流式场景复用核心判定逻辑）。
#[derive(Debug)]
pub enum VersionEvent<'a> {
    /// 官方信息获取失败（GUI 记录日志用）。
    FetchError { id: &'a str, error: String },
    /// 单件版本比对结果（含是否可更新，供 GUI 决定是否高亮/累计）。
    Compared {
        dir: &'a ScannedDir,
        local: &'a str,
        official: &'a str,
        updateable: bool,
    },
}

/// 带进度回调的版本巡检。
///
/// 收敛 GUI 在进程外复刻的判定核心：`fetch` 负责联网取官方信息，`progress` 负责
/// 消费每件进度（日志/插桩）。回调返回 `true` 继续、`false` 提前终止（协作式取消）。
/// 判定逻辑（文件名版本 + `missing_free_files`）单点落此，GUI 不再重复实现。
/// `rate_limit` 按配置在每件 `fetch` 之间 sleep（首件不睡）；单测传 `0.0`。
pub fn version_audit_with_progress<F, P>(
    root: &Path,
    rate_limit: f64,
    mut fetch: F,
    mut progress: P,
) -> Vec<VersionInfo>
where
    F: FnMut(&str) -> Result<crate::fetch::ItemJson, String>,
    P: FnMut(VersionEvent<'_>) -> bool,
{
    let mut out = Vec::new();
    let mut first = true;
    for d in scan_library(root) {
        if !first {
            crate::download::sleep_rate_limit(rate_limit);
        }
        first = false;
        let item = match fetch(&d.id) {
            Ok(i) => i,
            Err(e) => {
                if !progress(VersionEvent::FetchError {
                    id: &d.id,
                    error: e,
                }) {
                    break;
                }
                continue;
            }
        };
        // 同一目录只扫一次：三个判定原先各扫一遍（free_updateable 内部又扫两遍），
        // 每件商品要跑 3~4 次目录遍历并对每个 unitypackage 重复全量解压。
        let scan = LocalScan::scan(&d.path);
        let local = scan.latest();
        let official = remote_free_version_tag(&item);
        let missing = scan.missing_free_files(&item).len();
        let updateable = scan.free_updateable(&item);
        if !progress(VersionEvent::Compared {
            dir: &d,
            local: &local,
            official: &official,
            updateable,
        }) {
            break;
        }
        if updateable {
            out.push(VersionInfo {
                id: d.id,
                name: d.name,
                local_tag: local,
                official_tag: official,
                path: d.path,
                missing,
            });
        }
    }
    out
}

/// 库存列表：`scan_library` + 路径第一段类目（不联网）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LibraryItem {
    pub id: String,
    pub name: String,
    pub path: PathBuf,
    pub category: String,
}

/// 列出归档库存（每次全扫，不缓存）。类目取 ID 目录的父目录名。
pub fn list_library(root: &Path) -> Vec<LibraryItem> {
    scan_library(root)
        .into_iter()
        .map(|d| {
            let category = d
                .path
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_string();
            LibraryItem {
                id: d.id,
                name: d.name,
                path: d.path,
                category,
            }
        })
        .collect()
}

// ── 库存索引：持久化缓存 + 分类级增量 ──────────────────────────────

/// 索引里的单个商品。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct CachedItem {
    pub(crate) id: String,
    pub(crate) name: String,
    /// 磁盘上的**真实目录名**。
    ///
    /// 不可由 `id` + `name` 反推：`ID_DIR_RE` 的分隔符类是 `[\s_\-－　ー]+`
    /// （全角空格、全角连字符、日文长音，且可重复），真实目录可能是 `1234567-Dress`、
    /// `2345678　Hair`、`4567890ーーFoo`。按 `{id}_{name}` 拼出来的路径会指向
    /// 不存在的目录，而 CLI 的 `path`、MCP 的 `LibraryRow.path`、GUI 的
    /// `preview_dir` / `revealItemInDir` 都直接拿它去访问磁盘。
    pub(crate) dir: String,
}

/// 单个分类目录的缓存。
#[derive(Debug, Clone, Serialize, Deserialize)]
struct CachedCategory {
    /// 分类目录的 `mtime_ns`：其下增删目录会改变它，是天然的变更指纹
    /// （与 Score Studio 以 `size_mtime_ns` 作文件指纹同构，此处粒度是目录）。
    mtime_ns: u64,
    items: Vec<CachedItem>,
}

/// 库存索引文件。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct LibraryIndex {
    /// 归属根目录：换了库就不复用旧缓存（按 id 串起来的条目会张冠李戴）。
    root: String,
    categories: BTreeMap<String, CachedCategory>,
}

fn dir_mtime_ns(p: &Path) -> Option<u64> {
    std::fs::metadata(p)
        .ok()?
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_nanos() as u64)
}

/// 递归收集 `root` 下的商品目录，按「所属分类目录」分组。
///
/// 结果集必须与 `scan_library` 一致（差分测试 `cached_matches_scan_library` 守着），
/// 因此三处语义不可省：
///
/// - **`path.is_dir()`，不用 `DirEntry::file_type()`**：后者不跟随重解析点，
///   实测对 Windows junction 返回 `is_dir=false, is_symlink=true`。把另一块盘的库
///   junction 进来是常见用法，用 `file_type()` 会让这类库显示 0 件。
/// - **递归任意深度**：`scan_library` 的契约是「递归扫描 root 下所有 ID 目录」，
///   类目取 ID 目录的父目录名——父目录未必是 root 的一级子目录。只扫两层会让
///   `root/分类/子分类/1234567_名` 整条消失，而 `audit` / `version_audit` 仍走
///   `scan_library`，于是同一套 GUI 里「巡检列得出、库存列不出」。
/// - **`is_hidden` 过滤**：带 Windows 隐藏属性的商品目录不得列出。
///
/// 相对 `scan_library` 省掉的是它给每个商品目录做的三次 `exists`（封面/图标/ini）
/// 与按文件名的版本解析——那两项与 `LibraryItem` 无关，才是本次提速的来源。
pub(crate) fn walk_library_dirs(root: &Path) -> BTreeMap<PathBuf, Vec<CachedItem>> {
    let mut out: BTreeMap<PathBuf, Vec<CachedItem>> = BTreeMap::new();
    let mut visited: HashSet<PathBuf> = HashSet::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.filter_map(Result::ok) {
            // `file_type()` 的信息 readdir 已带回，零额外系统调用；只有 symlink /
            // junction 需要回退到 `path.is_dir()` 确认（`file_type` 对 junction
            // 返回 `is_symlink` 而非 `is_dir`）。
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let is_dir = if ft.is_dir() {
                true
            } else if ft.is_symlink() {
                entry.path().is_dir()
            } else {
                false
            };
            if !is_dir {
                continue;
            }
            let path = entry.path();
            if is_hidden(&path) {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if let Ok(Some(caps)) = ID_RE
                .get_or_init(|| Regex::new(ID_DIR_RE).expect("valid regex"))
                .captures(&name)
                && let (Some(id), Some(nm)) = (caps.get(1), caps.get(2))
            {
                let cat = path.parent().unwrap_or(root).to_path_buf();
                out.entry(cat).or_default().push(CachedItem {
                    id: id.as_str().to_string(),
                    name: nm.as_str().to_string(),
                    dir: name.clone(),
                });
            }
            // 只有 symlink / junction 才需要 canonicalize 判重（防环路）：普通目录
            // 的路径本身唯一，而对每个目录都做 canonicalize 在 Windows 上是一次
            // 额外的 CreateFile 查询——库里有几千个目录时这笔开销很可观。
            if ft.is_symlink()
                && let Ok(canonical) = path.canonicalize()
                && !visited.insert(canonical)
            {
                continue;
            }
            // 匹配后仍继续深入：`walk_dirs` 对 ID 目录同样递归（支持嵌套商品目录）。
            stack.push(path);
        }
    }
    for items in out.values_mut() {
        items.sort_by(|a, b| a.id.cmp(&b.id));
    }
    out
}

/// 刷新库存索引缓存（丢弃结果，只为把变化的分类重扫并落盘）。
///
/// 归档 / 下载 / 补全等写操作后调用：分类目录的 `mtime_ns` 已变，本次调用会把变化的
/// 分类重扫并回写索引，于是用户下次进库存页直接命中新缓存，**不必手动刷新**。
///
/// 失败静默：缓存是加速手段，刷不上最多退化成一次全扫，不该让写操作因此报错。
pub fn refresh_library_cache(root: &Path, cache_file: Option<&Path>) {
    if !root.is_dir() {
        return;
    }
    let _ = list_library_cached(root, cache_file, false);
}

/// 缓存归属键：只用于判定「这份索引属于哪个库」，不参与磁盘路径拼装。
///
/// 同一个库可能以 `G:\BOOTH`、`G:\BOOTH\`、`\\?\G:\BOOTH`、`g:\booth` 等写法进来
/// （配置项与 CLI 参数的来源不同）。直接用原始串比较的话，换一种写法就会被判成换了库
/// ——每次全扫，而且两种写法互相覆盖同一份缓存、永远不命中。这里只做身份归一化。
pub(crate) fn root_key_of(root: &Path) -> String {
    let s = root.to_string_lossy();
    let s = s
        .strip_prefix(r"\\?\")
        .unwrap_or(&s)
        .trim_end_matches(['\\', '/']);
    let mut key = s.to_string();
    if cfg!(windows) {
        // Windows 路径大小写不敏感；其他平台保持原样，免得把两个真实不同的库并成一个。
        key.make_ascii_lowercase();
    }
    key
}

/// 列出归档库存，带持久化索引。
///
/// `cache_file`：索引落盘路径（`None` 表示不读写缓存）；`force`：忽略缓存强制重扫
/// （GUI 的「刷新」按钮走这条，用于兜住缓存指纹察觉不到的变化）。
///
/// **本函数不减少遍历**：`walk_library_dirs` 总是递归走完整棵树（结果集必须与
/// `scan_library` 一致，见其文档），之后才按分类目录的 `mtime_ns` 决定采信缓存条目
/// 还是本次扫描结果。稳态与冷启动因此走同一遍遍历，实测差值在噪声内（920 商品目录 /
/// 5520 深层子目录，删缓存与留缓存交错 A/B：-0.7%）。
///
/// 指纹粒度是**每个分类目录自身**，缓存键取相对 `root` 的路径（`分类/子分类` 形式），
/// 以免同名子分类互相覆盖。目录内部的深层变化不改变该目录的 `mtime_ns`；遍历本就是
/// 全量，这类变化由对应目录自身的指纹或本次扫描结果覆盖。`force` 用于兜住指纹失效的
/// 情形（同一时间粒度内的连续写入、外部改动过 mtime），此时才会命中陈旧条目。
pub fn list_library_cached(
    root: &Path,
    cache_file: Option<&Path>,
    force: bool,
) -> Vec<LibraryItem> {
    let root_key = root_key_of(root);
    let mut index = if force {
        LibraryIndex::default()
    } else {
        cache_file
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|s| serde_json::from_str::<LibraryIndex>(&s).ok())
            .filter(|idx| idx.root == root_key)
            .unwrap_or_default()
    };
    index.root = root_key;

    let scanned = walk_library_dirs(root);
    let mut out = Vec::new();
    let mut next: BTreeMap<String, CachedCategory> = BTreeMap::new();
    for (cat_path, scanned_items) in scanned {
        let Some(mtime_ns) = dir_mtime_ns(&cat_path) else {
            continue;
        };
        // 键取**相对路径**而非分类名：递归后同名子分类（如两个分类下都有「子分类」）
        // 会互相覆盖，丢失其中一支。
        let key = cat_path
            .strip_prefix(root)
            .map(|r| r.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| cat_path.to_string_lossy().to_string());
        let items = match index.categories.get(&key) {
            Some(c) if c.mtime_ns == mtime_ns => c.items.clone(),
            _ => scanned_items,
        };
        let cat_name = cat_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();
        for it in &items {
            out.push(LibraryItem {
                id: it.id.clone(),
                name: it.name.clone(),
                path: cat_path.join(&it.dir),
                category: cat_name.clone(),
            });
        }
        next.insert(key, CachedCategory { mtime_ns, items });
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));

    index.categories = next;
    write_index_atomic(cache_file, &index);
    out
}

/// 原子写索引：`std::fs::write` 先截断再写，并发读者（GUI 的启动预热线程、
/// 另一个 CLI 进程）可能读到半截 JSON。解析失败会被 `.ok()` 吞掉、退化成全扫，
/// 自愈但没必要冒这个险——同卷 rename 是原子的。临时名按进程与序号取唯一值，
/// 避免两个写者交错截断同一个 tmp。
fn write_index_atomic(path: Option<&Path>, index: &LibraryIndex) {
    let Some(p) = path else {
        return;
    };
    let Ok(s) = serde_json::to_string(index) else {
        return;
    };
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    // 固定名（`library-index.json.tmp`）会被并发写者共用：GUI 的启动预热线程与另一个
    // CLI 进程同时写同一个库时，两者交错截断同一个 tmp，rename 上去的仍可能是坏 JSON。
    static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = p.with_extension(format!("{}.{}.tmp", std::process::id(), seq));
    if std::fs::write(&tmp, &s).is_err() {
        // 名字唯一后失败件不会互相覆盖，不清理就会在配置目录里越积越多。
        let _ = std::fs::remove_file(&tmp);
        return;
    }
    if std::fs::rename(&tmp, p).is_err() {
        // rename 失败（跨卷等）退化为普通写：宁可缓存偶尔被读坏，也不要静默丢失。
        let _ = std::fs::write(p, s);
        let _ = std::fs::remove_file(&tmp);
    }
}

/// 错位检测结果：目录所在分类与官方分类不一致的商品。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MismatchInfo {
    /// 7 位商品 ID。
    pub id: String,
    /// 目录名分隔符之后的名称。
    pub name: String,
    /// 当前目录名（父目录名）。
    pub wrong_cat: String,
    /// 目标分类（官方分类映射）。
    pub dest_cat: String,
    /// 目录完整路径。
    pub path: String,
}

/// 错位检测：经 `fetch` 注入联网比对官方分类。
///
/// 目标分类与当前父目录名不一致、且目标分类非「未分类」时记录错位。
/// `rate_limit` 按配置在每件 `fetch` 之间 sleep（首件不睡），与
/// `version_audit_with_progress` 同口径；大库背靠背请求会触发 BOOTH 风控。
pub fn mismatch_audit(
    root: &Path,
    rate_limit: f64,
    fetch: impl Fn(&str) -> Option<crate::fetch::ItemJson>,
) -> Vec<MismatchInfo> {
    let mut out = Vec::new();
    let mut first = true;
    for d in scan_library(root) {
        if !first {
            crate::download::sleep_rate_limit(rate_limit);
        }
        first = false;
        let Some(item) = fetch(&d.id) else {
            continue;
        };
        let parent = item
            .category
            .parent
            .as_ref()
            .map(|p| p.name.as_str())
            .unwrap_or("");
        let dest_cat = crate::classify::classify(&item.category.name, parent);
        if dest_cat == "未分类" {
            continue;
        }
        let wrong_cat = d
            .path
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();
        if wrong_cat != dest_cat {
            out.push(MismatchInfo {
                id: d.id,
                name: d.name,
                wrong_cat,
                dest_cat,
                path: d.path.display().to_string(),
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmpdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "bvt_audit_{tag}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn good_ini() -> &'static str {
        "[.ShellClassInfo]\r\nIconResource=.folder_icon.ico,0\r\n"
    }

    #[test]
    fn read_ini_utf16_le_bom() {
        let dir = tmpdir("u16le");
        let ini = dir.join("desktop.ini");
        let mut bytes = vec![0xFF, 0xFE];
        for u in good_ini().encode_utf16() {
            bytes.extend_from_slice(&u.to_le_bytes());
        }
        std::fs::write(&ini, &bytes).unwrap();
        let text = read_ini_text(&ini);
        assert!(text.contains("IconResource=.folder_icon.ico"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_ini_utf16_be_bom() {
        let dir = tmpdir("u16be");
        let ini = dir.join("desktop.ini");
        let mut bytes = vec![0xFE, 0xFF];
        for u in good_ini().encode_utf16() {
            bytes.extend_from_slice(&u.to_be_bytes());
        }
        std::fs::write(&ini, &bytes).unwrap();
        let text = read_ini_text(&ini);
        assert!(text.contains("IconResource=.folder_icon.ico"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_ini_utf8() {
        let dir = tmpdir("u8");
        let ini = dir.join("desktop.ini");
        std::fs::write(&ini, good_ini()).unwrap();
        let text = read_ini_text(&ini);
        assert!(text.contains("IconResource=.folder_icon.ico"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_ini_gbk() {
        let dir = tmpdir("gbk");
        let ini = dir.join("desktop.ini");
        let content = "[.ShellClassInfo]\r\nIconResource=.folder_icon.ico,0\r\n说明=中文备注\r\n";
        let bytes = encoding_rs::GBK.encode(content).0.into_owned();
        std::fs::write(&ini, &bytes).unwrap();
        let text = read_ini_text(&ini);
        assert!(text.contains("IconResource=.folder_icon.ico"));
        assert!(text.contains("说明"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_ini_missing_returns_empty() {
        assert_eq!(read_ini_text(Path::new("nonexistent_ini")), "");
    }

    #[test]
    fn audit_empty_dir_all_issues() {
        let dir = tmpdir("empty");
        let r = audit_one_with_attrs(&dir, false, |_| 0);
        assert_eq!(
            r.issues,
            vec![
                "ini 缺失".to_string(),
                "ico 缺失".to_string(),
                "文件夹属性 -（缺 R）".to_string(),
            ]
        );
        assert_eq!(r.suggested_fix, None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn audit_complete_folder_no_issues() {
        let dir = tmpdir("good");
        std::fs::write(dir.join("desktop.ini"), good_ini()).unwrap();
        std::fs::write(dir.join(".folder_icon.ico"), vec![0u8; 2048]).unwrap();
        std::fs::write(dir.join("cover.jpg"), vec![0u8; 100]).unwrap();
        let r = audit_one_with_attrs(&dir, true, |p| {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            match name {
                "desktop.ini" => ATTR_HIDDEN | ATTR_SYSTEM,
                ".folder_icon.ico" => ATTR_HIDDEN,
                _ => ATTR_READONLY,
            }
        });
        assert!(r.issues.is_empty());
        assert_eq!(r.suggested_fix, None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn audit_ini_missing_icon_resource_field() {
        let dir = tmpdir("nores");
        std::fs::write(
            dir.join("desktop.ini"),
            "[.ShellClassInfo]\r\nIconIndex=0\r\n",
        )
        .unwrap();
        std::fs::write(dir.join(".folder_icon.ico"), vec![0u8; 2048]).unwrap();
        let r = audit_one_with_attrs(&dir, false, |_| 0);
        assert!(
            r.issues
                .iter()
                .any(|i| i == "ini 缺 IconResource=.folder_icon.ico 字段"),
            "issues: {:?}",
            r.issues
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn audit_ico_missing() {
        let dir = tmpdir("noico");
        std::fs::write(dir.join("desktop.ini"), good_ini()).unwrap();
        let r = audit_one_with_attrs(&dir, false, |_| 0);
        assert!(
            r.issues.iter().any(|i| i == "ico 缺失"),
            "issues: {:?}",
            r.issues
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn audit_ico_too_small() {
        let dir = tmpdir("small");
        std::fs::write(dir.join("desktop.ini"), good_ini()).unwrap();
        std::fs::write(dir.join(".folder_icon.ico"), vec![0u8; 512]).unwrap();
        let r = audit_one_with_attrs(&dir, false, |_| 0);
        assert!(
            r.issues
                .iter()
                .any(|i| i.contains("ico 过小（<1KB，实际 512B）")),
            "issues: {:?}",
            r.issues
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn audit_attr_missing_hs() {
        let dir = tmpdir("attrs");
        std::fs::write(dir.join("desktop.ini"), good_ini()).unwrap();
        std::fs::write(dir.join(".folder_icon.ico"), vec![0u8; 2048]).unwrap();
        // ini 缺 S、ico 缺 H、文件夹缺 R。
        let r = audit_one_with_attrs(&dir, false, |p| {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            match name {
                "desktop.ini" => ATTR_HIDDEN,
                ".folder_icon.ico" => ATTR_SYSTEM,
                _ => 0,
            }
        });
        assert!(
            r.issues.iter().any(|i| i == "ini 属性 H（缺 H/S）"),
            "issues: {:?}",
            r.issues
        );
        assert!(
            r.issues.iter().any(|i| i == "ico 属性 S（缺 H）"),
            "issues: {:?}",
            r.issues
        );
        assert!(
            r.issues.iter().any(|i| i == "文件夹属性 -（缺 R）"),
            "issues: {:?}",
            r.issues
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn audit_fix_rewrite_when_cover() {
        let dir = tmpdir("fix_cover");
        std::fs::write(dir.join("cover.jpg"), vec![0u8; 10]).unwrap();
        let r = audit_one_with_attrs(&dir, true, |_| 0);
        assert_eq!(r.suggested_fix, Some(FixAction::Rewrite));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn audit_fix_needs_cover() {
        let dir = tmpdir("fix_nocover");
        let r = audit_one_with_attrs(&dir, true, |_| 0);
        assert_eq!(r.suggested_fix, Some(FixAction::NeedsCover));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn audit_fix_none_when_no_fix() {
        let dir = tmpdir("nofix");
        let r = audit_one_with_attrs(&dir, false, |_| 0);
        assert_eq!(r.suggested_fix, None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn make_id_dir(base: &Path, name: &str) -> PathBuf {
        let d = base.join(name);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn make_lib(root: &Path, cat: &str, id: &str, name: &str) -> PathBuf {
        let d = root.join(cat).join(format!("{id}_{name}"));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn cached_library_lists_and_persists_index() {
        let base = tmpdir("lib-cache");
        make_lib(&base, "3D服饰", "1234567", "Dress");
        make_lib(&base, "3D发型", "2345678", "Hair");
        let cache = base.join("idx.json");

        let first = list_library_cached(&base, Some(&cache), false);
        assert_eq!(first.len(), 2);
        assert_eq!(first[0].id, "1234567");
        assert_eq!(first[0].category, "3D服饰");
        assert_eq!(first[1].category, "3D发型");
        assert!(cache.is_file(), "索引应落盘");

        let second = list_library_cached(&base, Some(&cache), false);
        assert_eq!(second, first);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 往缓存里塞一条磁盘上不存在的条目：分类目录 mtime 未变时指纹命中，
    /// 结果应包含它——以此证明走的是缓存而非重扫。
    #[test]
    fn cached_library_trusts_index_when_fingerprint_matches() {
        let base = tmpdir("lib-trust");
        make_lib(&base, "3D服饰", "1234567", "Dress");
        let cache = base.join("idx.json");
        let _ = list_library_cached(&base, Some(&cache), false);

        let mut v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&cache).unwrap()).unwrap();
        v["categories"]["3D服饰"]["items"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({ "id": "9999999", "name": "Ghost", "dir": "9999999_Ghost" }));
        std::fs::write(&cache, serde_json::to_string(&v).unwrap()).unwrap();

        let out = list_library_cached(&base, Some(&cache), false);
        assert!(out.iter().any(|i| i.id == "9999999"), "应采信缓存");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 形态齐全的库：覆盖会被「只扫 `{id}_{name}` 两层」吞掉的三种情形——
    /// 非下划线分隔符、嵌套商品目录、点前缀隐藏目录。
    fn make_realistic_lib(root: &Path) {
        // 分隔符各异：ID_DIR_RE 允许全角空格 / 全角连字符 / 日文长音，且可重复。
        // 只要按 `{id}_{name}` 反推目录名，这三条的路径就全部指向不存在的位置。
        std::fs::create_dir_all(root.join("3D服饰").join("1234567-Dress")).unwrap();
        std::fs::create_dir_all(root.join("3D服饰").join("2345678　Hair")).unwrap();
        std::fs::create_dir_all(root.join("3D服饰").join("4567890ーーFoo")).unwrap();
        // 嵌套：类目取 ID 目录的父目录名，此处是「子分类」而非 root 的一级子目录。
        std::fs::create_dir_all(root.join("3D服饰").join("子分类").join("5678901_Nested")).unwrap();
        std::fs::create_dir_all(root.join("3D工具").join("6789012_Tool")).unwrap();
        // 点前缀隐藏目录不得列出（Windows 隐藏属性同理，但测试里不好造）。
        std::fs::create_dir_all(root.join(".hidden").join("1111111_Ghost")).unwrap();
    }

    /// 差分：`list_library_cached` 的结果集必须与 `list_library` 完全一致。
    ///
    /// 换遍历实现只为提速，对外契约没变——这是防止「为了快而悄悄少列几条」的唯一
    /// 屏障。现有测试全用 `make_lib` 造 `{id}_{name}` 两层目录，上面三种形态一个都
    /// 盖不住，所以单独造一个形态齐全的库来对拍。
    #[test]
    fn cached_matches_scan_library() {
        let base = tmpdir("lib-diff");
        make_realistic_lib(&base);
        let cache = base.join("idx.json");

        let expected = list_library(&base);
        let got = list_library_cached(&base, Some(&cache), false);
        // 第二次命中索引，结果不得与首次不同（缓存不得引入偏差）。
        let got_cached = list_library_cached(&base, Some(&cache), false);

        assert_eq!(
            got.len(),
            expected.len(),
            "条目数不一致\n期望 {expected:?}\n实际 {got:?}"
        );
        for (a, b) in got.iter().zip(expected.iter()) {
            assert_eq!(a.id, b.id);
            assert_eq!(a.name, b.name);
            assert_eq!(a.category, b.category);
            assert_eq!(a.path, b.path);
            // 路径必须真实存在：CLI 的 `path`、MCP 的 `LibraryRow.path`、GUI 的
            // `preview_dir` / `revealItemInDir` 都直接拿它去访问磁盘。
            assert!(a.path.is_dir(), "路径不存在：{}", a.path.display());
        }
        assert_eq!(got_cached, got, "命中索引后结果发生了变化");
        assert!(!got.iter().any(|i| i.id == "1111111"), "隐藏目录不得列出");
        assert!(
            got.iter().any(|i| i.id == "5678901"),
            "嵌套商品目录不得丢失"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 分类目录增删商品会改其 mtime，据此触发该分类重扫。
    #[test]
    fn cached_library_detects_new_item_via_dir_mtime() {
        let base = tmpdir("lib-new");
        make_lib(&base, "3D服饰", "1234567", "Dress");
        let cache = base.join("idx.json");
        assert_eq!(list_library_cached(&base, Some(&cache), false).len(), 1);

        std::thread::sleep(std::time::Duration::from_millis(30));
        make_lib(&base, "3D服饰", "2345678", "Skirt");
        let out = list_library_cached(&base, Some(&cache), false);
        assert_eq!(out.len(), 2, "新增商品应被察觉");
        assert!(out.iter().any(|i| i.id == "2345678"));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn cached_library_force_ignores_index() {
        let base = tmpdir("lib-force");
        make_lib(&base, "3D服饰", "1234567", "Dress");
        let cache = base.join("idx.json");
        let _ = list_library_cached(&base, Some(&cache), false);

        let mut v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&cache).unwrap()).unwrap();
        v["categories"]["3D服饰"]["items"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({ "id": "9999999", "name": "Ghost", "dir": "9999999_Ghost" }));
        std::fs::write(&cache, serde_json::to_string(&v).unwrap()).unwrap();

        let out = list_library_cached(&base, Some(&cache), true);
        assert!(!out.iter().any(|i| i.id == "9999999"), "force 应丢弃缓存");
        assert_eq!(out.len(), 1);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 换了库根目录时不得复用旧缓存，否则条目会张冠李戴。
    #[test]
    fn cached_library_ignores_foreign_root() {
        let base = tmpdir("lib-root");
        make_lib(&base, "3D服饰", "1234567", "Dress");
        let cache = base.join("idx.json");
        let _ = list_library_cached(&base, Some(&cache), false);

        let base2 = tmpdir("lib-root2");
        make_lib(&base2, "3D工具", "3456789", "Tool");
        let out = list_library_cached(&base2, Some(&cache), false);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].id, "3456789");
        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&base2);
    }

    /// 列库存不该做三件套 stat：缺封面/图标/ini 的商品照常列出。
    #[test]
    fn cached_library_lists_without_sidecar_checks() {
        let base = tmpdir("lib-nosidecar");
        make_lib(&base, "3D服饰", "1234567", "NoCoverNoIcon");
        let cache = base.join("idx.json");
        let out = list_library_cached(&base, Some(&cache), false);
        assert_eq!(out.len(), 1);
        assert!(!out[0].path.join(COVER_FILENAME).exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 同一个库的不同写法必须归一到同一个归属键：否则换一种写法就被判成换了库，
    /// 每次全扫，而且两种写法互相覆盖同一份缓存、永远不命中。
    #[test]
    fn root_key_normalizes_equivalent_forms() {
        let plain = root_key_of(Path::new(r"G:\Lin_File\BOOTH"));
        assert_eq!(plain, root_key_of(Path::new(r"G:\Lin_File\BOOTH\")));
        assert_eq!(plain, root_key_of(Path::new(r"\\?\G:\Lin_File\BOOTH")));
        if cfg!(windows) {
            assert_eq!(plain, root_key_of(Path::new(r"g:\lin_file\booth")));
        }
    }

    /// 落盘不得留下 tmp：临时名带上进程号与序号后，残留件不再互相覆盖，
    /// 不清理就会在配置目录里越积越多。
    #[test]
    fn write_index_atomic_leaves_no_tmp() {
        let base = tmpdir("lib-atomic");
        let cache = base.join("library-index.json");
        let index = LibraryIndex {
            root: "r".to_string(),
            categories: BTreeMap::new(),
        };
        write_index_atomic(Some(cache.as_path()), &index);
        write_index_atomic(Some(cache.as_path()), &index);
        assert!(cache.is_file(), "索引应落盘");
        assert_eq!(
            std::fs::read_to_string(&cache).unwrap(),
            serde_json::to_string(&index).unwrap()
        );
        let leftovers: Vec<String> = std::fs::read_dir(&base)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "残留 tmp: {leftovers:?}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn scan_library_normal_dir() {
        let base = tmpdir("scan_ok");
        let d = make_id_dir(&base, "1234567_メカ弾");
        std::fs::write(d.join("cover.jpg"), vec![0u8; 100]).unwrap();
        std::fs::write(d.join(".folder_icon.ico"), vec![0u8; 2048]).unwrap();
        std::fs::write(d.join("desktop.ini"), good_ini()).unwrap();
        let out = scan_library(&base);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].id, "1234567");
        assert_eq!(out[0].name, "メカ弾");
        assert!(out[0].missing.is_empty());
        assert_eq!(out[0].local_tag, "");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn scan_library_missing_cover() {
        let base = tmpdir("scan_nocover");
        let d = make_id_dir(&base, "1234567_无封面");
        std::fs::write(d.join(".folder_icon.ico"), vec![0u8; 2048]).unwrap();
        std::fs::write(d.join("desktop.ini"), good_ini()).unwrap();
        let out = scan_library(&base);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].missing, vec!["封面"]);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn scan_library_missing_icon() {
        let base = tmpdir("scan_noicon");
        let d = make_id_dir(&base, "1234567_无图标");
        std::fs::write(d.join("cover.jpg"), vec![0u8; 100]).unwrap();
        std::fs::write(d.join("desktop.ini"), good_ini()).unwrap();
        let out = scan_library(&base);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].missing, vec!["图标"]);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn scan_library_missing_ini() {
        let base = tmpdir("scan_noini");
        let d = make_id_dir(&base, "1234567_无ini");
        std::fs::write(d.join("cover.jpg"), vec![0u8; 100]).unwrap();
        std::fs::write(d.join(".folder_icon.ico"), vec![0u8; 2048]).unwrap();
        let out = scan_library(&base);
        assert_eq!(out.len(), 1);
        if cfg!(target_os = "macos") {
            assert!(out[0].missing.is_empty());
        } else {
            assert_eq!(out[0].missing, vec!["ini"]);
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn scan_library_missing_all() {
        let base = tmpdir("scan_none");
        make_id_dir(&base, "1234567_全缺");
        let out = scan_library(&base);
        assert_eq!(out.len(), 1);
        if cfg!(target_os = "macos") {
            assert_eq!(out[0].missing, vec!["封面", "图标"]);
        } else {
            assert_eq!(out[0].missing, vec!["封面", "图标", "ini"]);
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn scan_library_skips_non_id_dirs() {
        let base = tmpdir("scan_skip");
        make_id_dir(&base, "未分类");
        make_id_dir(&base, "1234567"); // 无分隔符
        make_id_dir(&base, "123456_短id");
        make_id_dir(&base, "12345678_长id");
        make_id_dir(&base, "abcdefg_非数字");
        let out = scan_library(&base);
        assert!(out.is_empty(), "out: {:?}", out);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn scan_library_separators() {
        let base = tmpdir("scan_sep");
        let seps = ["_", "-", " ", "　", "－", "ー"];
        for (i, s) in seps.iter().enumerate() {
            let id = format!("{i:07}");
            make_id_dir(&base, &format!("{id}{s}名称"));
        }
        let out = scan_library(&base);
        assert_eq!(out.len(), seps.len(), "out: {:?}", out);
        for (i, d) in out.iter().enumerate() {
            assert_eq!(d.id, format!("{i:07}"), "{d:?}");
            assert_eq!(d.name, "名称", "{d:?}");
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn scan_library_recurses_nested() {
        let base = tmpdir("scan_nest");
        let nested = base.join("分类").join("子分类");
        std::fs::create_dir_all(&nested).unwrap();
        let d = nested.join("2222222_深层");
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("cover.jpg"), vec![0u8; 100]).unwrap();
        std::fs::write(d.join(".folder_icon.ico"), vec![0u8; 2048]).unwrap();
        std::fs::write(d.join("desktop.ini"), good_ini()).unwrap();
        let out = scan_library(&base);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].id, "2222222");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn scan_library_skips_hidden_dirs() {
        let base = tmpdir("scan_hidden");
        let hidden = make_id_dir(&base, ".1234567_隐藏");
        std::fs::write(hidden.join("cover.jpg"), vec![0u8; 100]).unwrap();
        let out = scan_library(&base);
        assert!(out.is_empty(), "out: {:?}", out);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn scan_library_extracts_local_tag() {
        let base = tmpdir("scan_tag");
        make_id_dir(&base, "1234567_メカ弾v2_商品");
        let out = scan_library(&base);
        assert_eq!(out[0].local_tag, "Ver_2");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn audit_tree_reports_only_problem_dirs() {
        let base = tmpdir("tree");
        let cat = base.join("3D模型");
        let good = cat.join("1111111_good");
        let bad = cat.join("2222222_bad");
        let hidden_cat = base.join(".hidden_cat");
        std::fs::create_dir_all(&good).unwrap();
        std::fs::create_dir_all(&bad).unwrap();
        std::fs::create_dir_all(&hidden_cat).unwrap();
        std::fs::write(good.join("desktop.ini"), good_ini()).unwrap();
        std::fs::write(good.join(".folder_icon.ico"), vec![0u8; 2048]).unwrap();
        // bad 与隐藏目录均为空；隐藏目录应被跳过。
        let results = audit_tree_with_attrs(&base, true, |p| {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            match name {
                "desktop.ini" => ATTR_HIDDEN | ATTR_SYSTEM,
                ".folder_icon.ico" => ATTR_HIDDEN,
                "1111111_good" => ATTR_READONLY,
                ".hidden_cat" => ATTR_HIDDEN,
                _ => 0,
            }
        });
        assert_eq!(results.len(), 1, "results: {:?}", results);
        assert_eq!(results[0].dir, bad);
        assert!(results[0].issues.iter().any(|i| i == "ini 缺失"));
        assert_eq!(results[0].suggested_fix, Some(FixAction::NeedsCover));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn audit_tree_macos_skips_hidden_and_reports_missing_icon() {
        let base = tmpdir("tree_mac");
        let cat = base.join("3D模型");
        let good = cat.join("1111111_good");
        let bad = cat.join("2222222_bad");
        let hidden_cat = base.join(".hidden_cat");
        std::fs::create_dir_all(&good).unwrap();
        std::fs::create_dir_all(&bad).unwrap();
        std::fs::create_dir_all(&hidden_cat).unwrap();
        std::fs::write(good.join("cover.jpg"), vec![0u8; 100]).unwrap();
        std::fs::write(good.join(".folder_icon.png"), [0u8; 8]).unwrap();
        let results = audit_tree_with_fix(&base, true);
        assert_eq!(results.len(), 1, "results: {:?}", results);
        assert_eq!(results[0].dir, bad);
        assert!(
            results[0]
                .issues
                .iter()
                .any(|i| i == "Finder 自定义图标缺失")
        );
        assert_eq!(results[0].suggested_fix, Some(FixAction::NeedsCover));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn scan_library_skips_symlink_cycles() {
        let base = tmpdir("scan_cycle");
        make_id_dir(&base, "1234567_商品");
        std::os::unix::fs::symlink(&base, base.join("cycle")).unwrap();

        let out = scan_library(&base);

        assert_eq!(out.len(), 1, "out: {out:?}");
        let _ = std::fs::remove_dir_all(&base);
    }

    fn json_item(name: &str) -> crate::fetch::ItemJson {
        crate::fetch::ItemJson {
            name: name.to_string(),
            ..crate::fetch::ItemJson::default()
        }
    }

    fn json_item_files(name: &str, files: &[(&str, &str)]) -> crate::fetch::ItemJson {
        crate::fetch::ItemJson {
            name: name.to_string(),
            variations: vec![crate::fetch::VariationJson {
                price: Some(0),
                downloadable: Some(crate::fetch::DownloadableJson {
                    no_musics: files
                        .iter()
                        .map(|(u, n)| crate::fetch::DownloadFileJson {
                            url: u.to_string(),
                            name: n.to_string(),
                            ..crate::fetch::DownloadFileJson::default()
                        })
                        .collect(),
                    musics: vec![],
                }),
                ..crate::fetch::VariationJson::default()
            }],
            ..crate::fetch::ItemJson::default()
        }
    }

    /// 按扩展名写真实可解析的包：完整性校验会拒绝仅含魔数的假包，
    /// 测试内的"已存在"必须站得住校验，否则会被当成待重下的损坏文件。
    fn write_pkg(dir: &Path, name: &str) {
        let lower = name.to_ascii_lowercase();
        let bytes = if lower.ends_with(".unitypackage") {
            minimal_unitypackage()
        } else if lower.ends_with(".zip") {
            minimal_zip()
        } else {
            b"PK\x03\x04".to_vec()
        };
        std::fs::write(dir.join(name), &bytes).unwrap();
    }

    fn minimal_zip() -> Vec<u8> {
        use std::io::Write;
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut buf);
            let o = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            w.start_file("a.txt", o).unwrap();
            w.write_all(b"x").unwrap();
            w.finish().unwrap();
        }
        buf.into_inner()
    }

    fn minimal_unitypackage() -> Vec<u8> {
        use std::io::Write;
        let mut tar_buf = Vec::new();
        {
            let mut b = tar::Builder::new(&mut tar_buf);
            let mut h = tar::Header::new_gnu();
            let data = b"Assets/X.prefab";
            h.set_size(data.len() as u64);
            h.set_cksum();
            b.append_data(&mut h, "guid/pathname", &data[..]).unwrap();
            b.finish().unwrap();
        }
        let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        e.write_all(&tar_buf).unwrap();
        e.finish().unwrap()
    }

    #[test]
    fn ver_gt_basic() {
        assert!(ver_gt("1.0", "0.9"));
        assert!(!ver_gt("0.9", "1.0"));
        assert!(!ver_gt("1.0", "1.0"));
        assert!(ver_gt("2.0", "1.9"));
    }

    #[test]
    fn ver_gt_empty() {
        assert!(!ver_gt("", "1.0"));
        assert!(!ver_gt("1.0", ""));
        assert!(!ver_gt("", ""));
    }

    #[test]
    fn ver_gt_multi_segment() {
        assert!(ver_gt("1.0.1", "1.0"));
        assert!(!ver_gt("1.0", "1.0.1"));
        assert!(!ver_gt("1.0.2", "1.0.10"));
        assert!(ver_gt("1.0.10", "1.0.9"));
    }

    #[test]
    fn ver_gt_padding_zero() {
        assert!(ver_gt("1.5.1", "1.5"));
        assert!(!ver_gt("1.5", "1.5.0"));
        assert!(!ver_gt("Ver_2.00", "Ver_2"));
    }

    #[test]
    fn ver_gt_first_number_segment() {
        assert!(ver_gt("v3.0", "名前0.5"));
        assert!(!ver_gt("名前0.5", "v3.0"));
    }

    #[test]
    fn version_audit_reports_updateable() {
        let base = tmpdir("va_update");
        let d1 = make_id_dir(&base, "1111111_雪女");
        write_pkg(&d1, "雪女v1.unitypackage");
        let d2 = make_id_dir(&base, "2222222_メカ");
        write_pkg(&d2, "メカv3.unitypackage");
        let out = version_audit(&base, |id| match id {
            "1111111" => Some(json_item_files(
                "雪女",
                &[("https://u/2", "雪女v2.unitypackage")],
            )),
            "2222222" => Some(json_item_files(
                "メカ",
                &[("https://u/3", "メカv3.unitypackage")],
            )),
            _ => None,
        });
        assert_eq!(out.len(), 1, "out: {:?}", out);
        assert_eq!(out[0].id, "1111111");
        assert_eq!(out[0].local_tag, "Ver_1");
        assert_eq!(out[0].official_tag, "Ver_2");
        assert_eq!(out[0].missing, 1);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn version_audit_no_version_skipped() {
        let base = tmpdir("va_nover");
        make_id_dir(&base, "3333333_无版本");
        make_id_dir(&base, "4444444_plain");
        let out = version_audit(&base, |_| Some(json_item("无版本商品")));
        assert!(out.is_empty(), "out: {:?}", out);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 抽样表：商品名版本 / 本地文件名版本 / 旧巡检(目录名 vs 商品名) / 新判定。
    /// 文件名版本覆盖更好（商品名无版本时旧公式漏报），故采用新公式。
    #[test]
    fn version_sample_filename_covers_better() {
        struct Row {
            id: &'static str,
            dir: &'static str,
            local_file: Option<&'static str>,
            product: &'static str,
            remote_file: Option<&'static str>,
            old_report: bool,
            new_report: bool,
        }
        let rows = [
            Row {
                id: "1000001",
                dir: "1000001_无版本目录",
                local_file: Some("pack_v1.unitypackage"),
                product: "无版本商品",
                remote_file: Some("pack_v2.unitypackage"),
                old_report: false,
                new_report: true,
            },
            Row {
                id: "1000002",
                dir: "1000002_目录v1",
                local_file: Some("pack.zip"),
                product: "商品v2",
                remote_file: Some("pack_v2.zip"),
                old_report: true,
                new_report: true,
            },
            Row {
                id: "1000003",
                dir: "1000003_目录v3",
                local_file: Some("pack_v3.unitypackage"),
                product: "商品v2",
                remote_file: Some("pack_v3.unitypackage"),
                old_report: false,
                new_report: false,
            },
            Row {
                id: "1000004",
                dir: "1000004_plain",
                local_file: None,
                product: "无版本",
                remote_file: None,
                old_report: false,
                new_report: false,
            },
            Row {
                id: "1000005",
                dir: "1000005_雪女v1",
                local_file: Some("雪女v1.unitypackage"),
                product: "雪女v2",
                remote_file: Some("雪女v2.unitypackage"),
                old_report: true,
                new_report: true,
            },
            Row {
                id: "1000006",
                dir: "1000006_メカ",
                local_file: Some("メカv1.01.unitypackage"),
                product: "メカ弾エフェクト",
                remote_file: Some("メカv2.00.unitypackage"),
                old_report: false,
                new_report: true,
            },
            Row {
                id: "1000007",
                dir: "1000007_Same",
                local_file: Some("item_v2.00.zip"),
                product: "Same v2",
                remote_file: Some("item_v2.zip"),
                old_report: false,
                new_report: false,
            },
            Row {
                id: "1000008",
                dir: "1000008_extra",
                local_file: Some("a_v1.zip"),
                product: "extra",
                remote_file: Some("b_v1.zip"),
                old_report: false,
                new_report: false,
            },
            Row {
                id: "1000009",
                dir: "1000009_缺文件",
                local_file: None,
                product: "缺文件",
                remote_file: Some("free_v1.zip"),
                old_report: false,
                new_report: true,
            },
            Row {
                id: "1000010",
                dir: "1000010_付费店",
                local_file: Some("paid_v1.zip"),
                product: "付费店v9",
                remote_file: None,
                old_report: false,
                new_report: false,
            },
            Row {
                id: "1000011",
                dir: "1000011_Lunaria",
                local_file: Some("LunariaPaperFan.unitypackage"),
                product: "Lunaria Paper Fan v2",
                remote_file: Some("LunariaPaperFan_v2.unitypackage"),
                old_report: false,
                new_report: true,
            },
            Row {
                id: "1000012",
                dir: "1000012_owl_v1",
                local_file: Some("owl.unitypackage"),
                product: "owl",
                remote_file: Some("owl.unitypackage"),
                old_report: false,
                new_report: false,
            },
            Row {
                id: "1000013",
                dir: "1000013_shader",
                local_file: Some("shader_1.2.unitypackage"),
                product: "shader 1.2",
                remote_file: Some("shader_1.3.unitypackage"),
                old_report: false,
                new_report: true,
            },
            Row {
                id: "1000014",
                dir: "1000014_world_v10",
                local_file: Some("world_v10.unitypackage"),
                product: "world v9",
                remote_file: Some("world_v10.unitypackage"),
                old_report: false,
                new_report: false,
            },
            Row {
                id: "1000015",
                dir: "1000015_hair",
                local_file: Some("hair.fbx"),
                product: "hair v3",
                remote_file: Some("hair_v3.fbx"),
                old_report: false,
                new_report: true,
            },
            Row {
                id: "1000016",
                dir: "1000016_avatarv1",
                local_file: Some("avatar_v1.unitypackage"),
                product: "avatar",
                remote_file: Some("avatar_v1.unitypackage"),
                old_report: false,
                new_report: false,
            },
            Row {
                id: "1000017",
                dir: "1000017_fx",
                local_file: Some("fx_v0.9.unitypackage"),
                product: "fx",
                remote_file: Some("fx_v1.0.unitypackage"),
                old_report: false,
                new_report: true,
            },
            Row {
                id: "1000018",
                dir: "1000018_tool_v2",
                local_file: None,
                product: "tool v2",
                remote_file: Some("tool_v2.zip"),
                old_report: false,
                new_report: true,
            },
            Row {
                id: "1000019",
                dir: "1000019_music",
                local_file: Some("music_v1.wav"),
                product: "music v1",
                remote_file: Some("music_v1.wav"),
                old_report: false,
                new_report: false,
            },
            Row {
                id: "1000020",
                dir: "1000020_cloth_v1",
                local_file: Some("cloth_v1.unitypackage"),
                product: "cloth v1",
                remote_file: Some("cloth_v2.unitypackage"),
                old_report: false,
                new_report: true,
            },
        ];
        assert_eq!(rows.len(), 20);
        let base = tmpdir("va_sample20");
        for row in &rows {
            let dir = make_id_dir(&base, row.dir);
            if let Some(f) = row.local_file {
                write_pkg(&dir, f);
            }
        }
        let out = version_audit(&base, |id| {
            let row = rows.iter().find(|r| r.id == id)?;
            Some(match row.remote_file {
                Some(f) => json_item_files(row.product, &[("https://u/x", f)]),
                None => json_item(row.product),
            })
        });
        let got: std::collections::HashSet<_> = out.iter().map(|v| v.id.as_str()).collect();
        let mut old_hits = 0usize;
        let mut new_hits = 0usize;
        for row in &rows {
            let old = crate::version::ver_gt(
                &crate::clean::extract_version_tag(row.product),
                &crate::clean::extract_version_tag(row.dir),
            );
            assert_eq!(old, row.old_report, "old formula {}", row.id);
            assert_eq!(
                got.contains(row.id),
                row.new_report,
                "new formula {}",
                row.id
            );
            if row.old_report {
                old_hits += 1;
            }
            if row.new_report {
                new_hits += 1;
            }
        }
        assert!(
            new_hits > old_hits,
            "filename cover {new_hits} > name cover {old_hits}"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn list_library_uses_parent_as_category() {
        let base = tmpdir("lib_cat");
        let cat = base.join("3D服饰");
        std::fs::create_dir_all(&cat).unwrap();
        make_id_dir(&cat, "1234567_Dress");
        let out = list_library(&base);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].id, "1234567");
        assert_eq!(out[0].category, "3D服饰");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn version_audit_empty_library() {
        let base = tmpdir("va_empty");
        let out = version_audit(&base, |_| Some(json_item("雪女Ver_2")));
        assert!(out.is_empty());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn version_audit_fetch_none_skipped() {
        let base = tmpdir("va_none");
        make_id_dir(&base, "5555555_脱机");
        let out = version_audit(&base, |_| None);
        assert!(out.is_empty());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn version_audit_with_progress_emits_and_collects() {
        let base = tmpdir("vap_emit");
        let d1 = make_id_dir(&base, "1111111_雪女");
        write_pkg(&d1, "雪女v1.unitypackage");
        let d2 = make_id_dir(&base, "2222222_メカ");
        write_pkg(&d2, "メカv3.unitypackage");
        let mut compared = Vec::new();
        let out = version_audit_with_progress(
            &base,
            0.0,
            |id| match id {
                "1111111" => Ok(json_item_files(
                    "雪女",
                    &[("https://u/2", "雪女v2.unitypackage")],
                )),
                "2222222" => Ok(json_item_files(
                    "メカ",
                    &[("https://u/3", "メカv3.unitypackage")],
                )),
                _ => Err("404".to_string()),
            },
            |evt| {
                if let VersionEvent::Compared {
                    dir,
                    official,
                    updateable,
                    ..
                } = evt
                {
                    compared.push((dir.id.clone(), official.to_string(), updateable));
                }
                true
            },
        );
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].id, "1111111");
        assert_eq!(
            compared,
            vec![
                ("1111111".to_string(), "Ver_2".to_string(), true),
                ("2222222".to_string(), "Ver_3".to_string(), false),
            ]
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn version_audit_with_progress_abort_stops_loop() {
        let base = tmpdir("vap_abort");
        make_id_dir(&base, "1111111_雪女v1");
        make_id_dir(&base, "2222222_メカv3");
        let mut visited = Vec::new();
        let out = version_audit_with_progress(
            &base,
            0.0,
            |id| match id {
                "1111111" => Ok(json_item("雪女v2")),
                "2222222" => Ok(json_item("メカv2")),
                _ => Err("404".to_string()),
            },
            |evt| {
                if let VersionEvent::Compared { dir, .. } = evt {
                    visited.push(dir.id.clone());
                    // 首个 Compared 即返回 false 以终止循环，后续项（2222222）不再处理。
                    return dir.id != "1111111";
                }
                true
            },
        );
        assert_eq!(visited, vec!["1111111".to_string()]);
        assert!(out.is_empty(), "out: {:?}", out);
        let _ = std::fs::remove_dir_all(&base);
    }

    fn json_item_cat(cat: &str) -> crate::fetch::ItemJson {
        crate::fetch::ItemJson {
            name: "商品".to_string(),
            category: crate::fetch::CategoryJson {
                name: cat.to_string(),
                parent: None,
            },
            ..crate::fetch::ItemJson::default()
        }
    }

    #[test]
    fn mismatch_audit_reports_wrong_category() {
        let base = tmpdir("ma_wrong");
        let cat = base.join("3D模型");
        std::fs::create_dir_all(&cat).unwrap();
        make_id_dir(&cat, "1111111_错位");
        let out = mismatch_audit(&base, 0.0, |id| match id {
            "1111111" => Some(json_item_cat("髪")),
            _ => None,
        });
        assert_eq!(out.len(), 1, "out: {:?}", out);
        assert_eq!(out[0].id, "1111111");
        assert_eq!(out[0].wrong_cat, "3D模型");
        assert_eq!(out[0].dest_cat, "3D发型");
        assert_eq!(out[0].path, cat.join("1111111_错位").display().to_string());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn mismatch_audit_skips_correct_category() {
        let base = tmpdir("ma_ok");
        let cat = base.join("3D发型");
        std::fs::create_dir_all(&cat).unwrap();
        make_id_dir(&cat, "2222222_正确");
        let out = mismatch_audit(&base, 0.0, |id| match id {
            "2222222" => Some(json_item_cat("髪")),
            _ => None,
        });
        assert!(out.is_empty(), "out: {:?}", out);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn mismatch_audit_skips_uncategorized() {
        let base = tmpdir("ma_uncat");
        let cat = base.join("3D模型");
        std::fs::create_dir_all(&cat).unwrap();
        make_id_dir(&cat, "3333333_未分类");
        let out = mismatch_audit(&base, 0.0, |id| match id {
            "3333333" => Some(json_item_cat("")),
            _ => None,
        });
        assert!(out.is_empty(), "out: {:?}", out);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn mismatch_audit_uses_parent_classify() {
        let base = tmpdir("ma_parent");
        let cat = base.join("3D模型");
        std::fs::create_dir_all(&cat).unwrap();
        make_id_dir(&cat, "4444444_带父类");
        let item = crate::fetch::ItemJson {
            name: "商品".to_string(),
            category: crate::fetch::CategoryJson {
                name: "衣装".to_string(),
                parent: Some(crate::fetch::ParentCategory {
                    name: "3Dモデル".to_string(),
                }),
            },
            ..crate::fetch::ItemJson::default()
        };
        let out = mismatch_audit(&base, 0.0, |id| {
            if id == "4444444" {
                Some(item.clone())
            } else {
                None
            }
        });
        assert_eq!(out.len(), 1, "out: {:?}", out);
        assert_eq!(out[0].wrong_cat, "3D模型");
        assert_eq!(out[0].dest_cat, "3D服饰");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn mismatch_audit_empty_library() {
        let base = tmpdir("ma_empty");
        let out = mismatch_audit(&base, 0.0, |_| Some(json_item_cat("髪")));
        assert!(out.is_empty());
        let _ = std::fs::remove_dir_all(&base);
    }
}
