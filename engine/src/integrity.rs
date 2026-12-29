//! 本地压缩包完整性校验：识别中断下载残留的半截文件。
//!
//! 「存在且非空且非 HTML 伪装即有效」这一幂等契约不足以排除半截文件：
//! 断下载留下的 zip/unitypackage size>0 且魔数正常，会被判为已完成而永久跳过，
//! 换节点或换代理重跑仍不重下。故按结构补一层真实校验。
//!
//! 两类格式的判据完全不同。zip 的中央目录（EOCD）位于物理文件末尾，能定位即证
//! 前缀完整，且列表读取不解码任何条目；unitypackage 是 gzip+tar 流，无尾置索引，
//! 截断只能靠顺序解压到流末尾才能发现。
//!
//! 格式按扩展名分派（与库内 `ID_标题` 命名契约一致）：rar/7z 等无内置解析器，
//! 判为无法判定而非损坏——宁可漏报，不可误报。若将来接入 7z 解析，
//! 未知压缩法导致的失败同样应落在无法判定一侧。

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tar::Archive;

/// 可解析的扩展名。取小写且不含点：`Path::extension()` 返回的是 `zip` 而非 `.zip`。
const CHECKABLE_EXTS: [&str; 2] = ["zip", "unitypackage"];

/// zip 通用标志位 bit 11 = LanguageEncoding（EFS）：置位即条目名按 UTF-8 编码。
///
/// zip 9 移除了 `ZipFileData.is_utf8` 字段，且 `ZipFlags` 未公开导出
/// （`format` 是私有模块），只能按 APPNOTE 4.4.4 直接读位。
const FLAG_LANGUAGE_ENCODING: u16 = 0x0800;

/// 预览默认条目上限：GUI 只需看清单，数千条目全量回传无意义。
pub const PREVIEW_LIMIT: usize = 500;

/// 单张预览图提取上限（8 MiB，防 zip/gzip 炸弹）。
pub const MAX_SINGLE_PREVIEW_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_TEXT_PREVIEW_BYTES: usize = 256 * 1024;
pub const MAX_NESTED_ARCHIVE_BYTES: u64 = 512 * 1024 * 1024;

/// 单次树形预览顺带提取预览图的总预算上限（64 MiB）。
pub const MAX_TOTAL_PREVIEW_BYTES: usize = 64 * 1024 * 1024;

/// 树形预览归档条目数上限（防超大归档 OOM）。
pub const MAX_ARCHIVE_ENTRIES: usize = 50_000;

/// 预览图缓存目录总容量上限（256 MiB，超出按 LRU 回收）。
pub const MAX_CACHE_DIR_BYTES: u64 = 256 * 1024 * 1024;

/// unitypackage `pathname` 条目单条上限（16 KiB，防伪造超大 pathname 炸弹）。
const MAX_PATHNAME_BYTES: usize = 16 * 1024;

/// 预览图可识别的图像扩展名（小写、不含点）。
const IMAGE_EXTS: [&str; 6] = ["png", "jpg", "jpeg", "webp", "gif", "bmp"];

/// 缓存检索候选扩展名顺序。
const CACHE_LOOKUP_EXTS: [&str; 7] = ["png", "jpg", "jpeg", "webp", "gif", "bmp", "bin"];

/// 树形资产预览的输入条目。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AssetTreeEntry {
    pub path: String,
    pub size: u64,
    pub is_dir: bool,
    pub guid: Option<String>,
    pub has_preview: bool,
    pub preview_key: Option<String>,
}

/// 压缩包目录树节点（供前端可折叠目录树与缩略图灯箱消费）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AssetTreeNode {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub guid: Option<String>,
    pub has_preview: bool,
    pub is_image: bool,
    pub preview_key: Option<String>,
    pub children: Vec<AssetTreeNode>,
}

/// 压缩包树形预览结果（含单次遍历顺带缓存的预览图路径映射）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchiveTreePreview {
    pub path: PathBuf,
    pub format: String,
    pub total_entries: usize,
    pub truncated: bool,
    pub tree: Vec<AssetTreeNode>,
    pub cached_previews: HashMap<String, PathBuf>,
}

/// 压缩包内单个条目摘要（预览用，不含内容）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EntryInfo {
    /// 归档内路径。unitypackage 为 `Assets/...` 形式。
    pub name: String,
    /// 未压缩字节数。
    pub size: u64,
    /// 压缩后字节数；tar 无此概念时为 `None`。
    pub compressed_size: Option<u64>,
    /// 压缩方法名；tar 恒为 `tar`。
    pub method: String,
}

/// 压缩包预览结果。
#[derive(Debug, Clone)]
pub struct ArchivePreview {
    pub path: PathBuf,
    /// `zip` / `unitypackage`。
    pub format: String,
    /// 条目总数；`truncated` 为真时大于 `entries.len()`。
    pub total_entries: usize,
    /// 仅返回前 `limit` 条时为真。
    pub truncated: bool,
    pub entries: Vec<EntryInfo>,
}

/// 本地包体检结论。
///
/// 三态而非二值：`Corrupt` 可安全覆盖用户既有文件，`Indeterminate` 不可以。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageHealth {
    /// 结构可解析，完好可用。
    Valid,
    /// 确证损坏：可解析格式校验失败，或文件为空/不可读。
    Corrupt,
    /// 无法判定：格式无内置解析器。不得据此覆盖文件。
    Indeterminate,
}

/// 归档内条目名的字节 → 字符串。
///
/// zip / tar 条目名的候选码页。
///
/// zip 不存码页：规范名义上是 CP437，实践中是**打包机的 ANSI 码页**
/// （日文 932 / 中文 936 / 西欧 1252），读取端无从直接判断。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NameEncoding {
    Utf8,
    /// 中文 Windows（GBK / CP936）。
    Gbk,
    /// 日文 Windows（Shift-JIS / CP932）。
    ShiftJis,
    /// 西欧 Windows-1252；zip 规范名义默认的 CP437 与之在 ASCII 区一致。
    Latin1,
}

/// 参与打分的候选（UTF-8 由标志位或字节合法性单独判定，不参与竞争）。
///
/// **顺序即平局时的优先级**。GBK 覆盖 0xC0–0xF7，Shift-JIS 字节落进去同样「解得出」
/// （变成汉字）且无解码错误，于是**全汉字的日文名**（如 `利用規約（日本語版）`，
/// 一个假名都没有）会与 GBK 打平——假名奖励在这类名字上失效。此时取 Shift-JIS：
/// - BOOTH 商品以日文占绝大多数；
/// - 中文包不会因此被带偏：常用汉字在 GBK 一级字库、首字节 0xB0–0xD7，落到
///   Shift-JIS 会进半角片假名区 `U+FF61–FF9F` 而被重罚，故中文包仍判 GBK
///   （`same_archive_entries_use_one_decoder` 即为该反向验证）。
const CODEPAGE_CANDIDATES: [NameEncoding; 3] = [
    NameEncoding::ShiftJis,
    NameEncoding::Gbk,
    NameEncoding::Latin1,
];

/// 解码报错的重罚：该码页打不出这些字节，几乎不可能是它。
const DECODE_ERROR_PENALTY: i64 = 1000;

impl NameEncoding {
    /// 按本码页解码；返回 `(文本, 是否出现解码错误)`。
    fn decode<'a>(&self, raw: &'a [u8]) -> (std::borrow::Cow<'a, str>, bool) {
        match self {
            NameEncoding::Utf8 => match std::str::from_utf8(raw) {
                Ok(s) => (std::borrow::Cow::Borrowed(s), false),
                Err(_) => (std::borrow::Cow::Borrowed(""), true),
            },
            NameEncoding::Gbk => {
                let (c, _, e) = encoding_rs::GBK.decode(raw);
                (c, e)
            }
            NameEncoding::ShiftJis => {
                let (c, _, e) = encoding_rs::SHIFT_JIS.decode(raw);
                (c, e)
            }
            NameEncoding::Latin1 => {
                let (c, _, e) = encoding_rs::WINDOWS_1252.decode(raw);
                (c, e)
            }
        }
    }
}

/// 解码结果的「可疑度」——**越高越不可能是对的码页**。
///
/// 判据都取自「正常文件名里不该大量出现」的字符：
/// - `U+FFFD` 替换字符：解码器打不出该字节序列的直证
/// - **半角片假名 `U+FF61–FF9F`**：Shift-JIS 被误用到非日文字节上的招牌产物，
///   `ﾄ｣ﾐﾍ` 这种串看着像日文，其实只是字节错位
/// - 控制字符：任何正确解码都几乎不会出现
/// - Latin-1 补充区 `U+00A0–FF`：`Ä£ÐÍ` 这类产物。西欧语言文件名确实会用到该区，
///   故权重低于前三者，只在成片出现时才主导
///
/// 反向**奖励**只有一项：全角假名 `U+3040–30FF`。日文名几乎必然含假名，而 GBK
/// 误读日文时会把假名字节解成汉字——这项奖励让日文包不会被判成中文码页。
fn suspicion(s: &str) -> i64 {
    let mut score = 0i64;
    for c in s.chars() {
        let u = c as u32;
        if u == 0xFFFD {
            score += 10;
        } else if (0xFF61..=0xFF9F).contains(&u) {
            score += 4;
        } else if u < 0x20 || u == 0x7F {
            score += 5;
        } else if (0xA0..=0xFF).contains(&u) {
            score += 2;
        } else if (0x3040..=0x30FF).contains(&u) {
            score -= 1;
        }
    }
    score
}

/// **按包**选定条目名解码器：对整批条目名的候选解码结果统一打分，取最优。
///
/// 为什么必须按包定一次：一个压缩包只有一个打包者、一种编码。逐条目「挑第一个
/// 不报错的解码器」会让同一个包内混用两套解码器——实测一个纯 GBK 包里同时出现了
/// Latin-1 产物（`Ä£ÐÍ/ÌùÍ¼/ÉíÌå.png`）与半角片假名产物（`ﾄ｣ﾐﾍ/ﾋｵﾃﾄｵｵ.txt`）。
/// 那已不是「少支持一种编码」，而是策略本身不成立。
fn pick_decoder(raws: &[&[u8]]) -> NameEncoding {
    if raws.is_empty() {
        return NameEncoding::Utf8;
    }
    let mut best = NameEncoding::Latin1;
    let mut best_score = i64::MAX;
    for cand in CODEPAGE_CANDIDATES {
        let mut score = 0i64;
        for raw in raws {
            let (cow, err) = cand.decode(raw);
            if err {
                score += DECODE_ERROR_PENALTY;
            }
            score += suspicion(&cow);
        }
        if score < best_score {
            best_score = score;
            best = cand;
        }
    }
    best
}

/// 单条目名解码（打分择优）。
///
/// 供无法按包统一收集的场景。**同批数据请优先用 [`pick_decoder`] 统一**——
/// 单条打分在个别条目上会因特征不足而摇摆。
///
/// 当前 lib 侧（zip / tar）都已改为按包统一，故此函数仅作测试入口与单条解码参考。
#[cfg(test)]
fn decode_name(raw: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(raw) {
        return s.to_string();
    }
    let (cow, _) = pick_decoder(&[raw]).decode(raw);
    cow.into_owned()
}

/// 小写扩展名（不含点）。
fn ext_of(path: &Path) -> Option<String> {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
}

/// 扩展名是否可解析。
pub fn is_checkable(path: &Path) -> bool {
    ext_of(path)
        .map(|e| CHECKABLE_EXTS.contains(&e.as_str()))
        .unwrap_or(false)
}

/// 包体检。
pub fn package_health(path: &Path) -> PackageHealth {
    package_health_of(path, path)
}

/// 按 `ext_source` 的扩展名分派，校验 `file` 的结构。
///
/// 供 `{dest}.part` 场景使用：扩展名落在目标名上，内容却还在临时文件里，
/// 直接对 `.part` 调用 `package_health` 会因扩展名不认识而恒判无法判定。
pub fn package_health_of(file: &Path, ext_source: &Path) -> PackageHealth {
    let Ok(meta) = std::fs::metadata(file) else {
        return PackageHealth::Corrupt;
    };
    if meta.len() == 0 {
        return PackageHealth::Corrupt;
    }
    let intact = match ext_of(ext_source).as_deref() {
        Some("zip") => zip_entries(file).is_some(),
        Some("unitypackage") => unitypackage_walk(file).is_some(),
        _ => return PackageHealth::Indeterminate,
    };
    if intact {
        PackageHealth::Valid
    } else {
        PackageHealth::Corrupt
    }
}

/// 是否确证损坏（无法判定不算损坏）。
pub fn is_corrupt_package(path: &Path) -> bool {
    matches!(package_health(path), PackageHealth::Corrupt)
}

/// zip 中央目录的条目列表；解析失败返回 `None`。
///
/// EOCD 位于物理文件末尾，`ZipArchive::new()` 能定位到它即证前缀完整，且该调用
/// **已经把完整中央目录读进内存**——enumerate 条目是零额外 I/O 的纯内存操作。
/// 故完整性判定与预览共用这一份解析结果（`package_health` 的 zip 分支即
/// `zip_entries(..).is_some()`），不存在「为了预览再解析一遍」。
///
/// 用 `by_index_raw` 只读 header、不建立解压器：未知压缩法与加密条目都不会让
/// 本函数失败（预览只列名与大小，不解内容）。
///
/// 已知取舍：中段位翻转需全量读条目 CRC 才能抓到，但那是介质损坏而非下载中断
/// （流式写入是单调拼接），不作为本判据目标。
pub fn zip_entries(path: &Path) -> Option<Vec<EntryInfo>> {
    // 标志位只能经公开 trait 取：`mod types` 是私有的、`ZipFileData` 字段是 `pub(crate)`。
    use zip::read::HasZipMetadata;

    let fh = std::fs::File::open(path).ok()?;
    let mut zip = zip::ZipArchive::new(fh).ok()?;
    let n = zip.len();

    // 第一遍：只取原始字节与 UTF-8 标志位，**不解码**——解码要等码页定下来。
    let mut raws: Vec<(Vec<u8>, bool, u64, u64, String)> = Vec::with_capacity(n);
    for i in 0..n {
        let f = zip.by_index_raw(i).ok()?;
        raws.push((
            f.name_raw().to_vec(),
            // zip 9 起 `is_utf8: bool` 被移除，`ZipFlags` 也未公开导出
            // （`format` 是私有模块），只能直接读通用标志位的 bit 11
            // = LanguageEncoding（EFS，见 APPNOTE 4.4.4）。
            f.get_metadata().flags.as_u16() & FLAG_LANGUAGE_ENCODING != 0,
            f.size(),
            f.compressed_size(),
            format!("{:?}", f.compression()).to_ascii_lowercase(),
        ));
    }

    // 第二遍：标志位为假的条目**整包共用一个码页**（见 `pick_decoder` 的理由）。
    let ambiguous: Vec<&[u8]> = raws
        .iter()
        .filter(|(_, utf8, ..)| !*utf8)
        .map(|(nm, ..)| nm.as_slice())
        .collect();
    let enc = pick_decoder(&ambiguous);

    let out = raws
        .into_iter()
        .map(|(nm, utf8, size, csize, method)| EntryInfo {
            name: if utf8 {
                String::from_utf8_lossy(&nm).into_owned()
            } else {
                enc.decode(&nm).0.into_owned()
            },
            size,
            compressed_size: Some(csize),
            method,
        })
        .collect();
    Some(out)
}

/// 预览压缩包条目，`limit` 为 0 表示不限。
///
/// 不可解析格式或解析失败返回 `Err`（附原因），供三端直接呈现。
pub fn preview_archive(path: &Path, limit: usize) -> Result<ArchivePreview, String> {
    let (format, listed) = match ext_of(path).as_deref() {
        Some("zip") => ("zip", zip_entries(path)),
        Some("unitypackage") => ("unitypackage", unitypackage_walk(path)),
        _ => {
            return Err(format!(
                "不支持的格式（仅 zip / unitypackage）：{}",
                path.display()
            ));
        }
    };
    let Some(mut entries) = listed else {
        return Err(format!("无法解析，文件可能已损坏：{}", path.display()));
    };
    let total_entries = entries.len();
    let truncated = limit > 0 && total_entries > limit;
    if truncated {
        entries.truncate(limit);
    }
    Ok(ArchivePreview {
        path: path.to_path_buf(),
        format: format.to_string(),
        total_entries,
        truncated,
        entries,
    })
}

/// unitypackage 单次遍历：解析真实资源路径，同时完成完整性校验。
///
/// 底层与树形预览共享 `unitypackage_walk_core`（`extract_previews = false`），
/// 避免为完整性判定与预览遍历两次 gzip+tar 流。
fn unitypackage_walk(path: &Path) -> Option<Vec<EntryInfo>> {
    let walked = unitypackage_walk_core(path, false, None).ok()?;
    let mut out: Vec<EntryInfo> = walked
        .entries
        .into_iter()
        .map(|item| EntryInfo {
            name: item.name,
            size: item.size,
            compressed_size: None,
            method: "unitypackage".to_string(),
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Some(out)
}

struct UnityWalkItem {
    guid: String,
    name: String,
    size: u64,
    has_asset: bool,
    has_preview: bool,
}

struct UnityWalkResult {
    entries: Vec<UnityWalkItem>,
    total_entries: usize,
    truncated: bool,
    cached_previews: HashMap<String, PathBuf>,
    wrote_any_cache: bool,
}

enum ReadBoundedError {
    Io(std::io::Error),
    Exceeded(usize),
}

/// 严格按 `Read::take((cap + 1) as u64)` 读取，防伪造头部的 zip/gzip 炸弹。
fn read_bounded<R: Read>(reader: &mut R, cap: usize) -> Result<Vec<u8>, ReadBoundedError> {
    let mut buf = Vec::new();
    let limit = (cap as u64).saturating_add(1);
    reader
        .take(limit)
        .read_to_end(&mut buf)
        .map_err(ReadBoundedError::Io)?;
    if buf.len() > cap {
        return Err(ReadBoundedError::Exceeded(cap));
    }
    Ok(buf)
}

/// 单次流式遍历 unitypackage：
/// - `extract_previews = false`：快速完整性校验与平铺预览，不做预览图提取与落盘；
/// - `extract_previews = true`：在同一趟 gzip+tar 遍历中产出目录树元数据并按预算缓存 `preview.png`。
///
/// 无论哪种模式，正常路径都必须把 gzip 内层流读干以触发 CRC32/ISIZE 校验。
fn unitypackage_walk_core(
    path: &Path,
    extract_previews: bool,
    cache_target: Option<&Path>,
) -> Result<UnityWalkResult, String> {
    let fh =
        std::fs::File::open(path).map_err(|e| format!("无法打开归档：{} ({e})", path.display()))?;
    let dec = GzDecoder::new(fh);
    let mut archive = Archive::new(dec);
    let entries = archive
        .entries()
        .map_err(|e| format!("无法解析归档条目：{} ({e})", path.display()))?;

    let mut asset_sizes: HashMap<String, u64> = HashMap::new();
    let mut preview_guids: HashSet<String> = HashSet::new();
    let mut cached_previews: HashMap<String, PathBuf> = HashMap::new();
    let mut named: Vec<(String, Vec<u8>)> = Vec::new();
    let mut total_named: usize = 0;
    let mut truncated = false;
    let mut preview_bytes_used: usize = 0;
    let mut wrote_any_cache = false;
    let mut sink = std::io::sink();

    for entry in entries {
        let mut e = entry.map_err(|err| format!("读取归档条目失败：{} ({err})", path.display()))?;
        let raw = e.path_bytes().into_owned();
        let Some((raw_guid, base)) = split_tar_path(&raw) else {
            if e.header().entry_type().is_dir() {
                continue;
            }
            return Err(format!("无法解析，文件可能已损坏：{}", path.display()));
        };
        let guid = normalize_tar_guid(&raw_guid).to_string();

        if base.eq_ignore_ascii_case("asset") {
            if !extract_previews || asset_sizes.len() < MAX_ARCHIVE_ENTRIES {
                asset_sizes.insert(guid, e.size());
            }
            std::io::copy(&mut e, &mut sink)
                .map_err(|err| format!("读取归档内容失败：{} ({err})", path.display()))?;
        } else if base.eq_ignore_ascii_case("pathname") {
            match read_bounded(&mut e, MAX_PATHNAME_BYTES) {
                Ok(buf) => {
                    total_named += 1;
                    if !extract_previews || named.len() < MAX_ARCHIVE_ENTRIES {
                        named.push((guid, trim_bytes(&buf).to_vec()));
                    } else {
                        truncated = true;
                    }
                }
                Err(ReadBoundedError::Exceeded(_)) => {
                    return Err(format!(
                        "归档 pathname 体积异常，已中止解析：{}",
                        path.display()
                    ));
                }
                Err(ReadBoundedError::Io(err)) => {
                    return Err(format!("读取 pathname 失败：{} ({err})", path.display()));
                }
            }
        } else if extract_previews && base.eq_ignore_ascii_case("preview.png") {
            if e.size() == 0 {
                std::io::copy(&mut e, &mut sink)
                    .map_err(|err| format!("读取归档内容失败：{} ({err})", path.display()))?;
                continue;
            }
            if validate_entry_key(&guid).is_err() {
                std::io::copy(&mut e, &mut sink)
                    .map_err(|err| format!("读取归档内容失败：{} ({err})", path.display()))?;
                continue;
            }
            if preview_guids.len() < MAX_ARCHIVE_ENTRIES {
                preview_guids.insert(guid.clone());
            }

            let mut handled = false;
            if let Some(archive_cache_dir) = cache_target {
                let safe = safe_key_filename(&guid);
                if let Some(existing) = find_cached_file(archive_cache_dir, &safe) {
                    let _ = touch_file_mtime(&existing);
                    cached_previews.insert(guid.clone(), existing);
                    std::io::copy(&mut e, &mut sink)
                        .map_err(|err| format!("读取归档内容失败：{} ({err})", path.display()))?;
                    handled = true;
                } else {
                    let remaining = MAX_TOTAL_PREVIEW_BYTES.saturating_sub(preview_bytes_used);
                    let entry_cap = MAX_SINGLE_PREVIEW_BYTES.min(remaining);
                    if entry_cap > 0 && e.size() <= entry_cap as u64 {
                        match read_bounded(&mut e, entry_cap) {
                            Ok(bytes) if !bytes.is_empty() => {
                                let ext = detect_image_ext(&bytes, Some("preview.png"));
                                let dest = archive_cache_dir.join(format!("{safe}.{ext}"));
                                if write_file_atomic(&dest, &bytes).is_ok() {
                                    preview_bytes_used =
                                        preview_bytes_used.saturating_add(bytes.len());
                                    cached_previews.insert(guid.clone(), dest);
                                    wrote_any_cache = true;
                                }
                                handled = true;
                            }
                            Ok(_) => {
                                handled = true;
                            }
                            Err(ReadBoundedError::Exceeded(_)) => {
                                std::io::copy(&mut e, &mut sink).map_err(|err| {
                                    format!("读取归档内容失败：{} ({err})", path.display())
                                })?;
                                handled = true;
                            }
                            Err(ReadBoundedError::Io(err)) => {
                                return Err(format!("读取预览图失败：{} ({err})", path.display()));
                            }
                        }
                    }
                }
            }
            if !handled {
                std::io::copy(&mut e, &mut sink)
                    .map_err(|err| format!("读取归档内容失败：{} ({err})", path.display()))?;
            }
        } else {
            std::io::copy(&mut e, &mut sink)
                .map_err(|err| format!("读取归档内容失败：{} ({err})", path.display()))?;
        }
    }

    std::io::copy(&mut archive.into_inner(), &mut sink)
        .map_err(|err| format!("归档校验失败，文件可能已损坏：{} ({err})", path.display()))?;

    let enc = {
        let raws: Vec<&[u8]> = named.iter().map(|(_, b)| b.as_slice()).collect();
        pick_decoder(&raws)
    };

    let items: Vec<UnityWalkItem> = named
        .into_iter()
        .map(|(guid, raw)| {
            let has_asset = asset_sizes.contains_key(&guid);
            let size = asset_sizes.get(&guid).copied().unwrap_or(0);
            let has_preview = preview_guids.contains(&guid);
            UnityWalkItem {
                guid,
                name: enc.decode(&raw).0.into_owned(),
                size,
                has_asset,
                has_preview,
            }
        })
        .collect();

    Ok(UnityWalkResult {
        entries: items,
        total_entries: total_named,
        truncated,
        cached_previews,
        wrote_any_cache,
    })
}

/// 校验归档条目键安全性：拒绝 `..`、NUL、控制字符、前导 `/` / `\` 与 Windows 盘符前缀（如 `C:`）。
pub fn validate_entry_key(key: &str) -> Result<(), String> {
    if key.is_empty() {
        return Err("条目键不能为空".to_string());
    }
    if key.bytes().any(|b| b == 0) || key.chars().any(char::is_control) {
        return Err("条目键包含非法控制字符或 NUL 字节".to_string());
    }
    if key.starts_with('/') || key.starts_with('\\') {
        return Err(format!("条目键禁止使用绝对路径：{key}"));
    }
    let bytes = key.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(format!("条目键禁止包含盘符前缀：{key}"));
    }
    if key.split(['/', '\\']).any(|seg| seg == "..") {
        return Err(format!("条目键禁止路径穿越（..）：{key}"));
    }
    Ok(())
}

/// 按路径折叠为可展开目录树，目录优先、名称排序，并汇总目录体积。
pub fn build_asset_tree(entries: &[AssetTreeEntry]) -> Vec<AssetTreeNode> {
    struct BuilderNode {
        name: String,
        path: String,
        is_dir: bool,
        size: u64,
        guid: Option<String>,
        has_preview: bool,
        is_image: bool,
        preview_key: Option<String>,
        children: HashMap<String, BuilderNode>,
    }

    fn finalize(map: HashMap<String, BuilderNode>) -> Vec<AssetTreeNode> {
        let mut out: Vec<AssetTreeNode> = map
            .into_values()
            .map(|node| {
                let children = finalize(node.children);
                let is_dir = node.is_dir || !children.is_empty();
                let size = if is_dir {
                    children
                        .iter()
                        .fold(0u64, |acc, c| acc.saturating_add(c.size))
                } else {
                    node.size
                };
                AssetTreeNode {
                    name: node.name,
                    path: node.path,
                    is_dir,
                    size,
                    guid: node.guid,
                    has_preview: if is_dir { false } else { node.has_preview },
                    is_image: if is_dir { false } else { node.is_image },
                    preview_key: if is_dir { None } else { node.preview_key },
                    children,
                }
            })
            .collect();
        out.sort_by(|a, b| {
            (!a.is_dir, a.name.to_ascii_lowercase(), a.name.as_str()).cmp(&(
                !b.is_dir,
                b.name.to_ascii_lowercase(),
                b.name.as_str(),
            ))
        });
        out
    }

    let mut root: HashMap<String, BuilderNode> = HashMap::new();

    for entry in entries {
        let first_line = entry.path.split(['\r', '\n']).next().unwrap_or("").trim();
        if first_line.is_empty() {
            continue;
        }
        let normalized = first_line.replace('\\', "/");
        let explicit_dir = entry.is_dir || normalized.ends_with('/');

        let mut segments: Vec<&str> = Vec::new();
        for seg in normalized.split('/') {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." || seg.chars().any(char::is_control) {
                segments.clear();
                break;
            }
            segments.push(seg);
        }
        if segments.is_empty() {
            continue;
        }

        let mut cur_map = &mut root;
        let mut cur_path = String::new();

        for (idx, seg) in segments.iter().enumerate() {
            if !cur_path.is_empty() {
                cur_path.push('/');
            }
            cur_path.push_str(seg);
            let is_last = idx + 1 == segments.len();

            if !is_last {
                let node = cur_map
                    .entry((*seg).to_string())
                    .or_insert_with(|| BuilderNode {
                        name: (*seg).to_string(),
                        path: cur_path.clone(),
                        is_dir: true,
                        size: 0,
                        guid: None,
                        has_preview: false,
                        is_image: false,
                        preview_key: None,
                        children: HashMap::new(),
                    });
                node.is_dir = true;
                node.is_image = false;
                node.has_preview = false;
                node.preview_key = None;
                cur_map = &mut node.children;
            } else {
                let is_image = !explicit_dir && is_image_path(&cur_path);
                let preview_key = if explicit_dir {
                    None
                } else {
                    entry.preview_key.clone().or_else(|| {
                        default_preview_key(
                            &cur_path,
                            entry.guid.as_deref(),
                            entry.has_preview,
                            is_image,
                        )
                    })
                };

                if let Some(existing) = cur_map.get_mut(*seg) {
                    if existing.is_dir {
                        if existing.guid.is_none() && entry.guid.is_some() {
                            existing.guid = entry.guid.clone();
                        }
                    } else if !explicit_dir {
                        existing.size = entry.size;
                        existing.guid = entry.guid.clone();
                        existing.has_preview = entry.has_preview;
                        existing.is_image = is_image;
                        existing.preview_key = preview_key;
                    }
                } else {
                    cur_map.insert(
                        (*seg).to_string(),
                        BuilderNode {
                            name: (*seg).to_string(),
                            path: cur_path.clone(),
                            is_dir: explicit_dir,
                            size: if explicit_dir { 0 } else { entry.size },
                            guid: entry.guid.clone(),
                            has_preview: !explicit_dir && entry.has_preview,
                            is_image,
                            preview_key,
                            children: HashMap::new(),
                        },
                    );
                }
            }
        }
    }

    finalize(root)
}

/// 生成压缩包目录树预览（unitypackage 在单次流式遍历内同时完成校验、建树与预览图缓存）。
pub fn preview_archive_tree(
    path: &Path,
    cache_dir: Option<&Path>,
) -> Result<ArchiveTreePreview, String> {
    let effective_cache = resolve_cache_dir(cache_dir);

    match ext_of(path).as_deref() {
        Some("zip") => {
            let Some(mut entries) = zip_entries(path) else {
                return Err(format!("无法解析，文件可能已损坏：{}", path.display()));
            };
            let total_entries = entries.len();
            let truncated = total_entries > MAX_ARCHIVE_ENTRIES;
            if truncated {
                entries.truncate(MAX_ARCHIVE_ENTRIES);
            }

            let archive_cache_dir = effective_cache
                .as_ref()
                .and_then(|root| archive_fingerprint(path).ok().map(|fp| root.join(fp)))
                .filter(|dir| dir.is_dir());

            let mut cached_previews: HashMap<String, PathBuf> = HashMap::new();
            let tree_entries: Vec<AssetTreeEntry> = entries
                .into_iter()
                .map(|e| {
                    let is_dir = e.name.ends_with('/') || e.name.ends_with('\\');
                    let norm_key = normalize_entry_key_for_lookup(&e.name);
                    let is_img = !is_dir && is_image_path(&norm_key);
                    let preview_key = if is_img && validate_entry_key(&norm_key).is_ok() {
                        if let Some(ref dir) = archive_cache_dir {
                            let safe = safe_key_filename(&norm_key);
                            if let Some(hit) = find_cached_file(dir, &safe) {
                                let _ = touch_file_mtime(&hit);
                                cached_previews.insert(norm_key.clone(), hit);
                            }
                        }
                        Some(norm_key)
                    } else {
                        None
                    };
                    AssetTreeEntry {
                        path: e.name,
                        size: e.size,
                        is_dir,
                        guid: None,
                        has_preview: false,
                        preview_key,
                    }
                })
                .collect();

            Ok(ArchiveTreePreview {
                path: path.to_path_buf(),
                format: "zip".to_string(),
                total_entries,
                truncated,
                tree: build_asset_tree(&tree_entries),
                cached_previews,
            })
        }
        Some("unitypackage") => {
            let archive_cache_dir = effective_cache
                .as_ref()
                .and_then(|root| archive_fingerprint(path).ok().map(|fp| root.join(fp)));

            let walked = unitypackage_walk_core(path, true, archive_cache_dir.as_deref())?;
            if walked.wrote_any_cache
                && let Some(ref cache_root) = effective_cache
            {
                evict_cache_lru(cache_root, MAX_CACHE_DIR_BYTES);
            }

            let tree_entries: Vec<AssetTreeEntry> = walked
                .entries
                .into_iter()
                .map(|item| {
                    let is_dir = !item.has_asset && !item.has_preview;
                    let is_img = !is_dir && is_image_path(&item.name);
                    let preview_key = if is_dir {
                        None
                    } else if item.has_preview {
                        Some(item.guid.clone())
                    } else if is_img {
                        Some(format!("{}/asset", item.guid))
                    } else {
                        None
                    };
                    AssetTreeEntry {
                        path: item.name,
                        size: item.size,
                        is_dir,
                        guid: Some(item.guid),
                        has_preview: item.has_preview,
                        preview_key,
                    }
                })
                .collect();

            Ok(ArchiveTreePreview {
                path: path.to_path_buf(),
                format: "unitypackage".to_string(),
                total_entries: walked.total_entries,
                truncated: walked.truncated,
                tree: build_asset_tree(&tree_entries),
                cached_previews: walked.cached_previews,
            })
        }
        _ => Err(format!(
            "不支持的格式（仅 zip / unitypackage）：{}",
            path.display()
        )),
    }
}

/// 按需提取压缩包内指定预览图或贴图到受控缓存目录，并执行容量上限与防炸弹守卫。
pub fn extract_archive_preview_image(
    archive: &Path,
    key: &str,
    max_bytes: usize,
    cache_dir: Option<&Path>,
) -> Result<PathBuf, String> {
    validate_entry_key(key)?;
    let cap = max_bytes.min(MAX_SINGLE_PREVIEW_BYTES);
    if cap == 0 {
        return Err("单文件字节上限必须大于 0".to_string());
    }

    let cache_root =
        resolve_cache_dir(cache_dir).ok_or_else(|| "无法解析预览缓存目录".to_string())?;
    let fp = archive_fingerprint(archive)?;
    let archive_cache_dir = cache_root.join(fp);
    let safe = safe_key_filename(key);

    if let Some(hit) = find_cached_file(&archive_cache_dir, &safe)
        && let Ok(meta) = std::fs::metadata(&hit)
    {
        if meta.len() > cap as u64 {
            return Err(format!("预览图体积超出上限（最大 {cap} 字节）：{key}"));
        }
        let _ = touch_file_mtime(&hit);
        return Ok(hit);
    }

    let (bytes, hint_name) = match ext_of(archive).as_deref() {
        Some("zip") => extract_zip_entry_bounded(archive, key, cap)?,
        Some("unitypackage") => extract_unitypackage_entry_bounded(archive, key, cap)?,
        _ => {
            return Err(format!(
                "不支持的格式（仅 zip / unitypackage）：{}",
                archive.display()
            ));
        }
    };

    if bytes.is_empty() {
        return Err(format!("预览图为空：{key}"));
    }

    let ext = detect_image_ext(&bytes, hint_name.as_deref().or(Some(key)));
    let dest = archive_cache_dir.join(format!("{safe}.{ext}"));
    write_file_atomic(&dest, &bytes)?;
    evict_cache_lru(&cache_root, MAX_CACHE_DIR_BYTES);
    Ok(dest)
}

fn extract_nested_zip_entry_cached(
    outer_zip: &Path,
    entry_path: &str,
    cache_dir: Option<&Path>,
) -> Result<PathBuf, String> {
    use std::io::{Read, Write};
    use zip::read::HasZipMetadata;

    validate_entry_key(entry_path)?;
    if ext_of(outer_zip).as_deref() != Some("zip") {
        return Err(crate::i18n::pick(
            "仅支持从 zip 压缩包内展开嵌套归档",
            "ネストされたアーカイブは zip 内でのみ展開できます",
            "Nested archive inspection is only supported inside zip files",
        )
        .to_string());
    }
    let nested_ext = ext_of(Path::new(entry_path)).unwrap_or_default();
    if nested_ext != "unitypackage" && nested_ext != "zip" {
        return Err(crate::i18n::pick(
            "不支持展开该嵌套文件格式（仅 unitypackage / zip）",
            "この形式のネストファイルには未対応です（unitypackage / zip のみ）",
            "Unsupported nested archive format (unitypackage / zip only)",
        )
        .to_string());
    }

    let cache_root =
        resolve_cache_dir(cache_dir).ok_or_else(|| "无法解析预览缓存目录".to_string())?;
    let fp = archive_fingerprint(outer_zip)?;
    let nested_dir = cache_root.join(fp).join("_nested");
    let safe = safe_key_filename(entry_path);
    let dest = nested_dir.join(format!("{safe}.{nested_ext}"));
    if dest.is_file() {
        let _ = touch_file_mtime(&dest);
        return Ok(dest);
    }

    let fh = std::fs::File::open(outer_zip)
        .map_err(|e| format!("无法打开归档：{} ({e})", outer_zip.display()))?;
    let mut zip = zip::ZipArchive::new(fh)
        .map_err(|_| format!("无法解析，文件可能已损坏：{}", outer_zip.display()))?;
    let n = zip.len().min(MAX_ARCHIVE_ENTRIES);

    let mut raws: Vec<(Vec<u8>, bool)> = Vec::with_capacity(n);
    for i in 0..n {
        let f = zip
            .by_index_raw(i)
            .map_err(|_| format!("无法解析，文件可能已损坏：{}", outer_zip.display()))?;
        raws.push((
            f.name_raw().to_vec(),
            f.get_metadata().flags.as_u16() & FLAG_LANGUAGE_ENCODING != 0,
        ));
    }

    let ambiguous: Vec<&[u8]> = raws
        .iter()
        .filter(|(_, utf8)| !*utf8)
        .map(|(nm, _)| nm.as_slice())
        .collect();
    let enc = pick_decoder(&ambiguous);
    let wanted_norm = normalize_entry_key_for_lookup(entry_path);

    let mut matched_idx = None;
    for (idx, (nm, utf8)) in raws.into_iter().enumerate() {
        let decoded = if utf8 {
            String::from_utf8_lossy(&nm).into_owned()
        } else {
            enc.decode(&nm).0.into_owned()
        };
        if decoded == entry_path || normalize_entry_key_for_lookup(&decoded) == wanted_norm {
            matched_idx = Some(idx);
            break;
        }
    }

    let Some(idx) = matched_idx else {
        return Err(format!("压缩包内未找到目标文件：{entry_path}"));
    };

    let entry = zip
        .by_index(idx)
        .map_err(|_| format!("读取压缩包条目失败：{entry_path}"))?;
    if entry.size() > MAX_NESTED_ARCHIVE_BYTES {
        return Err(crate::i18n::pick(
            "嵌套压缩包超过预览大小上限（512 MiB）",
            "ネストされたアーカイブがプレビュー上限（512 MiB）を超えています",
            "Nested archive exceeds preview size limit (512 MiB)",
        )
        .to_string());
    }

    std::fs::create_dir_all(&nested_dir).map_err(|e| format!("创建预览缓存目录失败: {e}"))?;
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = nested_dir.join(format!(
        ".{}.tmp.{}.{seq}",
        dest.file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("nested"),
        std::process::id()
    ));

    let mut reader = entry.take(MAX_NESTED_ARCHIVE_BYTES + 1);
    let mut out = std::fs::File::create(&tmp).map_err(|e| format!("创建临时缓存文件失败: {e}"))?;
    let mut total: u64 = 0;
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) => {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("解压嵌套文件失败：{entry_path} ({e})"));
            }
        };
        total = total.saturating_add(n as u64);
        if total > MAX_NESTED_ARCHIVE_BYTES {
            let _ = std::fs::remove_file(&tmp);
            return Err(crate::i18n::pick(
                "嵌套压缩包超过预览大小上限（512 MiB）",
                "ネストされたアーカイブがプレビュー上限（512 MiB）を超えています",
                "Nested archive exceeds preview size limit (512 MiB)",
            )
            .to_string());
        }
        if let Err(e) = out.write_all(&buf[..n]) {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("写入临时缓存文件失败: {e}"));
        }
    }
    if let Err(e) = out.flush() {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("刷新临时缓存文件失败: {e}"));
    }
    drop(out);
    if dest.exists() {
        let _ = std::fs::remove_file(&dest);
    }
    if let Err(e) = std::fs::rename(&tmp, &dest) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("落盘嵌套缓存失败: {e}"));
    }
    Ok(dest)
}

pub fn preview_nested_archive_tree(
    outer_zip: &Path,
    entry_path: &str,
    cache_dir: Option<&Path>,
) -> Result<ArchiveTreePreview, String> {
    let nested_path = extract_nested_zip_entry_cached(outer_zip, entry_path, cache_dir)?;
    preview_archive_tree(&nested_path, cache_dir)
}

pub fn extract_nested_archive_preview_image(
    outer_zip: &Path,
    entry_path: &str,
    key: &str,
    max_bytes: usize,
    cache_dir: Option<&Path>,
) -> Result<PathBuf, String> {
    let nested_path = extract_nested_zip_entry_cached(outer_zip, entry_path, cache_dir)?;
    extract_archive_preview_image(&nested_path, key, max_bytes, cache_dir)
}

fn decode_text_preview(bytes: &[u8]) -> String {
    let stripped = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    if let Ok(text) = std::str::from_utf8(stripped) {
        return text.to_string();
    }
    let (decoded, _, had_errors) = encoding_rs::SHIFT_JIS.decode(stripped);
    if !had_errors {
        return decoded.into_owned();
    }
    String::from_utf8_lossy(stripped).into_owned()
}

pub fn extract_archive_text_entry(
    archive: &Path,
    key: &str,
    max_bytes: usize,
) -> Result<(String, bool), String> {
    use std::io::Read;
    use zip::read::HasZipMetadata;

    validate_entry_key(key)?;
    let cap = max_bytes.min(MAX_TEXT_PREVIEW_BYTES);
    if cap == 0 {
        return Err("文本预览上限必须大于 0".to_string());
    }

    match ext_of(archive).as_deref() {
        Some("zip") => {
            let fh = std::fs::File::open(archive)
                .map_err(|e| format!("无法打开归档：{} ({e})", archive.display()))?;
            let mut zip = zip::ZipArchive::new(fh)
                .map_err(|_| format!("无法解析，文件可能已损坏：{}", archive.display()))?;
            let n = zip.len().min(MAX_ARCHIVE_ENTRIES);
            let mut raws: Vec<(Vec<u8>, bool)> = Vec::with_capacity(n);
            for i in 0..n {
                let f = zip
                    .by_index_raw(i)
                    .map_err(|_| format!("无法解析，文件可能已损坏：{}", archive.display()))?;
                raws.push((
                    f.name_raw().to_vec(),
                    f.get_metadata().flags.as_u16() & FLAG_LANGUAGE_ENCODING != 0,
                ));
            }
            let ambiguous: Vec<&[u8]> = raws
                .iter()
                .filter(|(_, utf8)| !*utf8)
                .map(|(nm, _)| nm.as_slice())
                .collect();
            let enc = pick_decoder(&ambiguous);
            let wanted_norm = normalize_entry_key_for_lookup(key);

            let mut matched_idx = None;
            for (idx, (nm, utf8)) in raws.into_iter().enumerate() {
                let decoded = if utf8 {
                    String::from_utf8_lossy(&nm).into_owned()
                } else {
                    enc.decode(&nm).0.into_owned()
                };
                if decoded == key || normalize_entry_key_for_lookup(&decoded) == wanted_norm {
                    matched_idx = Some(idx);
                    break;
                }
            }
            let Some(idx) = matched_idx else {
                return Err(format!("归档中未找到目标文本：{key}"));
            };
            let entry = zip
                .by_index(idx)
                .map_err(|_| format!("读取压缩包条目失败：{key}"))?;
            let mut buf = Vec::with_capacity(cap.min(64 * 1024));
            entry
                .take((cap + 1) as u64)
                .read_to_end(&mut buf)
                .map_err(|e| format!("读取文本条目失败：{key} ({e})"))?;
            let truncated = buf.len() > cap;
            if truncated {
                buf.truncate(cap);
            }
            Ok((decode_text_preview(&buf), truncated))
        }
        Some("unitypackage") => {
            let (raw_guid, _) =
                split_tar_path(key.as_bytes()).unwrap_or_else(|| (key.to_string(), String::new()));
            let target_guid = normalize_tar_guid(&raw_guid);
            let fh = std::fs::File::open(archive)
                .map_err(|e| format!("无法打开归档：{} ({e})", archive.display()))?;
            let gz = flate2::read::GzDecoder::new(fh);
            let mut tar = tar::Archive::new(gz);
            let entries = tar
                .entries()
                .map_err(|_| format!("无法解析，文件可能已损坏：{}", archive.display()))?;
            let max_tar_scan = MAX_ARCHIVE_ENTRIES.saturating_mul(4);

            for (seen, entry) in entries.enumerate() {
                if seen >= max_tar_scan {
                    return Err(format!("归档条目数超出安全上限：{}", archive.display()));
                }
                let e = entry
                    .map_err(|err| format!("读取归档条目失败：{} ({err})", archive.display()))?;
                let raw = e.path_bytes().into_owned();
                let Some((g, base)) = split_tar_path(&raw) else {
                    continue;
                };
                if normalize_tar_guid(&g) != target_guid || !base.eq_ignore_ascii_case("asset") {
                    continue;
                }
                let mut buf = Vec::with_capacity(cap.min(64 * 1024));
                e.take((cap + 1) as u64)
                    .read_to_end(&mut buf)
                    .map_err(|err| format!("读取文本条目失败：{key} ({err})"))?;
                let truncated = buf.len() > cap;
                if truncated {
                    buf.truncate(cap);
                }
                return Ok((decode_text_preview(&buf), truncated));
            }
            Err(format!("归档中未找到目标文本：{key}"))
        }
        _ => Err(format!(
            "不支持的格式（仅 zip / unitypackage）：{}",
            archive.display()
        )),
    }
}

pub fn extract_nested_archive_text_entry(
    outer_zip: &Path,
    entry_path: &str,
    key: &str,
    max_bytes: usize,
    cache_dir: Option<&Path>,
) -> Result<(String, bool), String> {
    let nested_path = extract_nested_zip_entry_cached(outer_zip, entry_path, cache_dir)?;
    extract_archive_text_entry(&nested_path, key, max_bytes)
}

fn extract_zip_entry_bounded(
    archive: &Path,
    key: &str,
    cap: usize,
) -> Result<(Vec<u8>, Option<String>), String> {
    use zip::read::HasZipMetadata;

    let fh = std::fs::File::open(archive)
        .map_err(|e| format!("无法打开归档：{} ({e})", archive.display()))?;
    let mut zip = zip::ZipArchive::new(fh)
        .map_err(|_| format!("无法解析，文件可能已损坏：{}", archive.display()))?;
    let n = zip.len().min(MAX_ARCHIVE_ENTRIES);

    let mut raws: Vec<(Vec<u8>, bool)> = Vec::with_capacity(n);
    for i in 0..n {
        let f = zip
            .by_index_raw(i)
            .map_err(|_| format!("无法解析，文件可能已损坏：{}", archive.display()))?;
        raws.push((
            f.name_raw().to_vec(),
            f.get_metadata().flags.as_u16() & FLAG_LANGUAGE_ENCODING != 0,
        ));
    }

    let ambiguous: Vec<&[u8]> = raws
        .iter()
        .filter(|(_, utf8)| !*utf8)
        .map(|(nm, _)| nm.as_slice())
        .collect();
    let enc = pick_decoder(&ambiguous);
    let wanted_norm = normalize_entry_key_for_lookup(key);

    let mut matched_idx = None;
    let mut matched_name = None;
    for (idx, (nm, utf8)) in raws.into_iter().enumerate() {
        let decoded = if utf8 {
            String::from_utf8_lossy(&nm).into_owned()
        } else {
            enc.decode(&nm).0.into_owned()
        };
        if decoded == key || normalize_entry_key_for_lookup(&decoded) == wanted_norm {
            matched_idx = Some(idx);
            matched_name = Some(decoded);
            break;
        }
    }

    let Some(idx) = matched_idx else {
        return Err(format!("归档中未找到目标条目：{key}"));
    };

    let mut entry = zip
        .by_index(idx)
        .map_err(|e| format!("无法读取归档条目：{key} ({e})"))?;
    match read_bounded(&mut entry, cap) {
        Ok(bytes) => Ok((bytes, matched_name)),
        Err(ReadBoundedError::Exceeded(limit)) => {
            Err(format!("预览图体积超出上限（最大 {limit} 字节）：{key}"))
        }
        Err(ReadBoundedError::Io(e)) => Err(format!("读取归档条目失败：{key} ({e})")),
    }
}

fn extract_unitypackage_entry_bounded(
    archive: &Path,
    key: &str,
    cap: usize,
) -> Result<(Vec<u8>, Option<String>), String> {
    enum TargetKind {
        PreviewOnly,
        AssetOnly,
        PreviewOrAsset,
    }

    let norm_key = key.replace('\\', "/");
    let (target_guid, kind) =
        if let Some(prefix) = strip_suffix_ignore_ascii_case(&norm_key, "/preview.png") {
            (prefix.to_string(), TargetKind::PreviewOnly)
        } else if let Some(prefix) = strip_suffix_ignore_ascii_case(&norm_key, "/asset") {
            (prefix.to_string(), TargetKind::AssetOnly)
        } else {
            (norm_key, TargetKind::PreviewOrAsset)
        };

    let fh = std::fs::File::open(archive)
        .map_err(|e| format!("无法打开归档：{} ({e})", archive.display()))?;
    let dec = GzDecoder::new(fh);
    let mut tar = Archive::new(dec);
    let entries = tar
        .entries()
        .map_err(|_| format!("无法解析，文件可能已损坏：{}", archive.display()))?;

    let mut fallback_asset: Option<Vec<u8>> = None;
    let mut fallback_asset_exceeded = false;
    let mut pathname_hint: Option<String> = None;
    let max_tar_scan = MAX_ARCHIVE_ENTRIES.saturating_mul(4);

    for (seen, entry) in entries.enumerate() {
        if seen >= max_tar_scan {
            return Err(format!("归档条目数超出安全上限：{}", archive.display()));
        }
        let mut e =
            entry.map_err(|err| format!("读取归档条目失败：{} ({err})", archive.display()))?;
        let raw = e.path_bytes().into_owned();
        let Some((raw_guid, base)) = split_tar_path(&raw) else {
            continue;
        };
        let guid = normalize_tar_guid(&raw_guid);
        if guid != target_guid {
            continue;
        }

        if base.eq_ignore_ascii_case("pathname") {
            if let Ok(buf) = read_bounded(&mut e, MAX_PATHNAME_BYTES) {
                let text = String::from_utf8_lossy(trim_bytes(&buf)).into_owned();
                if !text.is_empty() {
                    pathname_hint = Some(text);
                }
            }
            continue;
        }

        match kind {
            TargetKind::PreviewOnly if base.eq_ignore_ascii_case("preview.png") => {
                return match read_bounded(&mut e, cap) {
                    Ok(bytes) => Ok((bytes, Some("preview.png".to_string()))),
                    Err(ReadBoundedError::Exceeded(limit)) => {
                        Err(format!("预览图体积超出上限（最大 {limit} 字节）：{key}"))
                    }
                    Err(ReadBoundedError::Io(err)) => Err(format!("读取预览图失败：{key} ({err})")),
                };
            }
            TargetKind::AssetOnly if base.eq_ignore_ascii_case("asset") => {
                return match read_bounded(&mut e, cap) {
                    Ok(bytes) => Ok((bytes, pathname_hint)),
                    Err(ReadBoundedError::Exceeded(limit)) => {
                        Err(format!("预览图体积超出上限（最大 {limit} 字节）：{key}"))
                    }
                    Err(ReadBoundedError::Io(err)) => {
                        Err(format!("读取归档资源失败：{key} ({err})"))
                    }
                };
            }
            TargetKind::PreviewOrAsset if base.eq_ignore_ascii_case("preview.png") => {
                if e.size() == 0 {
                    continue;
                }
                return match read_bounded(&mut e, cap) {
                    Ok(bytes) => Ok((bytes, Some("preview.png".to_string()))),
                    Err(ReadBoundedError::Exceeded(limit)) => {
                        Err(format!("预览图体积超出上限（最大 {limit} 字节）：{key}"))
                    }
                    Err(ReadBoundedError::Io(err)) => Err(format!("读取预览图失败：{key} ({err})")),
                };
            }
            TargetKind::PreviewOrAsset if base.eq_ignore_ascii_case("asset") => {
                match read_bounded(&mut e, cap) {
                    Ok(bytes) => fallback_asset = Some(bytes),
                    Err(ReadBoundedError::Exceeded(_)) => fallback_asset_exceeded = true,
                    Err(ReadBoundedError::Io(err)) => {
                        return Err(format!("读取归档资源失败：{key} ({err})"));
                    }
                }
            }
            _ => {}
        }
    }

    if let Some(bytes) = fallback_asset {
        return Ok((bytes, pathname_hint));
    }
    if fallback_asset_exceeded {
        return Err(format!("预览图体积超出上限（最大 {cap} 字节）：{key}"));
    }
    Err(format!("归档中未找到目标预览：{key}"))
}

fn strip_suffix_ignore_ascii_case<'a>(s: &'a str, suffix: &str) -> Option<&'a str> {
    if s.len() < suffix.len() {
        return None;
    }
    let split_at = s.len() - suffix.len();
    if s.is_char_boundary(split_at) && s[split_at..].eq_ignore_ascii_case(suffix) {
        Some(&s[..split_at])
    } else {
        None
    }
}

fn resolve_cache_dir(cache_dir: Option<&Path>) -> Option<PathBuf> {
    cache_dir
        .map(Path::to_path_buf)
        .or_else(crate::config::preview_cache_dir)
}

fn archive_fingerprint(path: &Path) -> Result<String, String> {
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("无法读取归档元信息：{} ({e})", path.display()))?;
    let canon = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let size = meta.len();
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);

    let mut hasher = Sha256::new();
    hasher.update(canon.to_string_lossy().as_bytes());
    hasher.update(b"\0");
    hasher.update(size.to_le_bytes());
    hasher.update(mtime_ns.to_le_bytes());
    let digest = hasher.finalize();
    Ok(hex_encode(&digest[..16]))
}

fn safe_key_filename(key: &str) -> String {
    if key.len() == 32 && key.bytes().all(|b| b.is_ascii_hexdigit()) {
        return key.to_ascii_lowercase();
    }
    let digest = Sha256::digest(key.as_bytes());
    format!("k_{}", hex_encode(&digest[..16]))
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn is_image_path(path: &str) -> bool {
    let clean = path.split(['\r', '\n']).next().unwrap_or("");
    Path::new(clean)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| IMAGE_EXTS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn default_preview_key(
    path: &str,
    guid: Option<&str>,
    has_preview: bool,
    is_image: bool,
) -> Option<String> {
    if has_preview {
        return guid.map(str::to_string);
    }
    if is_image {
        return match guid {
            Some(g) => Some(format!("{g}/asset")),
            None => Some(path.to_string()),
        };
    }
    None
}

fn detect_image_ext(bytes: &[u8], hint_name: Option<&str>) -> &'static str {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return "png";
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return "jpg";
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return "gif";
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "webp";
    }
    if bytes.starts_with(b"BM") {
        return "bmp";
    }
    if let Some(name) = hint_name
        && let Some(ext) = Path::new(name)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
    {
        match ext.as_str() {
            "png" => return "png",
            "jpg" | "jpeg" => return "jpg",
            "webp" => return "webp",
            "gif" => return "gif",
            "bmp" => return "bmp",
            _ => {}
        }
    }
    "bin"
}

fn normalize_tar_guid(raw_guid: &str) -> &str {
    raw_guid.strip_prefix("./").unwrap_or(raw_guid)
}

fn normalize_entry_key_for_lookup(raw: &str) -> String {
    let s = raw.replace('\\', "/");
    s.trim_start_matches("./").to_string()
}

fn find_cached_file(archive_cache_dir: &Path, safe_key: &str) -> Option<PathBuf> {
    for ext in CACHE_LOOKUP_EXTS {
        let candidate = archive_cache_dir.join(format!("{safe_key}.{ext}"));
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn touch_file_mtime(path: &Path) -> std::io::Result<()> {
    let f = std::fs::OpenOptions::new().write(true).open(path)?;
    f.set_modified(SystemTime::now())
}

fn write_file_atomic(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建预览缓存目录失败: {e}"))?;
    }
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = dest.with_extension(format!("tmp.{}.{seq}", std::process::id()));
    std::fs::write(&tmp, bytes).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("写入预览缓存失败: {e}")
    })?;
    if std::fs::rename(&tmp, dest).is_ok() {
        return Ok(());
    }
    let _ = std::fs::remove_file(dest);
    if let Err(e) = std::fs::rename(&tmp, dest) {
        let _ = std::fs::remove_file(&tmp);
        if dest.is_file() {
            return Ok(());
        }
        return Err(format!("提交预览缓存失败: {e}"));
    }
    Ok(())
}

/// 按 mtime 升序（最久未访问/未写入优先）淘汰超出总预算的缓存文件，并清理空指纹子目录。
fn evict_cache_lru(cache_root: &Path, max_bytes: u64) {
    let Ok(rd) = std::fs::read_dir(cache_root) else {
        return;
    };
    let mut files: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    let mut subdirs: Vec<PathBuf> = Vec::new();
    let mut total: u64 = 0;

    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_dir() {
            subdirs.push(p.clone());
            if let Ok(inner) = std::fs::read_dir(&p) {
                for f in inner.flatten() {
                    let fp = f.path();
                    let name = f.file_name();
                    if name.to_string_lossy().contains(".tmp.") || !fp.is_file() {
                        continue;
                    }
                    if let Ok(meta) = std::fs::metadata(&fp) {
                        let size = meta.len();
                        let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
                        total = total.saturating_add(size);
                        files.push((fp, size, mtime));
                    }
                }
            }
        } else if p.is_file() {
            let name = entry.file_name();
            if name.to_string_lossy().contains(".tmp.") {
                continue;
            }
            if let Ok(meta) = std::fs::metadata(&p) {
                let size = meta.len();
                let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
                total = total.saturating_add(size);
                files.push((p, size, mtime));
            }
        }
    }

    if total <= max_bytes {
        return;
    }

    files.sort_by(|a, b| a.2.cmp(&b.2).then_with(|| a.0.cmp(&b.0)));

    for (path, size, _) in files {
        if total <= max_bytes {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(size);
        }
    }

    for dir in subdirs {
        let is_empty = std::fs::read_dir(&dir)
            .map(|mut it| it.next().is_none())
            .unwrap_or(false);
        if is_empty {
            let _ = std::fs::remove_dir(&dir);
        }
    }
}

/// `{guid}/pathname` → `(guid, pathname)`。
fn split_tar_path(raw: &[u8]) -> Option<(String, String)> {
    let pos = raw.iter().rposition(|b| *b == b'/')?;
    Some((
        String::from_utf8_lossy(&raw[..pos]).into_owned(),
        String::from_utf8_lossy(&raw[pos + 1..]).into_owned(),
    ))
}

/// 去首尾 ASCII 空白（`pathname` 内容常带换行）。
fn trim_bytes(b: &[u8]) -> &[u8] {
    let start = b
        .iter()
        .position(|c| !c.is_ascii_whitespace())
        .unwrap_or(b.len());
    let end = b
        .iter()
        .rposition(|c| !c.is_ascii_whitespace())
        .map(|i| i + 1)
        .unwrap_or(start);
    &b[start..end]
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::write::GzEncoder;
    use std::io::Write;

    /// tag 置于末段：扩展名需落在路径末尾才能被 `is_checkable` 识别。
    fn tmp(tag: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "bvt_integrity_{}_{}_{tag}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    fn write_tmp(tag: &str, bytes: &[u8]) -> std::path::PathBuf {
        let p = tmp(tag);
        std::fs::write(&p, bytes).unwrap();
        p
    }

    /// 夹具必须比实现更狡猾：EOCD 紧贴文件末尾时截断才会真正落在被截区间。
    /// 无尾注的 zip 截断后中央目录可能仍在，测不出任何东西。
    fn zip_with_comment(comment: &str) -> Vec<u8> {
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut buf);
            let o = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            // zip 9 起返回 Result；夹具依赖的是尾注存在与否，写失败也不必中断。
            let _ = w.set_comment(comment);
            w.start_file("a.txt", o).unwrap();
            w.write_all(b"hello").unwrap();
            w.finish().unwrap();
        }
        buf.into_inner()
    }

    /// 60 字节的微型夹具取一半连 gzip 头都不完整，会在「读首条目」之前就抛错，
    /// 恰好绕过被测行为——必须造足够大的多条目包，截断才落在首条目之后。
    ///
    /// 形态与真实包一致：每个资源一个 `{guid}/asset` + `{guid}/pathname`，
    /// 这样遍历才能解析出真实资源路径与资源大小。
    fn unitypackage_multi(entries: usize, payload: usize) -> Vec<u8> {
        let mut tar_buf = Vec::new();
        {
            let mut b = tar::Builder::new(&mut tar_buf);
            let data = vec![b'x'; payload];
            for i in 0..entries {
                let guid = format!("{i:032}");
                let mut h = tar::Header::new_gnu();
                h.set_size(data.len() as u64);
                h.set_cksum();
                b.append_data(&mut h, format!("{guid}/asset"), &data[..])
                    .unwrap();
                let pn = format!("Assets/Item{i}.prefab");
                let mut h2 = tar::Header::new_gnu();
                h2.set_size(pn.len() as u64);
                h2.set_cksum();
                b.append_data(&mut h2, format!("{guid}/pathname"), pn.as_bytes())
                    .unwrap();
            }
            b.finish().unwrap();
        }
        let mut e = GzEncoder::new(Vec::new(), Compression::default());
        e.write_all(&tar_buf).unwrap();
        e.finish().unwrap()
    }

    /// 多条目 zip：条目 i 的未压缩长度为 16+i，便于断言 size 取的是条目自身而非文件。
    fn zip_multi(names: &[&str]) -> Vec<u8> {
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut buf);
            let o = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            for (i, n) in names.iter().enumerate() {
                w.start_file(*n, o).unwrap();
                w.write_all(&vec![b'a' + i as u8; 16 + i]).unwrap();
            }
            w.finish().unwrap();
        }
        buf.into_inner()
    }

    #[test]
    fn zip_entries_lists_names_and_sizes() {
        let p = write_tmp("list.zip", &zip_multi(&["a.txt", "b/c.prefab", "d.png"]));
        let entries = zip_entries(&p).expect("should list");
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["a.txt", "b/c.prefab", "d.png"]);
        assert_eq!(entries[0].size, 16);
        assert_eq!(entries[1].size, 17);
        assert_eq!(entries[2].size, 18);
        assert!(entries[0].compressed_size.is_some());
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn zip_entries_on_truncated_is_none() {
        let full = zip_with_comment("anchor");
        let p = write_tmp("list-trunc.zip", &full[..full.len() - 1]);
        assert!(zip_entries(&p).is_none());
        let _ = std::fs::remove_file(&p);
    }

    /// 条目名取 `pathname` 内容（真实资源路径）而非 GUID 目录名，
    /// 大小取同 GUID 下 `asset` 的字节数——列 GUID 对用户毫无意义。
    #[test]
    fn unitypackage_walk_resolves_real_paths() {
        let p = write_tmp("list.unitypackage", &unitypackage_multi(5, 1024));
        let entries = unitypackage_walk(&p).expect("should list");
        assert_eq!(entries.len(), 5);
        assert_eq!(entries[0].name, "Assets/Item0.prefab");
        assert_eq!(entries[4].name, "Assets/Item4.prefab");
        assert!(entries.iter().all(|e| e.size == 1024));
        assert!(entries.iter().all(|e| e.compressed_size.is_none()));
        assert!(entries.iter().all(|e| e.method == "unitypackage"));
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn preview_reports_format_and_total() {
        let p = write_tmp("pv.zip", &zip_multi(&["x", "y"]));
        let pv = preview_archive(&p, PREVIEW_LIMIT).unwrap();
        assert_eq!(pv.format, "zip");
        assert_eq!(pv.total_entries, 2);
        assert!(!pv.truncated);
        assert_eq!(pv.path, p);
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn preview_truncates_at_limit() {
        let names = ["a", "b", "c", "d", "e"];
        let p = write_tmp("pv-lim.zip", &zip_multi(&names));
        let pv = preview_archive(&p, 2).unwrap();
        assert_eq!(pv.total_entries, 5);
        assert_eq!(pv.entries.len(), 2);
        assert!(pv.truncated);
        let pv_all = preview_archive(&p, 0).unwrap();
        assert_eq!(pv_all.entries.len(), 5);
        assert!(!pv_all.truncated);
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn preview_rejects_unsupported_and_corrupt() {
        let p = write_tmp("pv.rar", b"nope");
        assert!(preview_archive(&p, 0).unwrap_err().contains("不支持的格式"));
        let _ = std::fs::remove_file(&p);

        let full = zip_with_comment("anchor");
        let p2 = write_tmp("pv-bad.zip", &full[..full.len() - 1]);
        assert!(preview_archive(&p2, 0).unwrap_err().contains("无法解析"));
        let _ = std::fs::remove_file(&p2);
    }

    /// BOOTH 日文商品的 zip 条目名多为 Shift-JIS 且未设 UTF-8 标志位，
    /// 按 UTF-8 lossy 解会得到乱码——预览对此直接失去意义。
    #[test]
    fn decode_name_handles_shift_jis() {
        assert_eq!(decode_name(b"readme.txt"), "readme.txt");
        assert_eq!(
            decode_name("日本語ファイル.txt".as_bytes()),
            "日本語ファイル.txt"
        );

        let (sjis, _, _) = encoding_rs::SHIFT_JIS.encode("三点だいしゅきツール");
        assert_eq!(decode_name(&sjis), "三点だいしゅきツール");

        let (sjis2, _, _) = encoding_rs::SHIFT_JIS.encode("利用規約（日本語版）.pdf");
        assert_eq!(decode_name(&sjis2), "利用規約（日本語版）.pdf");
    }

    /// GBK 不得只靠「Shift-JIS 解不出错」就放过。
    ///
    /// 中文 Windows 打包的 zip 用 GBK，而 GBK 字节落在 SJIS 的半角片假名区
    /// （0xA1–0xDF）上是「合法」的——旧实现于是停在 SJIS 分支，输出 `ﾄ｣ﾐﾍ` 这种
    /// 看着像日文、实则字节错位的串。
    #[test]
    fn decode_name_should_cover_gbk() {
        let (gbk, _, _) = encoding_rs::GBK.encode("模型/贴图/身体.png");
        assert_eq!(decode_name(&gbk), "模型/贴图/身体.png");
    }

    /// 同一压缩包内所有条目必须由**同一解码器**还原。
    ///
    /// 一个包只有一个打包者、一种编码。逐条目「挑第一个不报错的解码器」会让
    /// 同一个包内混用两套解码器——这正是 B2 的命门，一致性本身就是可断言的判据。
    #[test]
    fn same_archive_entries_use_one_decoder() {
        let names = [
            "模型/贴图/身体.png",
            "模型/说明文档.txt",
            "衣服/连衣裙.fbx",
            "道具/剑.fbx",
        ];
        let raws: Vec<Vec<u8>> = names
            .iter()
            .map(|n| encoding_rs::GBK.encode(n).0.into_owned())
            .collect();
        let refs: Vec<&[u8]> = raws.iter().map(|v| v.as_slice()).collect();
        let enc = pick_decoder(&refs);
        assert_eq!(enc, NameEncoding::Gbk, "整包未选中 GBK");
        for (raw, want) in raws.iter().zip(names.iter()) {
            assert_eq!(
                enc.decode(raw).0.as_ref(),
                *want,
                "同包条目被不同解码器处理"
            );
        }
    }

    /// 日文包不得被判成中文码页。
    ///
    /// GBK 覆盖 0xC0–0xF7 区，Shift-JIS 字节落进去同样「解得出」（变成汉字），
    /// 且无解码错误——只靠报错与否分不开。靠的是假名奖励：正确解出的日文含假名，
    /// 而 GBK 误读会把假名字节解成汉字。
    #[test]
    fn shift_jis_not_mistaken_for_gbk() {
        let (sjis, _, _) = encoding_rs::SHIFT_JIS.encode("三点だいしゅきツール");
        assert_eq!(pick_decoder(&[&sjis]), NameEncoding::ShiftJis);
        assert_eq!(decode_name(&sjis), "三点だいしゅきツール");
    }

    /// 纯 ASCII 条目名三种候选得分相同——选哪个都行，关键是结果不变。
    #[test]
    fn ascii_names_stay_ascii() {
        let raws: Vec<&[u8]> = vec![b"a.txt", b"Assets/Material.mat"];
        let enc = pick_decoder(&raws);
        assert_eq!(enc.decode(b"a.txt").0.as_ref(), "a.txt");
        assert_eq!(
            enc.decode(b"Assets/Material.mat").0.as_ref(),
            "Assets/Material.mat"
        );
    }

    #[test]
    fn decode_name_never_panics_on_junk() {
        let _ = decode_name(&[0xff, 0xfe, 0x00, 0x81]);
        let _ = decode_name(&[]);
    }

    #[test]
    fn empty_and_missing_are_corrupt() {
        let p = write_tmp("empty.zip", b"");
        assert_eq!(package_health(&p), PackageHealth::Corrupt);
        let _ = std::fs::remove_file(&p);
        assert_eq!(package_health(&p), PackageHealth::Corrupt);
    }

    #[test]
    fn zip_prefix_truncation_is_corrupt() {
        let full = zip_with_comment("tail anchor: EOCD must fall past the cut");
        for keep in [1, 2, 10] {
            let cut = full.len() - keep;
            let p = write_tmp("trunc.zip", &full[..cut]);
            assert_eq!(package_health(&p), PackageHealth::Corrupt, "cut {cut}");
            let _ = std::fs::remove_file(&p);
        }
    }

    #[test]
    fn good_zip_is_valid() {
        let p = write_tmp("ok.zip", &zip_with_comment("ok"));
        assert_eq!(package_health(&p), PackageHealth::Valid);
        let _ = std::fs::remove_file(&p);
    }

    /// 尾部截断：旧实现只读首条目，此处必然漏报。
    #[test]
    fn unitypackage_tail_truncation_is_corrupt() {
        let full = unitypackage_multi(8, 8192);
        let p = write_tmp("tail.unitypackage", &full[..full.len() / 2]);
        assert_eq!(package_health(&p), PackageHealth::Corrupt);
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn good_unitypackage_is_valid() {
        let p = write_tmp("ok.unitypackage", &unitypackage_multi(4, 4096));
        assert_eq!(package_health(&p), PackageHealth::Valid);
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn unparsable_exts_are_indeterminate() {
        for tag in ["junk.rar", "junk.7z", "junk.bin"] {
            let p = write_tmp(tag, b"\x00\x01garbage");
            assert_eq!(package_health(&p), PackageHealth::Indeterminate, "{tag}");
            assert!(!is_corrupt_package(&p), "{tag}");
            let _ = std::fs::remove_file(&p);
        }
    }

    /// 空文件即便格式不可解析也确证损坏：0 字节不可能是有效包。
    #[test]
    fn empty_unparsable_is_corrupt() {
        let p = write_tmp("empty.rar", b"");
        assert_eq!(package_health(&p), PackageHealth::Corrupt);
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn extension_dispatch_is_case_insensitive() {
        assert!(is_checkable(Path::new("a.ZIP")));
        assert!(is_checkable(Path::new("a.UnityPackage")));
        assert!(!is_checkable(Path::new("a.rar")));
        assert!(!is_checkable(Path::new("a")));
    }

    fn tmp_dir(tag: &str) -> std::path::PathBuf {
        static TEST_SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "bvt_integrity_dir_{}_{}_{tag}",
            std::process::id(),
            seq
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn fake_png_bytes(payload_len: usize) -> Vec<u8> {
        let mut out = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        out.resize(8 + payload_len, 0x42);
        out
    }

    fn fake_jpg_bytes(payload_len: usize) -> Vec<u8> {
        let mut out = vec![0xFF, 0xD8, 0xFF, 0xE0];
        out.resize(4 + payload_len, 0x24);
        out
    }

    struct TestUnityEntry<'a> {
        guid: &'a str,
        pathname: &'a str,
        asset: Option<&'a [u8]>,
        preview: Option<&'a [u8]>,
    }

    fn build_unitypackage(items: &[TestUnityEntry<'_>]) -> Vec<u8> {
        let mut tar_buf = Vec::new();
        {
            let mut b = tar::Builder::new(&mut tar_buf);
            for item in items {
                let mut h_pn = tar::Header::new_gnu();
                h_pn.set_size(item.pathname.len() as u64);
                h_pn.set_cksum();
                b.append_data(
                    &mut h_pn,
                    format!("{}/pathname", item.guid),
                    item.pathname.as_bytes(),
                )
                .unwrap();

                if let Some(asset) = item.asset {
                    let mut h_a = tar::Header::new_gnu();
                    h_a.set_size(asset.len() as u64);
                    h_a.set_cksum();
                    b.append_data(&mut h_a, format!("{}/asset", item.guid), asset)
                        .unwrap();
                }
                if let Some(preview) = item.preview {
                    let mut h_p = tar::Header::new_gnu();
                    h_p.set_size(preview.len() as u64);
                    h_p.set_cksum();
                    b.append_data(&mut h_p, format!("{}/preview.png", item.guid), preview)
                        .unwrap();
                }
            }
            b.finish().unwrap();
        }
        let mut e = GzEncoder::new(Vec::new(), Compression::default());
        e.write_all(&tar_buf).unwrap();
        e.finish().unwrap()
    }

    fn build_zip_with_files(files: &[(&str, &[u8], zip::CompressionMethod)]) -> Vec<u8> {
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut buf);
            for (name, data, method) in files {
                let o = zip::write::SimpleFileOptions::default().compression_method(*method);
                w.start_file(*name, o).unwrap();
                w.write_all(data).unwrap();
            }
            w.finish().unwrap();
        }
        buf.into_inner()
    }

    #[test]
    fn validate_entry_key_accepts_safe_keys_and_rejects_dangerous_ones() {
        for ok in [
            "0123456789abcdef0123456789abcdef",
            "0123456789abcdef0123456789abcdef/asset",
            "0123456789abcdef0123456789abcdef/preview.png",
            "Assets/Textures/body.png",
            "模型/贴图/身体.png",
            "file..name.png",
        ] {
            assert!(validate_entry_key(ok).is_ok(), "should accept {ok}");
        }

        for bad in [
            "",
            "..",
            "../secret.png",
            "a/../b.png",
            "a/..",
            r"a\..\b.png",
            "/etc/passwd",
            r"\Windows\System32",
            "C:",
            "C:/Windows/win.ini",
            r"d:\secret.png",
            "foo\0bar.png",
            "foo\nbar.png",
            "foo\rbar.png",
            "foo\tbar.png",
            "foo\x1fbar.png",
            "foo\x7fbar.png",
        ] {
            assert!(validate_entry_key(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn build_asset_tree_nests_sorts_aggregates_and_preserves_unity_dirs() {
        let entries = vec![
            AssetTreeEntry {
                path: "Assets/Textures/body.png\n00".to_string(),
                size: 2048,
                is_dir: false,
                guid: Some("aaaa0000000000000000000000000001".to_string()),
                has_preview: true,
                preview_key: None,
            },
            AssetTreeEntry {
                path: "Assets/Textures".to_string(),
                size: 0,
                is_dir: true,
                guid: Some("aaaa0000000000000000000000000000".to_string()),
                has_preview: false,
                preview_key: None,
            },
            AssetTreeEntry {
                path: r"Assets\Models\avatar.prefab".to_string(),
                size: 1024,
                is_dir: false,
                guid: Some("aaaa0000000000000000000000000002".to_string()),
                has_preview: false,
                preview_key: None,
            },
            AssetTreeEntry {
                path: "Assets/readme.txt".to_string(),
                size: 100,
                is_dir: false,
                guid: Some("aaaa0000000000000000000000000003".to_string()),
                has_preview: false,
                preview_key: None,
            },
            AssetTreeEntry {
                path: "Assets/Textures/raw_tex.jpg".to_string(),
                size: 512,
                is_dir: false,
                guid: Some("aaaa0000000000000000000000000004".to_string()),
                has_preview: false,
                preview_key: None,
            },
            AssetTreeEntry {
                path: "../evil/escape.png".to_string(),
                size: 999,
                is_dir: false,
                guid: None,
                has_preview: false,
                preview_key: None,
            },
        ];

        let tree = build_asset_tree(&entries);
        assert_eq!(tree.len(), 1);
        let assets = &tree[0];
        assert_eq!(assets.name, "Assets");
        assert!(assets.is_dir);
        assert_eq!(assets.size, 2048 + 1024 + 100 + 512);
        assert_eq!(assets.children.len(), 3);
        assert_eq!(assets.children[0].name, "Models");
        assert!(assets.children[0].is_dir);
        assert_eq!(assets.children[1].name, "Textures");
        assert!(assets.children[1].is_dir);
        assert_eq!(
            assets.children[1].guid.as_deref(),
            Some("aaaa0000000000000000000000000000")
        );
        assert_eq!(assets.children[1].size, 2048 + 512);
        assert_eq!(assets.children[2].name, "readme.txt");
        assert!(!assets.children[2].is_dir);
        assert!(!assets.children[2].is_image);
        assert_eq!(assets.children[2].preview_key, None);

        let tex_children = &assets.children[1].children;
        assert_eq!(tex_children.len(), 2);
        assert_eq!(tex_children[0].name, "body.png");
        assert!(tex_children[0].has_preview);
        assert!(tex_children[0].is_image);
        assert_eq!(
            tex_children[0].preview_key.as_deref(),
            Some("aaaa0000000000000000000000000001")
        );
        assert_eq!(tex_children[1].name, "raw_tex.jpg");
        assert!(!tex_children[1].has_preview);
        assert!(tex_children[1].is_image);
        assert_eq!(
            tex_children[1].preview_key.as_deref(),
            Some("aaaa0000000000000000000000000004/asset")
        );
    }

    #[test]
    fn preview_archive_tree_unitypackage_single_pass_caches_previews() {
        let dir = tmp_dir("unity_tree");
        let cache = dir.join("cache");
        let pkg_path = dir.join("sample.unitypackage");
        let g1 = "0123456789abcdef0123456789abcdef";
        let g2 = "fedcba9876543210fedcba9876543210";
        let g_dir = "11111111111111111111111111111111";
        let png = fake_png_bytes(64);
        let jpg = fake_jpg_bytes(48);

        let raw = build_unitypackage(&[
            TestUnityEntry {
                guid: g_dir,
                pathname: "Assets/Avatar",
                asset: None,
                preview: None,
            },
            TestUnityEntry {
                guid: g1,
                pathname: "Assets/Avatar/model.prefab",
                asset: Some(b"prefab-payload"),
                preview: Some(&png),
            },
            TestUnityEntry {
                guid: g2,
                pathname: "Assets/Avatar/albedo.jpg",
                asset: Some(&jpg),
                preview: None,
            },
        ]);
        std::fs::write(&pkg_path, &raw).unwrap();

        let tree_pv = preview_archive_tree(&pkg_path, Some(&cache)).unwrap();
        assert_eq!(tree_pv.format, "unitypackage");
        assert_eq!(tree_pv.total_entries, 3);
        assert!(!tree_pv.truncated);
        assert_eq!(tree_pv.cached_previews.len(), 1);
        let cached_p = tree_pv.cached_previews.get(g1).expect("preview cached");
        assert!(cached_p.is_file());
        assert!(cached_p.starts_with(&cache));
        assert_eq!(cached_p.extension().and_then(|e| e.to_str()), Some("png"));
        assert_eq!(std::fs::read(cached_p).unwrap(), png);

        let extracted_hit =
            extract_archive_preview_image(&pkg_path, g1, MAX_SINGLE_PREVIEW_BYTES, Some(&cache))
                .unwrap();
        assert_eq!(&extracted_hit, cached_p);

        let extracted_asset = extract_archive_preview_image(
            &pkg_path,
            &format!("{g2}/asset"),
            MAX_SINGLE_PREVIEW_BYTES,
            Some(&cache),
        )
        .unwrap();
        assert!(extracted_asset.is_file());
        assert_eq!(
            extracted_asset.extension().and_then(|e| e.to_str()),
            Some("jpg")
        );
        assert_eq!(std::fs::read(&extracted_asset).unwrap(), jpg);

        let extracted_fallback =
            extract_archive_preview_image(&pkg_path, g2, MAX_SINGLE_PREVIEW_BYTES, Some(&cache))
                .unwrap();
        assert_eq!(std::fs::read(&extracted_fallback).unwrap(), jpg);

        let json = serde_json::to_string(&tree_pv).unwrap();
        let back: ArchiveTreePreview = serde_json::from_str(&json).unwrap();
        assert_eq!(back, tree_pv);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_archive_tree_and_extract_for_zip() {
        let dir = tmp_dir("zip_tree");
        let cache = dir.join("cache");
        let zip_path = dir.join("pack.zip");
        let png = fake_png_bytes(80);
        let raw = build_zip_with_files(&[
            ("docs/readme.txt", b"hello", zip::CompressionMethod::Stored),
            ("textures/body.png", &png, zip::CompressionMethod::Deflated),
        ]);
        std::fs::write(&zip_path, &raw).unwrap();

        let pv = preview_archive_tree(&zip_path, Some(&cache)).unwrap();
        assert_eq!(pv.format, "zip");
        assert_eq!(pv.total_entries, 2);
        assert!(!pv.truncated);
        assert!(pv.cached_previews.is_empty());
        assert_eq!(pv.tree.len(), 2);
        assert_eq!(pv.tree[0].name, "docs");
        assert_eq!(pv.tree[1].name, "textures");
        let img_node = &pv.tree[1].children[0];
        assert_eq!(img_node.name, "body.png");
        assert!(img_node.is_image);
        assert_eq!(img_node.preview_key.as_deref(), Some("textures/body.png"));

        let extracted = extract_archive_preview_image(
            &zip_path,
            "textures/body.png",
            MAX_SINGLE_PREVIEW_BYTES,
            Some(&cache),
        )
        .unwrap();
        assert!(extracted.is_file());
        assert_eq!(std::fs::read(&extracted).unwrap(), png);

        let pv2 = preview_archive_tree(&zip_path, Some(&cache)).unwrap();
        assert_eq!(
            pv2.cached_previews.get("textures/body.png"),
            Some(&extracted)
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn extract_archive_preview_image_blocks_zip_and_gzip_bombs() {
        let dir = tmp_dir("bomb");
        let cache = dir.join("cache");

        let big_zeros = vec![0u8; 512 * 1024];
        let zip_path = dir.join("bomb.zip");
        let raw_zip = build_zip_with_files(&[(
            "textures/huge.png",
            &big_zeros,
            zip::CompressionMethod::Deflated,
        )]);
        std::fs::write(&zip_path, &raw_zip).unwrap();
        let err = extract_archive_preview_image(&zip_path, "textures/huge.png", 4096, Some(&cache))
            .unwrap_err();
        assert!(err.contains("超出上限"), "unexpected err: {err}");

        let g_bomb = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let up_path = dir.join("bomb.unitypackage");
        let raw_up = build_unitypackage(&[TestUnityEntry {
            guid: g_bomb,
            pathname: "Assets/huge.prefab",
            asset: Some(b"small"),
            preview: Some(&big_zeros),
        }]);
        std::fs::write(&up_path, &raw_up).unwrap();
        let err_up =
            extract_archive_preview_image(&up_path, g_bomb, 4096, Some(&cache)).unwrap_err();
        assert!(err_up.contains("超出上限"), "unexpected err: {err_up}");

        assert!(
            extract_archive_preview_image(&zip_path, "../escape.png", 4096, Some(&cache)).is_err()
        );
        assert!(
            extract_archive_preview_image(&zip_path, "textures/huge.png", 0, Some(&cache)).is_err()
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn extract_archive_preview_image_enforces_cap_even_on_cache_hit() {
        let dir = tmp_dir("cap_cache_hit");
        let cache = dir.join("cache");
        let zip_path = dir.join("img.zip");
        let png = fake_png_bytes(1024);
        let raw = build_zip_with_files(&[("a.png", &png, zip::CompressionMethod::Stored)]);
        std::fs::write(&zip_path, &raw).unwrap();

        let p = extract_archive_preview_image(&zip_path, "a.png", 4096, Some(&cache)).unwrap();
        assert!(p.is_file());

        let err = extract_archive_preview_image(&zip_path, "a.png", 64, Some(&cache)).unwrap_err();
        assert!(err.contains("超出上限"), "unexpected err: {err}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn evict_cache_lru_removes_oldest_and_prunes_empty_dirs() {
        let cache = tmp_dir("lru");
        let d_old = cache.join("fp_old");
        let d_new = cache.join("fp_new");
        std::fs::create_dir_all(&d_old).unwrap();
        std::fs::create_dir_all(&d_new).unwrap();

        let f1 = d_old.join("a.png");
        let f2 = d_new.join("b.png");
        let f3 = d_new.join("c.png");
        std::fs::write(&f1, vec![1u8; 500]).unwrap();
        std::fs::write(&f2, vec![2u8; 500]).unwrap();
        std::fs::write(&f3, vec![3u8; 500]).unwrap();

        let base = UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        std::fs::OpenOptions::new()
            .write(true)
            .open(&f1)
            .unwrap()
            .set_modified(base)
            .unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&f2)
            .unwrap()
            .set_modified(base + std::time::Duration::from_secs(10))
            .unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&f3)
            .unwrap()
            .set_modified(base + std::time::Duration::from_secs(20))
            .unwrap();

        evict_cache_lru(&cache, 900);

        assert!(!f1.exists(), "oldest file should be evicted");
        assert!(!d_old.exists(), "empty fingerprint subdir should be pruned");
        assert!(!f2.exists(), "second oldest needed to get under 900 bytes");
        assert!(f3.exists(), "newest file should survive");
        assert!(cache.is_dir(), "cache root must remain");

        let _ = std::fs::remove_dir_all(&cache);
    }

    #[test]
    fn preview_archive_tree_rejects_unsupported_and_corrupt_archives() {
        let dir = tmp_dir("err_tree");
        let cache = dir.join("cache");

        let rar = dir.join("a.rar");
        std::fs::write(&rar, b"not-a-rar").unwrap();
        assert!(
            preview_archive_tree(&rar, Some(&cache))
                .unwrap_err()
                .contains("不支持的格式")
        );

        let full = unitypackage_multi(6, 4096);
        let bad = dir.join("trunc.unitypackage");
        std::fs::write(&bad, &full[..full.len() / 2]).unwrap();
        assert!(preview_archive_tree(&bad, Some(&cache)).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn archive_fingerprint_changes_when_archive_changes() {
        let dir = tmp_dir("fp");
        let p = dir.join("a.zip");
        std::fs::write(&p, b"1234").unwrap();
        let fp1 = archive_fingerprint(&p).unwrap();
        let fp1_again = archive_fingerprint(&p).unwrap();
        assert_eq!(fp1, fp1_again);

        std::fs::write(&p, b"12345678").unwrap();
        let fp2 = archive_fingerprint(&p).unwrap();
        assert_ne!(fp1, fp2);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_nested_unitypackage_inside_zip() {
        let dir = tmp_dir("nested_unity");
        let cache = dir.join("cache");
        let png = fake_png_bytes(64);
        let guid = "11111111222222223333333344444444";
        let readme_guid = "aaaaaaaaaaaaaaaabbbbbbbbbbbbbbbb";
        let readme_text = "こんにちは、テスト README です。\n";
        let pkg_bytes = build_unitypackage(&[
            TestUnityEntry {
                guid,
                pathname: "Assets/Test/tex.png",
                asset: Some(&png),
                preview: Some(&png),
            },
            TestUnityEntry {
                guid: readme_guid,
                pathname: "Assets/Test/README_ja.txt",
                asset: Some(readme_text.as_bytes()),
                preview: None,
            },
        ]);
        let zip_bytes = build_zip_with_files(&[(
            "HitsujiHaregi-Kipfel-.unitypackage",
            &pkg_bytes,
            zip::CompressionMethod::Stored,
        )]);
        let outer_zip = dir.join("outer.zip");
        std::fs::write(&outer_zip, &zip_bytes).unwrap();

        let pv = preview_nested_archive_tree(
            &outer_zip,
            "HitsujiHaregi-Kipfel-.unitypackage",
            Some(&cache),
        )
        .unwrap();
        assert_eq!(pv.format, "unitypackage");
        assert_eq!(pv.total_entries, 2);
        assert_eq!(pv.tree.len(), 1);
        assert_eq!(pv.tree[0].name, "Assets");
        assert_eq!(pv.cached_previews.len(), 1);

        let img = extract_nested_archive_preview_image(
            &outer_zip,
            "HitsujiHaregi-Kipfel-.unitypackage",
            guid,
            MAX_SINGLE_PREVIEW_BYTES,
            Some(&cache),
        )
        .unwrap();
        assert!(img.is_file());
        assert_eq!(std::fs::read(&img).unwrap(), png);

        let (text, truncated) = extract_nested_archive_text_entry(
            &outer_zip,
            "HitsujiHaregi-Kipfel-.unitypackage",
            &format!("{readme_guid}/asset"),
            MAX_TEXT_PREVIEW_BYTES,
            Some(&cache),
        )
        .unwrap();
        assert!(!truncated);
        assert_eq!(text, readme_text);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
