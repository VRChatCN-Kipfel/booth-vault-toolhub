//! 后台常驻 daemon（adb-server 模型）：独占 `vault.redb`、`http-cache.redb` 与 `library-index.json`。
//!
//! 行为契约：
//! - 跨平台本地 IPC 统一走 `interprocess` 的 `GenericFilePath`（Windows 命名管道 / Unix UDS），
//!   客户端绝不直接打开任何 redb 文件；
//! - 端点权限必须收紧到仅当前用户（Windows SDDL / Unix 0700 目录 + 0600 socket，macOS 用 umask 兜底）；
//! - 严禁开启 `reclaim_name` / `try_overwrite`，抢不到端点立即零副作用退出；
//! - daemon 永远不写继承的 stdin/stdout/stderr（避免污染 `booth mcp` 的 JSON-RPC 通道），
//!   所有诊断写带 5 MiB 轮转的日志文件；
//! - 协议帧严禁传输 Cookie / `dlurl` / token，HTTP 缓存作用域只传 SHA-256 摘要标签；
//! - `vault.redb` 打开失败只回报可操作错误，绝不自动删除、改名或重建。

use std::collections::{BTreeMap, HashMap};
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use interprocess::local_socket::{
    GenericFilePath, Listener, ListenerOptions, Stream, ToFsName as _,
    traits::{ListenerExt as _, Stream as _},
};
use serde::{Deserialize, Serialize};

use crate::audit::{
    COVER_FILENAME, LibraryItem, list_library_cached as audit_list_library_cached, root_key_of,
};
use crate::cache::{Cache, Scope, StoredEntry, TTL_ITEM, scope_of};
use crate::fetch::{ITEM_JSON_URL, ItemJson, parse_item_body};
use crate::query::{CompletionItem, QueryableItem, parse_query, suggest_completions};
use crate::vault::{
    EffectiveItem, ItemMeta, META_SOURCE_DIR_NAME, MigrationBatchReport, SortOrder, UserOverrides,
    VaultDb, VaultList, VaultStats, migrate_root_batch, sort_items,
};

pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;
pub const WRITE_QUEUE_CAP: usize = 256;

const LOG_ROTATE_BYTES: u64 = 5 * 1024 * 1024;
const MAX_SPAWN_RESTARTS: usize = 2;
const CONNECT_RETRY_BUDGET: Duration = Duration::from_secs(4);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

pub const ENV_DAEMON_ENDPOINT: &str = "BOOTH_DAEMON_ENDPOINT";
pub const ENV_DAEMON_CONFIG_DIR: &str = "BOOTH_DAEMON_CONFIG_DIR";

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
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

pub fn write_frame<W: Write>(w: &mut W, payload: &[u8]) -> io::Result<()> {
    if payload.len() > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("帧体超过上限: {} > {MAX_FRAME_BYTES} 字节", payload.len()),
        ));
    }
    let len = u32::try_from(payload.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "帧长溢出 u32"))?;
    w.write_all(&len.to_le_bytes())?;
    w.write_all(payload)?;
    w.flush()
}

pub fn read_frame<R: Read>(r: &mut R) -> io::Result<Vec<u8>> {
    let mut len_buf = [0u8; 4];
    r.read_exact(&mut len_buf)?;
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("非法帧长度: {len}（允许 1..={MAX_FRAME_BYTES}）"),
        ));
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf)?;
    Ok(buf)
}

mod bytes_b64 {
    use serde::{Deserialize, Deserializer, Serializer, de};

    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    pub fn encode(input: &[u8]) -> String {
        let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
        let mut i = 0;
        while i < input.len() {
            let b0 = input[i];
            let b1 = if i + 1 < input.len() { input[i + 1] } else { 0 };
            let b2 = if i + 2 < input.len() { input[i + 2] } else { 0 };
            let n = ((b0 as u32) << 16) | ((b1 as u32) << 8) | (b2 as u32);
            out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
            if i + 1 < input.len() {
                out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
            } else {
                out.push('=');
            }
            if i + 2 < input.len() {
                out.push(TABLE[(n & 0x3F) as usize] as char);
            } else {
                out.push('=');
            }
            i += 3;
        }
        out
    }

    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }

    pub fn decode(input: &str) -> Result<Vec<u8>, String> {
        let bytes = input.as_bytes();
        if !bytes.len().is_multiple_of(4) {
            return Err("base64 长度不是 4 的倍数".to_string());
        }
        let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
        for chunk in bytes.as_chunks::<4>().0 {
            let a = val(chunk[0]).ok_or_else(|| "非法 base64 字符".to_string())?;
            let b = val(chunk[1]).ok_or_else(|| "非法 base64 字符".to_string())?;
            out.push((a << 2) | (b >> 4));
            if chunk[2] != b'=' {
                let c = val(chunk[2]).ok_or_else(|| "非法 base64 字符".to_string())?;
                out.push((b << 4) | (c >> 2));
                if chunk[3] != b'=' {
                    let d = val(chunk[3]).ok_or_else(|| "非法 base64 字符".to_string())?;
                    out.push((c << 6) | d);
                }
            } else if chunk[3] != b'=' {
                return Err("非法 base64 填充".to_string());
            }
        }
        Ok(out)
    }

    pub fn serialize<S>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(&encode(bytes))
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Vec<u8>, D::Error>
    where
        D: Deserializer<'de>,
    {
        let s = String::deserialize(deserializer)?;
        decode(&s).map_err(de::Error::custom)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DaemonPaths {
    pub endpoint: PathBuf,
    pub vault_db: PathBuf,
    pub http_cache_db: PathBuf,
    pub library_index: PathBuf,
    pub log_file: PathBuf,
}

fn non_empty_env(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[cfg(windows)]
fn default_endpoint_for(config_dir: &Path) -> PathBuf {
    use sha2::{Digest, Sha256};

    let mut hasher = Sha256::new();
    if let Ok(user) = std::env::var("USERNAME") {
        hasher.update(user.to_ascii_lowercase().as_bytes());
    }
    hasher.update(b"\x1f");
    if let Ok(domain) = std::env::var("USERDOMAIN") {
        hasher.update(domain.to_ascii_lowercase().as_bytes());
    }
    hasher.update(b"\x1f");
    hasher.update(config_dir.to_string_lossy().to_ascii_lowercase().as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(16);
    for b in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    PathBuf::from(format!(r"\\.\pipe\booth-vault-toolhub-{hex}"))
}

#[cfg(not(windows))]
fn default_endpoint_for(config_dir: &Path) -> PathBuf {
    config_dir.join("daemon.sock")
}

pub fn default_paths() -> Result<DaemonPaths, String> {
    let config_dir = match non_empty_env(ENV_DAEMON_CONFIG_DIR) {
        Some(dir) => PathBuf::from(dir),
        None => crate::config::user_config_dir()
            .ok_or_else(|| "无法解析用户配置目录（请设置 BOOTH_DAEMON_CONFIG_DIR）".to_string())?,
    };
    let endpoint = match non_empty_env(ENV_DAEMON_ENDPOINT) {
        Some(ep) => PathBuf::from(ep),
        None => default_endpoint_for(&config_dir),
    };
    Ok(DaemonPaths {
        endpoint,
        vault_db: config_dir.join("vault.redb"),
        http_cache_db: config_dir.join("http-cache.redb"),
        library_index: config_dir.join("library-index.json"),
        log_file: config_dir.join("daemon.log"),
    })
}

fn exe_fingerprint_of(exe: &Path) -> Option<(PathBuf, u64, u128)> {
    let canonical = std::fs::canonicalize(exe).unwrap_or_else(|_| exe.to_path_buf());
    let meta = std::fs::metadata(&canonical).ok()?;
    let len = meta.len();
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some((canonical, len, mtime_ns))
}

pub fn exe_build_id_for(exe: &Path) -> String {
    let ver = env!("CARGO_PKG_VERSION");
    match exe_fingerprint_of(exe) {
        Some((_, len, mtime_ns)) => format!("{ver}:{len}:{mtime_ns}"),
        None => format!("{ver}:unknown"),
    }
}

pub fn current_exe_build_id() -> String {
    std::env::current_exe()
        .map(|p| exe_build_id_for(&p))
        .unwrap_or_else(|_| format!("{}:unknown", env!("CARGO_PKG_VERSION")))
}

fn exe_changed(initial: &Option<(PathBuf, u64, u128)>) -> bool {
    let Some((path, init_len, init_mtime)) = initial else {
        return false;
    };
    let Ok(meta) = std::fs::metadata(path) else {
        return true;
    };
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    meta.len() != *init_len || mtime_ns != *init_mtime
}

pub fn scope_to_tag(scope: Scope) -> String {
    match scope {
        Scope::Anonymous => "anon".to_string(),
        Scope::LoggedIn(h) => format!("auth:{h:016x}"),
    }
}

pub fn tag_to_scope(tag: &str) -> Scope {
    if let Some(hex) = tag.strip_prefix("auth:")
        && hex.len() == 16
        && let Ok(h) = u64::from_str_radix(hex, 16)
    {
        return Scope::LoggedIn(h);
    }
    Scope::Anonymous
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HandshakeInfo {
    pub protocol_version: u32,
    pub exe_build_id: String,
    pub pid: u32,
    pub vault_ready: bool,
    pub cache_ready: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DaemonStatus {
    pub pid: u32,
    pub protocol_version: u32,
    pub version: String,
    pub exe_build_id: String,
    pub endpoint: String,
    pub vault_ready: bool,
    pub cache_ready: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_error: Option<String>,
    pub write_queue_len: usize,
    pub write_queue_cap: usize,
    pub active_jobs: usize,
    pub uptime_secs: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StoredEntryDto {
    pub status: u16,
    pub final_url: String,
    #[serde(with = "bytes_b64")]
    pub body: Vec<u8>,
    #[serde(default)]
    pub diag_headers: String,
}

impl From<StoredEntry> for StoredEntryDto {
    fn from(e: StoredEntry) -> Self {
        Self {
            status: e.status,
            final_url: e.final_url,
            body: e.body,
            diag_headers: e.diag_headers,
        }
    }
}

impl From<&StoredEntry> for StoredEntryDto {
    fn from(e: &StoredEntry) -> Self {
        Self {
            status: e.status,
            final_url: e.final_url.clone(),
            body: e.body.clone(),
            diag_headers: e.diag_headers.clone(),
        }
    }
}

impl From<StoredEntryDto> for StoredEntry {
    fn from(e: StoredEntryDto) -> Self {
        Self {
            status: e.status,
            final_url: e.final_url,
            body: e.body,
            diag_headers: e.diag_headers,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LibraryItemDto {
    pub id: String,
    pub name: String,
    pub path: String,
    pub category: String,
}

impl From<LibraryItem> for LibraryItemDto {
    fn from(it: LibraryItem) -> Self {
        Self {
            id: it.id,
            name: it.name,
            path: it.path.display().to_string(),
            category: it.category,
        }
    }
}

impl From<LibraryItemDto> for LibraryItem {
    fn from(it: LibraryItemDto) -> Self {
        Self {
            id: it.id,
            name: it.name,
            path: PathBuf::from(it.path),
            category: it.category,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VersionStatusUpdate {
    pub item_id: String,
    pub remote_version: Option<String>,
    pub missing_free_count: usize,
    pub checked_at: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DaemonJobState {
    Running,
    Completed,
    Cancelled,
    RateLimited,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DaemonJobInfo {
    pub job_id: String,
    pub kind: String,
    pub root: String,
    pub state: DaemonJobState,
    pub total: usize,
    pub done: usize,
    pub succeeded: usize,
    pub skipped: usize,
    pub failed: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_item_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub started_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum DaemonOp {
    Handshake {
        protocol_version: u32,
        exe_build_id: String,
    },
    Status,
    Stop,
    CacheGet {
        scope_tag: String,
        url: String,
        ttl: u64,
    },
    CachePut {
        scope_tag: String,
        url: String,
        entry: StoredEntryDto,
    },
    CacheRemove {
        scope_tag: String,
        url: String,
    },
    CacheStats,
    CacheClear,
    ListLibraryCached {
        root: String,
        force: bool,
    },
    RefreshLibraryCache {
        root: String,
    },
    VaultListItems {
        root: String,
        query: Option<String>,
        sort: SortOrder,
    },
    VaultGetItem {
        root: String,
        item_id: String,
    },
    VaultResolveItemPath {
        root: String,
        item_id: String,
    },
    VaultSuggestCompletions {
        root: String,
        input: String,
        cursor: usize,
        limit: usize,
    },
    VaultMigrateBatch {
        root: String,
        max_items: usize,
        force_rescan: bool,
    },
    VaultSetOverrides {
        root: String,
        item_id: String,
        overrides: UserOverrides,
    },
    VaultListLists,
    VaultUpsertList {
        list: VaultList,
    },
    VaultDeleteList {
        list_id: String,
    },
    VaultUpdateVersionStatus {
        root: String,
        updates: Vec<VersionStatusUpdate>,
    },
    VaultStartEnrich {
        root: String,
        item_ids: Option<Vec<String>>,
        rate_limit_secs: f64,
    },
    VaultJobStatus {
        job_id: String,
    },
    VaultCancelJob {
        job_id: String,
    },
    VaultStats,
    VaultCheck,
    VaultCompact,
    VaultExport,
    VaultImportBackup {
        data: serde_json::Value,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum DaemonData {
    Ack,
    HandshakeAck(HandshakeInfo),
    Status(DaemonStatus),
    CacheEntry(Option<StoredEntryDto>),
    CacheStats {
        count: usize,
        path: String,
    },
    LibraryItems(Vec<LibraryItemDto>),
    VaultItems {
        items: Vec<EffectiveItem>,
        fallback_from_index: bool,
    },
    VaultItem(Option<Box<EffectiveItem>>),
    ItemPath(Option<String>),
    Completions(Vec<CompletionItem>),
    Migration(MigrationBatchReport),
    Lists(Vec<VaultList>),
    JobStarted {
        job_id: String,
    },
    JobStatus(Option<DaemonJobInfo>),
    VaultStats(VaultStats),
    VaultCheck {
        ok: bool,
        detail: String,
    },
    VaultCompact {
        compacted: bool,
    },
    VaultExport(serde_json::Value),
    VaultImport {
        overrides: usize,
        lists: usize,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FrameRequest {
    pub request_id: u64,
    pub op: DaemonOp,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FrameResponse {
    pub request_id: u64,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<DaemonData>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct EffectiveQueryAdapter<'a>(&'a EffectiveItem);

impl QueryableItem for EffectiveQueryAdapter<'_> {
    fn item_id(&self) -> &str {
        &self.0.meta.item_id
    }

    fn title(&self) -> &str {
        &self.0.meta.title
    }

    fn shop_name(&self) -> &str {
        &self.0.meta.shop_name
    }

    fn category_dir(&self) -> &str {
        &self.0.meta.category_dir
    }

    fn category_official(&self) -> Option<&str> {
        self.0.meta.category_official.as_deref()
    }

    fn category_override(&self) -> Option<&str> {
        self.0
            .overrides
            .as_ref()
            .and_then(|o| o.category.as_deref())
    }

    fn sub_category_official(&self) -> Option<&str> {
        self.0.meta.sub_category_official.as_deref()
    }

    fn sub_category_override(&self) -> Option<&str> {
        self.0
            .overrides
            .as_ref()
            .and_then(|o| o.sub_category.as_deref())
    }

    fn effective_tags(&self) -> Vec<String> {
        self.0.effective_tags()
    }

    fn description_excerpt(&self) -> Option<&str> {
        self.0.meta.description_excerpt.as_deref()
    }

    fn effective_is_adult(&self) -> Option<bool> {
        self.0.effective_is_adult()
    }

    fn archive_exts(&self) -> &[String] {
        &self.0.meta.archive_exts
    }

    fn is_missing_three_piece(&self) -> bool {
        self.0.is_missing_three_piece()
    }

    fn is_unindexed(&self) -> bool {
        self.0.meta.meta_fetched_at.is_none()
    }

    fn is_outdated(&self) -> bool {
        self.0.is_outdated()
    }
}

struct DaemonLogger {
    path: PathBuf,
    file: Mutex<Option<File>>,
}

impl DaemonLogger {
    fn new(path: PathBuf) -> Self {
        Self {
            path,
            file: Mutex::new(None),
        }
    }

    fn log(&self, level: &str, msg: &str) {
        let Ok(mut guard) = self.file.lock() else {
            return;
        };
        if let Some(parent) = self.path.parent()
            && !parent.as_os_str().is_empty()
        {
            let _ = std::fs::create_dir_all(parent);
        }
        let need_rotate = std::fs::metadata(&self.path)
            .map(|m| m.len() >= LOG_ROTATE_BYTES)
            .unwrap_or(false);
        if need_rotate {
            *guard = None;
            let rotated = self.path.with_extension("log.1");
            let _ = std::fs::remove_file(&rotated);
            let _ = std::fs::rename(&self.path, &rotated);
        }
        if guard.is_none() {
            *guard = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.path)
                .ok();
        }
        if let Some(f) = guard.as_mut() {
            let _ = writeln!(
                f,
                "[{}][pid={}][{level}] {msg}",
                now_secs(),
                std::process::id()
            );
            let _ = f.flush();
        }
    }
}

#[cfg(all(
    unix,
    not(any(target_os = "linux", target_os = "android", target_os = "freebsd"))
))]
struct UmaskGuard(libc::mode_t);

#[cfg(all(
    unix,
    not(any(target_os = "linux", target_os = "android", target_os = "freebsd"))
))]
impl UmaskGuard {
    fn new(mask: libc::mode_t) -> Self {
        // SAFETY: `umask` is a standard POSIX syscall; we immediately restore the prior mask on drop.
        let prev = unsafe { libc::umask(mask) };
        Self(prev)
    }
}

#[cfg(all(
    unix,
    not(any(target_os = "linux", target_os = "android", target_os = "freebsd"))
))]
impl Drop for UmaskGuard {
    fn drop(&mut self) {
        // SAFETY: Restores the process umask saved in `UmaskGuard::new`.
        unsafe {
            libc::umask(self.0);
        }
    }
}

struct EndpointCleanup {
    endpoint: PathBuf,
}

impl Drop for EndpointCleanup {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            let _ = std::fs::remove_file(&self.endpoint);
        }
        #[cfg(not(unix))]
        {
            let _ = &self.endpoint;
        }
    }
}

fn connect_endpoint(endpoint: &Path) -> io::Result<Stream> {
    let name = endpoint.to_fs_name::<GenericFilePath>()?;
    Stream::connect(name)
}

fn bind_listener_once(endpoint: &Path) -> io::Result<Listener> {
    #[cfg(unix)]
    if let Some(parent) = endpoint.parent()
        && !parent.as_os_str().is_empty()
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::create_dir_all(parent)?;
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))?;
    }

    let name = endpoint.to_fs_name::<GenericFilePath>()?;
    // 行为契约：必须关闭 `reclaim_name` 与 `try_overwrite`，绝不允许后启动进程删掉活 daemon 的端点。
    let opts = ListenerOptions::new()
        .name(name)
        .reclaim_name(false)
        .try_overwrite(false);

    #[cfg(windows)]
    let opts = {
        use interprocess::os::windows::{
            ToWtf16 as _, local_socket::ListenerOptionsExt as _,
            security_descriptor::SecurityDescriptor,
        };
        let sddl = "D:P(A;;GA;;;OW)(A;;GA;;;SY)"
            .to_wtf_16()
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
        opts.security_descriptor(SecurityDescriptor::deserialize(&sddl)?)
    };

    #[cfg(any(target_os = "linux", target_os = "android", target_os = "freebsd"))]
    let opts = {
        use interprocess::os::unix::local_socket::ListenerOptionsExt as _;
        opts.mode(0o600)
    };

    #[cfg(all(
        unix,
        not(any(target_os = "linux", target_os = "android", target_os = "freebsd"))
    ))]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let _umask = UmaskGuard::new(0o077);
        let listener = opts.create_sync()?;
        drop(_umask);
        let _ = std::fs::set_permissions(endpoint, std::fs::Permissions::from_mode(0o600));
        Ok(listener)
    }

    #[cfg(not(all(
        unix,
        not(any(target_os = "linux", target_os = "android", target_os = "freebsd"))
    )))]
    {
        opts.create_sync()
    }
}

enum AcquireOutcome {
    Won(Listener),
    AlreadyOwned,
}

fn acquire_listener(endpoint: &Path, logger: &DaemonLogger) -> Result<AcquireOutcome, String> {
    match bind_listener_once(endpoint) {
        Ok(listener) => Ok(AcquireOutcome::Won(listener)),
        Err(e) => {
            #[cfg(windows)]
            {
                let occupied = matches!(
                    e.kind(),
                    io::ErrorKind::AddrInUse
                        | io::ErrorKind::PermissionDenied
                        | io::ErrorKind::AlreadyExists
                );
                if occupied {
                    match connect_endpoint(endpoint) {
                        Ok(_) => {
                            logger.log("INFO", "端点已被运行中的 daemon 占用，当前进程静默退出");
                            return Ok(AcquireOutcome::AlreadyOwned);
                        }
                        Err(ce) if ce.raw_os_error() == Some(231) => {
                            logger.log("INFO", "端点管道繁忙（已有活 daemon），当前进程静默退出");
                            return Ok(AcquireOutcome::AlreadyOwned);
                        }
                        Err(_) if e.kind() == io::ErrorKind::AddrInUse => {
                            logger.log("INFO", "端点已存在，当前进程静默退出");
                            return Ok(AcquireOutcome::AlreadyOwned);
                        }
                        Err(_) => {}
                    }
                }
                Err(format!(
                    "绑定 daemon 命名管道失败 {}: {e}",
                    endpoint.display()
                ))
            }

            #[cfg(unix)]
            {
                if e.kind() == io::ErrorKind::AddrInUse {
                    match connect_endpoint(endpoint) {
                        Ok(_) => {
                            logger.log("INFO", "UDS 端点已被运行中的 daemon 占用，静默退出");
                            return Ok(AcquireOutcome::AlreadyOwned);
                        }
                        Err(ce)
                            if matches!(
                                ce.kind(),
                                io::ErrorKind::ConnectionRefused | io::ErrorKind::NotFound
                            ) =>
                        {
                            logger.log("WARN", "检测到残留 UDS socket（连接被拒），清理后重试一次");
                            let _ = std::fs::remove_file(endpoint);
                            match bind_listener_once(endpoint) {
                                Ok(listener) => return Ok(AcquireOutcome::Won(listener)),
                                Err(e2) if e2.kind() == io::ErrorKind::AddrInUse => {
                                    logger.log("INFO", "重试绑定时被竞态 daemon 抢占，静默退出");
                                    return Ok(AcquireOutcome::AlreadyOwned);
                                }
                                Err(e2) => {
                                    return Err(format!(
                                        "清理残留 socket 后重绑失败 {}: {e2}",
                                        endpoint.display()
                                    ));
                                }
                            }
                        }
                        Err(_) => {
                            logger.log("INFO", "UDS 端点已存在且不可覆盖，静默退出");
                            return Ok(AcquireOutcome::AlreadyOwned);
                        }
                    }
                }
                Err(format!("绑定 daemon UDS 失败 {}: {e}", endpoint.display()))
            }
        }
    }
}

enum WriteCommand {
    CachePut {
        scope: Scope,
        url: String,
        entry: StoredEntry,
        reply: mpsc::SyncSender<Result<(), String>>,
    },
    CacheRemove {
        scope: Scope,
        url: String,
        reply: mpsc::SyncSender<Result<(), String>>,
    },
    CacheClear {
        reply: mpsc::SyncSender<Result<(), String>>,
    },
    ListLibraryCached {
        root: PathBuf,
        force: bool,
        reply: mpsc::SyncSender<Result<Vec<LibraryItemDto>, String>>,
    },
    RefreshLibraryCache {
        root: PathBuf,
        reply: mpsc::SyncSender<Result<(), String>>,
    },
    VaultMigrateBatch {
        root: PathBuf,
        max_items: usize,
        force_rescan: bool,
        reply: mpsc::SyncSender<Result<MigrationBatchReport, String>>,
    },
    VaultSetOverrides {
        root_key: String,
        item_id: String,
        overrides: UserOverrides,
        reply: mpsc::SyncSender<Result<(), String>>,
    },
    VaultUpsertList {
        list: VaultList,
        reply: mpsc::SyncSender<Result<(), String>>,
    },
    VaultDeleteList {
        list_id: String,
        reply: mpsc::SyncSender<Result<(), String>>,
    },
    VaultUpdateVersionStatus {
        root_key: String,
        updates: Vec<VersionStatusUpdate>,
        reply: mpsc::SyncSender<Result<(), String>>,
    },
    VaultApplyRemoteMeta {
        root_key: String,
        item_id: String,
        remote: Box<ItemJson>,
        shop_avatar_local: Option<String>,
        reply: mpsc::SyncSender<Result<(), String>>,
    },
    VaultCheck {
        reply: mpsc::SyncSender<Result<(bool, String), String>>,
    },
    VaultCompact {
        reply: mpsc::SyncSender<Result<bool, String>>,
    },
    VaultImportBackup {
        data: serde_json::Value,
        reply: mpsc::SyncSender<Result<(usize, usize), String>>,
    },
}

struct WriteQueue {
    tx: Mutex<Option<mpsc::SyncSender<WriteCommand>>>,
    queued: Arc<AtomicUsize>,
}

impl WriteQueue {
    fn new(tx: mpsc::SyncSender<WriteCommand>, queued: Arc<AtomicUsize>) -> Self {
        Self {
            tx: Mutex::new(Some(tx)),
            queued,
        }
    }

    fn len(&self) -> usize {
        self.queued.load(Ordering::Relaxed)
    }

    fn close(&self) {
        if let Ok(mut guard) = self.tx.lock() {
            *guard = None;
        }
    }

    fn submit<T>(
        &self,
        make_cmd: impl FnOnce(mpsc::SyncSender<Result<T, String>>) -> WriteCommand,
    ) -> Result<T, String> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        let sender = {
            let guard = self.tx.lock().map_err(|_| "写入队列锁异常".to_string())?;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| "daemon 正在关闭，拒绝写入".to_string())?
        };
        self.queued.fetch_add(1, Ordering::Relaxed);
        match sender.try_send(make_cmd(reply_tx)) {
            Ok(()) => {}
            Err(mpsc::TrySendError::Full(_)) => {
                self.queued.fetch_sub(1, Ordering::Relaxed);
                return Err(crate::i18n::pick(
                    "库忙，请稍后重试",
                    "データベースがビジーです。しばらくして再試行してください",
                    "Library is busy; try again later",
                )
                .to_string());
            }
            Err(mpsc::TrySendError::Disconnected(_)) => {
                self.queued.fetch_sub(1, Ordering::Relaxed);
                return Err("daemon 写入队列已关闭".to_string());
            }
        }
        reply_rx
            .recv()
            .map_err(|_| "daemon 写入线程已中断".to_string())?
    }
}

struct JobEntry {
    info: DaemonJobInfo,
    cancel: Arc<AtomicBool>,
}

struct DaemonState {
    paths: DaemonPaths,
    started_at: Instant,
    exe_build_id: String,
    initial_exe: Option<(PathBuf, u64, u128)>,
    vault: Option<Arc<RwLock<VaultDb>>>,
    vault_error: Option<String>,
    cache: Option<Arc<Cache>>,
    cache_error: Option<String>,
    write_queue: WriteQueue,
    jobs: Mutex<HashMap<String, JobEntry>>,
    job_seq: AtomicU64,
    shutdown: AtomicBool,
    logger: Arc<DaemonLogger>,
}

impl DaemonState {
    fn vault_ref(&self) -> Result<&Arc<RwLock<VaultDb>>, String> {
        self.vault.as_ref().ok_or_else(|| {
            self.vault_error
                .clone()
                .unwrap_or_else(|| "vault 数据库未就绪".to_string())
        })
    }

    fn cache_ref(&self) -> Result<&Arc<Cache>, String> {
        self.cache.as_ref().ok_or_else(|| {
            self.cache_error
                .clone()
                .unwrap_or_else(|| "http-cache 数据库未就绪".to_string())
        })
    }

    fn handshake_info(&self) -> HandshakeInfo {
        HandshakeInfo {
            protocol_version: PROTOCOL_VERSION,
            exe_build_id: self.exe_build_id.clone(),
            pid: std::process::id(),
            vault_ready: self.vault.is_some(),
            cache_ready: self.cache.is_some(),
            vault_error: self.vault_error.clone(),
            cache_error: self.cache_error.clone(),
        }
    }

    fn status_info(&self) -> DaemonStatus {
        let active_jobs = self
            .jobs
            .lock()
            .map(|m| {
                m.values()
                    .filter(|j| j.info.state == DaemonJobState::Running)
                    .count()
            })
            .unwrap_or(0);
        DaemonStatus {
            pid: std::process::id(),
            protocol_version: PROTOCOL_VERSION,
            version: crate::update::local_version(),
            exe_build_id: self.exe_build_id.clone(),
            endpoint: self.paths.endpoint.display().to_string(),
            vault_ready: self.vault.is_some(),
            cache_ready: self.cache.is_some(),
            vault_error: self.vault_error.clone(),
            cache_error: self.cache_error.clone(),
            write_queue_len: self.write_queue.len(),
            write_queue_cap: WRITE_QUEUE_CAP,
            active_jobs,
            uptime_secs: self.started_at.elapsed().as_secs(),
        }
    }

    fn request_shutdown(&self, reason: &str) {
        if !self.shutdown.swap(true, Ordering::AcqRel) {
            self.logger.log("INFO", &format!("收到退出触发: {reason}"));
            if let Ok(jobs) = self.jobs.lock() {
                for job in jobs.values() {
                    job.cancel.store(true, Ordering::Release);
                }
            }
            let _ = connect_endpoint(&self.paths.endpoint);
        }
    }
}

#[derive(Deserialize)]
struct FallbackLibraryIndex {
    root: String,
    categories: BTreeMap<String, FallbackCategory>,
}

#[derive(Deserialize)]
struct FallbackCategory {
    items: Vec<FallbackItem>,
}

#[derive(Deserialize)]
struct FallbackItem {
    id: String,
    name: String,
    dir: String,
}

fn load_fallback_items(
    index_path: &Path,
    root: &Path,
    root_key: &str,
) -> Option<Vec<EffectiveItem>> {
    let text = std::fs::read_to_string(index_path).ok()?;
    let idx: FallbackLibraryIndex = serde_json::from_str(&text).ok()?;
    if idx.root != root_key {
        return None;
    }
    let mut out = Vec::new();
    for (cat_rel, cat) in idx.categories {
        let cat_clean = cat_rel.replace('\\', "/");
        let cat_trimmed = cat_clean.trim_matches('/');
        for it in cat.items {
            let dir_rel = if cat_trimmed.is_empty() {
                it.dir.clone()
            } else {
                format!("{cat_trimmed}/{}", it.dir)
            };
            let item_dir = resolve_safe_item_path(root, &dir_rel).ok();
            let has_cover = item_dir
                .as_deref()
                .is_some_and(|d| d.join(COVER_FILENAME).is_file());
            out.push(EffectiveItem {
                meta: ItemMeta {
                    root_key: root_key.to_string(),
                    item_id: it.id,
                    dir_rel,
                    category_dir: cat_trimmed.to_string(),
                    title: it.name,
                    has_cover,
                    meta_source: META_SOURCE_DIR_NAME,
                    ..Default::default()
                },
                overrides: None,
            });
        }
    }
    (!out.is_empty()).then_some(out)
}

fn resolve_safe_item_path(root: &Path, dir_rel: &str) -> Result<PathBuf, String> {
    if dir_rel.is_empty() || dir_rel.bytes().any(|b| b == 0 || b < 0x20) {
        return Err("非法商品相对路径".to_string());
    }
    let mut path = root.to_path_buf();
    let mut seg_count = 0usize;
    for seg in dir_rel.split('/') {
        if seg.is_empty() {
            continue;
        }
        if seg == "." || seg == ".." || seg.contains('\\') || seg.contains(':') {
            return Err(format!("拒绝越界路径段: {seg}"));
        }
        path.push(seg);
        seg_count += 1;
    }
    if seg_count == 0 {
        return Err("商品相对路径为空".to_string());
    }
    Ok(path)
}

struct WriterContext {
    vault: Option<Arc<RwLock<VaultDb>>>,
    vault_error: Option<String>,
    cache: Option<Arc<Cache>>,
    cache_error: Option<String>,
    library_index_path: PathBuf,
}

fn spawn_writer_thread(
    rx: mpsc::Receiver<WriteCommand>,
    queued: Arc<AtomicUsize>,
    ctx: WriterContext,
) -> JoinHandle<()> {
    let WriterContext {
        vault,
        vault_error,
        cache,
        cache_error,
        library_index_path,
    } = ctx;
    let vault_err = move || {
        vault_error
            .clone()
            .unwrap_or_else(|| "vault 数据库未就绪".to_string())
    };
    let cache_err = move || {
        cache_error
            .clone()
            .unwrap_or_else(|| "http-cache 数据库未就绪".to_string())
    };

    thread::Builder::new()
        .name("bvt-daemon-writer".to_string())
        .spawn(move || {
            while let Ok(cmd) = rx.recv() {
                queued.fetch_sub(1, Ordering::Relaxed);
                match cmd {
                    WriteCommand::CachePut {
                        scope,
                        url,
                        entry,
                        reply,
                    } => {
                        let res = match cache.as_ref() {
                            Some(c) => {
                                c.put(scope, &url, &entry);
                                Ok(())
                            }
                            None => Err(cache_err()),
                        };
                        let _ = reply.send(res);
                    }
                    WriteCommand::CacheRemove { scope, url, reply } => {
                        let res = match cache.as_ref() {
                            Some(c) => {
                                c.remove(scope, &url);
                                Ok(())
                            }
                            None => Err(cache_err()),
                        };
                        let _ = reply.send(res);
                    }
                    WriteCommand::CacheClear { reply } => {
                        let res = match cache.as_ref() {
                            Some(c) => {
                                c.clear();
                                Ok(())
                            }
                            None => Err(cache_err()),
                        };
                        let _ = reply.send(res);
                    }
                    WriteCommand::ListLibraryCached { root, force, reply } => {
                        let items =
                            audit_list_library_cached(&root, Some(&library_index_path), force)
                                .into_iter()
                                .map(LibraryItemDto::from)
                                .collect();
                        let _ = reply.send(Ok(items));
                    }
                    WriteCommand::RefreshLibraryCache { root, reply } => {
                        if root.is_dir() {
                            let _ =
                                audit_list_library_cached(&root, Some(&library_index_path), false);
                        }
                        let _ = reply.send(Ok(()));
                    }
                    WriteCommand::VaultMigrateBatch {
                        root,
                        max_items,
                        force_rescan,
                        reply,
                    } => {
                        let res = match vault.as_ref() {
                            Some(v) => match v.read() {
                                Ok(db) => migrate_root_batch(&db, &root, max_items, force_rescan),
                                Err(_) => Err("vault 读锁中毒".to_string()),
                            },
                            None => Err(vault_err()),
                        };
                        let _ = reply.send(res);
                    }
                    WriteCommand::VaultSetOverrides {
                        root_key,
                        item_id,
                        overrides,
                        reply,
                    } => {
                        let res = match vault.as_ref() {
                            Some(v) => match v.read() {
                                Ok(db) => db.set_overrides(&root_key, &item_id, &overrides),
                                Err(_) => Err("vault 读锁中毒".to_string()),
                            },
                            None => Err(vault_err()),
                        };
                        let _ = reply.send(res);
                    }
                    WriteCommand::VaultUpsertList { list, reply } => {
                        let res = match vault.as_ref() {
                            Some(v) => match v.read() {
                                Ok(db) => db.upsert_list(&list),
                                Err(_) => Err("vault 读锁中毒".to_string()),
                            },
                            None => Err(vault_err()),
                        };
                        let _ = reply.send(res);
                    }
                    WriteCommand::VaultDeleteList { list_id, reply } => {
                        let res = match vault.as_ref() {
                            Some(v) => match v.read() {
                                Ok(db) => db.delete_list(&list_id).map(|_| ()),
                                Err(_) => Err("vault 读锁中毒".to_string()),
                            },
                            None => Err(vault_err()),
                        };
                        let _ = reply.send(res);
                    }
                    WriteCommand::VaultUpdateVersionStatus {
                        root_key,
                        updates,
                        reply,
                    } => {
                        let res = match vault.as_ref() {
                            Some(v) => match v.read() {
                                Ok(db) => {
                                    let mut out = Ok(());
                                    for u in updates {
                                        if let Err(e) = db.update_version_status(
                                            &root_key,
                                            &u.item_id,
                                            u.remote_version,
                                            u.missing_free_count,
                                            u.checked_at,
                                        ) {
                                            out = Err(e);
                                            break;
                                        }
                                    }
                                    out
                                }
                                Err(_) => Err("vault 读锁中毒".to_string()),
                            },
                            None => Err(vault_err()),
                        };
                        let _ = reply.send(res);
                    }
                    WriteCommand::VaultApplyRemoteMeta {
                        root_key,
                        item_id,
                        remote,
                        shop_avatar_local,
                        reply,
                    } => {
                        let res = match vault.as_ref() {
                            Some(v) => match v.read() {
                                Ok(db) => db
                                    .apply_remote_meta(
                                        &root_key,
                                        &item_id,
                                        &remote,
                                        shop_avatar_local,
                                    )
                                    .map(|_| ()),
                                Err(_) => Err("vault 读锁中毒".to_string()),
                            },
                            None => Err(vault_err()),
                        };
                        let _ = reply.send(res);
                    }
                    WriteCommand::VaultCheck { reply } => {
                        let res = match vault.as_ref() {
                            Some(v) => match v.write() {
                                Ok(mut db) => match db.check_integrity() {
                                    Ok(true) => Ok((
                                        true,
                                        crate::i18n::pick(
                                            "完整性校验通过",
                                            "整合性チェックに合格しました",
                                            "Integrity check passed",
                                        )
                                        .to_string(),
                                    )),
                                    Ok(false) => Ok((
                                        false,
                                        crate::i18n::pick(
                                            "完整性校验发现修复项或不一致",
                                            "整合性チェックで修復項目または不整合が見つかりました",
                                            "Integrity check found repairs or inconsistencies",
                                        )
                                        .to_string(),
                                    )),
                                    Err(e) => Ok((false, e)),
                                },
                                Err(_) => Err("vault 写锁中毒".to_string()),
                            },
                            None => Err(vault_err()),
                        };
                        let _ = reply.send(res);
                    }
                    WriteCommand::VaultCompact { reply } => {
                        let res = match vault.as_ref() {
                            Some(v) => match v.write() {
                                Ok(mut db) => db.compact(),
                                Err(_) => Err("vault 写锁中毒".to_string()),
                            },
                            None => Err(vault_err()),
                        };
                        let _ = reply.send(res);
                    }
                    WriteCommand::VaultImportBackup { data, reply } => {
                        let res = match vault.as_ref() {
                            Some(v) => match v.read() {
                                Ok(db) => db.import_backup(&data),
                                Err(_) => Err("vault 读锁中毒".to_string()),
                            },
                            None => Err(vault_err()),
                        };
                        let _ = reply.send(res);
                    }
                }
            }
        })
        .expect("spawn daemon writer thread")
}

fn update_job(state: &DaemonState, job_id: &str, f: impl FnOnce(&mut DaemonJobInfo)) {
    if let Ok(mut jobs) = state.jobs.lock()
        && let Some(entry) = jobs.get_mut(job_id)
    {
        f(&mut entry.info);
    }
}

fn start_enrich_job(
    state: Arc<DaemonState>,
    root: String,
    item_ids: Option<Vec<String>>,
    rate_limit_secs: f64,
) -> Result<String, String> {
    let vault = state.vault_ref()?;
    let root_path = PathBuf::from(&root);
    let root_key = root_key_of(&root_path);
    let items = vault
        .read()
        .map_err(|_| "vault 读锁中毒".to_string())?
        .list_items(&root_key)?;

    let targets: Vec<String> = match item_ids {
        Some(ids) => {
            let wanted: std::collections::HashSet<String> = ids.into_iter().collect();
            items
                .into_iter()
                .filter(|it| wanted.contains(&it.meta.item_id))
                .map(|it| it.meta.item_id)
                .collect()
        }
        None => items
            .into_iter()
            .filter(|it| it.meta.meta_fetched_at.is_none())
            .map(|it| it.meta.item_id)
            .collect(),
    };

    // 行为契约：联网补齐强制遵守 0.5~0.8s 限速基线，防止触发 BOOTH 风控。
    let effective_rate = if rate_limit_secs <= 0.0 {
        crate::config::default_rate_limit_secs()
    } else {
        rate_limit_secs.max(0.5)
    };

    let seq = state.job_seq.fetch_add(1, Ordering::Relaxed) + 1;
    let job_id = format!("enrich-{}-{seq}", now_secs());
    let cancel = Arc::new(AtomicBool::new(false));
    let started_at = now_secs();
    let total = targets.len();

    let info = DaemonJobInfo {
        job_id: job_id.clone(),
        kind: "enrich".to_string(),
        root: root.clone(),
        state: if total == 0 {
            DaemonJobState::Completed
        } else {
            DaemonJobState::Running
        },
        total,
        done: 0,
        succeeded: 0,
        skipped: 0,
        failed: 0,
        current_item_id: None,
        error: None,
        started_at,
        finished_at: (total == 0).then_some(started_at),
    };

    {
        let mut jobs = state.jobs.lock().map_err(|_| "任务表锁异常".to_string())?;
        jobs.insert(
            job_id.clone(),
            JobEntry {
                info,
                cancel: Arc::clone(&cancel),
            },
        );
    }

    if total == 0 {
        return Ok(job_id);
    }

    let jid = job_id.clone();
    let worker_state = Arc::clone(&state);
    let _ = thread::Builder::new()
        .name(format!("bvt-enrich-{seq}"))
        .spawn(move || {
            let cfg = crate::config::load_config();
            let cookie = crate::config::resolve_cookie(None, &cfg);
            let scope = scope_of(cookie.as_deref());
            let client = crate::session::make_session(&cfg, cookie.as_deref());
            let mut did_network_fetch = false;

            for item_id in targets {
                if cancel.load(Ordering::Acquire) || worker_state.shutdown.load(Ordering::Acquire) {
                    update_job(&worker_state, &jid, |j| {
                        j.state = DaemonJobState::Cancelled;
                        j.current_item_id = None;
                        j.finished_at = Some(now_secs());
                    });
                    return;
                }

                update_job(&worker_state, &jid, |j| {
                    j.current_item_id = Some(item_id.clone());
                });

                let url = ITEM_JSON_URL.replace("{id}", &item_id);
                let mut parsed: Option<ItemJson> = None;

                if let Some(cache) = worker_state.cache.as_ref()
                    && let Some(entry) = cache.get(scope, &url, TTL_ITEM)
                {
                    if entry.status == 200
                        && let Ok(item) = parse_item_body(&entry.body, &item_id)
                    {
                        parsed = Some(item);
                    } else {
                        let _ =
                            worker_state
                                .write_queue
                                .submit(|reply| WriteCommand::CacheRemove {
                                    scope,
                                    url: url.clone(),
                                    reply,
                                });
                    }
                }

                if parsed.is_none() {
                    if did_network_fetch {
                        crate::download::sleep_rate_limit(effective_rate);
                    }
                    if cancel.load(Ordering::Acquire)
                        || worker_state.shutdown.load(Ordering::Acquire)
                    {
                        update_job(&worker_state, &jid, |j| {
                            j.state = DaemonJobState::Cancelled;
                            j.current_item_id = None;
                            j.finished_at = Some(now_secs());
                        });
                        return;
                    }

                    let mut headers = crate::session::default_headers();
                    headers.insert(
                        reqwest::header::ACCEPT,
                        reqwest::header::HeaderValue::from_static("application/json"),
                    );
                    did_network_fetch = true;

                    match crate::http::get(&client, &url, headers) {
                        Ok(resp) => {
                            let status = resp.status().as_u16();
                            let final_url = resp.url().to_string();
                            let diag = crate::http::collect_diag_headers(&resp);
                            let body = resp.bytes().map(|b| b.to_vec()).unwrap_or_default();

                            if status == 403 || status == 429 {
                                let detail = crate::http::describe_failure(
                                    &format!("enrich {item_id}"),
                                    status,
                                    &final_url,
                                    &body,
                                    &diag,
                                );
                                worker_state.logger.log("WARN", &detail);
                                update_job(&worker_state, &jid, |j| {
                                    j.state = DaemonJobState::RateLimited;
                                    j.error = Some(detail);
                                    j.current_item_id = None;
                                    j.finished_at = Some(now_secs());
                                });
                                return;
                            }

                            if status == 200 && !body.is_empty() {
                                let entry = StoredEntry {
                                    status,
                                    final_url,
                                    body: body.clone(),
                                    diag_headers: diag,
                                };
                                let _ = worker_state.write_queue.submit(|reply| {
                                    WriteCommand::CachePut {
                                        scope,
                                        url: url.clone(),
                                        entry,
                                        reply,
                                    }
                                });
                                match parse_item_body(&body, &item_id) {
                                    Ok(item) => parsed = Some(item),
                                    Err(e) => {
                                        worker_state.logger.log("WARN", &e);
                                    }
                                }
                            }
                        }
                        Err(e) => {
                            worker_state
                                .logger
                                .log("WARN", &format!("enrich {item_id} 网络失败: {e}"));
                        }
                    }
                }

                let ok = if let Some(remote) = parsed {
                    worker_state
                        .write_queue
                        .submit(|reply| WriteCommand::VaultApplyRemoteMeta {
                            root_key: root_key.clone(),
                            item_id: item_id.clone(),
                            remote: Box::new(remote),
                            shop_avatar_local: None,
                            reply,
                        })
                        .is_ok()
                } else {
                    false
                };

                update_job(&worker_state, &jid, |j| {
                    j.done += 1;
                    if ok {
                        j.succeeded += 1;
                    } else {
                        j.failed += 1;
                    }
                });
            }

            update_job(&worker_state, &jid, |j| {
                j.state = DaemonJobState::Completed;
                j.current_item_id = None;
                j.finished_at = Some(now_secs());
            });
        });

    Ok(job_id)
}

fn load_effective_items_for_root(
    state: &DaemonState,
    root: &str,
) -> Result<(Vec<EffectiveItem>, bool), String> {
    let vault = state.vault_ref()?;
    let root_path = Path::new(root);
    let root_key = root_key_of(root_path);
    let items = vault
        .read()
        .map_err(|_| "vault 读锁中毒".to_string())?
        .list_items(&root_key)?;
    if !items.is_empty() {
        return Ok((items, false));
    }
    if let Some(fallback) = load_fallback_items(&state.paths.library_index, root_path, &root_key) {
        return Ok((fallback, true));
    }
    Ok((items, false))
}

fn dispatch_op(state: &Arc<DaemonState>, op: DaemonOp) -> (Result<DaemonData, String>, bool) {
    match op {
        DaemonOp::Handshake {
            protocol_version: _,
            exe_build_id: _,
        } => {
            let changed = exe_changed(&state.initial_exe);
            let info = state.handshake_info();
            if changed {
                state.request_shutdown("检测到当前可执行文件已被替换或删除");
            }
            (Ok(DaemonData::HandshakeAck(info)), changed)
        }
        DaemonOp::Status => {
            if exe_changed(&state.initial_exe) {
                state.request_shutdown("状态检查发现当前可执行文件已被替换或删除");
            }
            (Ok(DaemonData::Status(state.status_info())), false)
        }
        DaemonOp::Stop => (Ok(DaemonData::Ack), true),
        DaemonOp::CacheGet {
            scope_tag,
            url,
            ttl,
        } => {
            if ttl == 0 {
                return (Ok(DaemonData::CacheEntry(None)), false);
            }
            let res = state.cache_ref().map(|c| {
                let scope = tag_to_scope(&scope_tag);
                DaemonData::CacheEntry(c.get(scope, &url, ttl).map(StoredEntryDto::from))
            });
            (res, false)
        }
        DaemonOp::CachePut {
            scope_tag,
            url,
            entry,
        } => {
            let scope = tag_to_scope(&scope_tag);
            let res = state
                .write_queue
                .submit(|reply| WriteCommand::CachePut {
                    scope,
                    url,
                    entry: entry.into(),
                    reply,
                })
                .map(|()| DaemonData::Ack);
            (res, false)
        }
        DaemonOp::CacheRemove { scope_tag, url } => {
            let scope = tag_to_scope(&scope_tag);
            let res = state
                .write_queue
                .submit(|reply| WriteCommand::CacheRemove { scope, url, reply })
                .map(|()| DaemonData::Ack);
            (res, false)
        }
        DaemonOp::CacheStats => {
            let res = state.cache_ref().map(|c| DaemonData::CacheStats {
                count: c.count(),
                path: state.paths.http_cache_db.display().to_string(),
            });
            (res, false)
        }
        DaemonOp::CacheClear => {
            let res = state
                .write_queue
                .submit(|reply| WriteCommand::CacheClear { reply })
                .map(|()| DaemonData::Ack);
            (res, false)
        }
        DaemonOp::ListLibraryCached { root, force } => {
            let res = state
                .write_queue
                .submit(|reply| WriteCommand::ListLibraryCached {
                    root: PathBuf::from(root),
                    force,
                    reply,
                })
                .map(DaemonData::LibraryItems);
            (res, false)
        }
        DaemonOp::RefreshLibraryCache { root } => {
            let res = state
                .write_queue
                .submit(|reply| WriteCommand::RefreshLibraryCache {
                    root: PathBuf::from(root),
                    reply,
                })
                .map(|()| DaemonData::Ack);
            (res, false)
        }
        DaemonOp::VaultListItems { root, query, sort } => {
            let res = (|| -> Result<DaemonData, String> {
                let (mut items, fallback_from_index) = load_effective_items_for_root(state, &root)?;
                if let Some(q) = query.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    let expr = parse_query(q).map_err(|e| e.to_string())?;
                    items.retain(|it| expr.matches(&EffectiveQueryAdapter(it)));
                }
                sort_items(&mut items, sort);
                Ok(DaemonData::VaultItems {
                    items,
                    fallback_from_index,
                })
            })();
            (res, false)
        }
        DaemonOp::VaultGetItem { root, item_id } => {
            let res = (|| -> Result<DaemonData, String> {
                let vault = state.vault_ref()?;
                let root_key = root_key_of(Path::new(&root));
                let item = vault
                    .read()
                    .map_err(|_| "vault 读锁中毒".to_string())?
                    .get_item(&root_key, &item_id)?;
                Ok(DaemonData::VaultItem(item.map(Box::new)))
            })();
            (res, false)
        }
        DaemonOp::VaultResolveItemPath { root, item_id } => {
            let res = (|| -> Result<DaemonData, String> {
                let vault = state.vault_ref()?;
                let root_path = Path::new(&root);
                let root_key = root_key_of(root_path);
                let dir_rel = vault
                    .read()
                    .map_err(|_| "vault 读锁中毒".to_string())?
                    .get_item_dir_rel(&root_key, &item_id)?;
                let dir_rel = match dir_rel {
                    Some(rel) => Some(rel),
                    None => load_fallback_items(&state.paths.library_index, root_path, &root_key)
                        .and_then(|items| {
                            items
                                .into_iter()
                                .find(|it| it.meta.item_id == item_id)
                                .map(|it| it.meta.dir_rel)
                        }),
                };
                match dir_rel {
                    Some(rel) => {
                        let resolved = resolve_safe_item_path(root_path, &rel)?;
                        Ok(DaemonData::ItemPath(Some(resolved.display().to_string())))
                    }
                    None => Ok(DaemonData::ItemPath(None)),
                }
            })();
            (res, false)
        }
        DaemonOp::VaultSuggestCompletions {
            root,
            input,
            cursor,
            limit,
        } => {
            let res = (|| -> Result<DaemonData, String> {
                let (items, _) = load_effective_items_for_root(state, &root)?;
                let adapters: Vec<EffectiveQueryAdapter<'_>> =
                    items.iter().map(EffectiveQueryAdapter).collect();
                Ok(DaemonData::Completions(suggest_completions(
                    &adapters, &input, cursor, limit,
                )))
            })();
            (res, false)
        }
        DaemonOp::VaultMigrateBatch {
            root,
            max_items,
            force_rescan,
        } => {
            let res = state
                .write_queue
                .submit(|reply| WriteCommand::VaultMigrateBatch {
                    root: PathBuf::from(root),
                    max_items,
                    force_rescan,
                    reply,
                })
                .map(DaemonData::Migration);
            (res, false)
        }
        DaemonOp::VaultSetOverrides {
            root,
            item_id,
            overrides,
        } => {
            let root_key = root_key_of(Path::new(&root));
            let res = state
                .write_queue
                .submit(|reply| WriteCommand::VaultSetOverrides {
                    root_key,
                    item_id,
                    overrides,
                    reply,
                })
                .map(|()| DaemonData::Ack);
            (res, false)
        }
        DaemonOp::VaultListLists => {
            let res = (|| -> Result<DaemonData, String> {
                let vault = state.vault_ref()?;
                let lists = vault
                    .read()
                    .map_err(|_| "vault 读锁中毒".to_string())?
                    .list_lists()?;
                Ok(DaemonData::Lists(lists))
            })();
            (res, false)
        }
        DaemonOp::VaultUpsertList { list } => {
            let res = state
                .write_queue
                .submit(|reply| WriteCommand::VaultUpsertList { list, reply })
                .map(|()| DaemonData::Ack);
            (res, false)
        }
        DaemonOp::VaultDeleteList { list_id } => {
            let res = state
                .write_queue
                .submit(|reply| WriteCommand::VaultDeleteList { list_id, reply })
                .map(|()| DaemonData::Ack);
            (res, false)
        }
        DaemonOp::VaultUpdateVersionStatus { root, updates } => {
            let root_key = root_key_of(Path::new(&root));
            let res = state
                .write_queue
                .submit(|reply| WriteCommand::VaultUpdateVersionStatus {
                    root_key,
                    updates,
                    reply,
                })
                .map(|()| DaemonData::Ack);
            (res, false)
        }
        DaemonOp::VaultStartEnrich {
            root,
            item_ids,
            rate_limit_secs,
        } => {
            let res = start_enrich_job(Arc::clone(state), root, item_ids, rate_limit_secs)
                .map(|job_id| DaemonData::JobStarted { job_id });
            (res, false)
        }
        DaemonOp::VaultJobStatus { job_id } => {
            let res = state
                .jobs
                .lock()
                .map_err(|_| "任务表锁异常".to_string())
                .map(|jobs| DaemonData::JobStatus(jobs.get(&job_id).map(|e| e.info.clone())));
            (res, false)
        }
        DaemonOp::VaultCancelJob { job_id } => {
            let res = state
                .jobs
                .lock()
                .map_err(|_| "任务表锁异常".to_string())
                .and_then(|jobs| match jobs.get(&job_id) {
                    Some(entry) => {
                        entry.cancel.store(true, Ordering::Release);
                        Ok(DaemonData::Ack)
                    }
                    None => Err(match crate::i18n::current_locale() {
                        crate::i18n::Locale::ZhCn => format!("任务不存在: {job_id}"),
                        crate::i18n::Locale::Ja => format!("タスクが見つかりません: {job_id}"),
                        crate::i18n::Locale::En => format!("Job not found: {job_id}"),
                    }),
                });
            (res, false)
        }
        DaemonOp::VaultStats => {
            let res = (|| -> Result<DaemonData, String> {
                let vault = state.vault_ref()?;
                let stats = vault
                    .read()
                    .map_err(|_| "vault 读锁中毒".to_string())?
                    .stats()?;
                Ok(DaemonData::VaultStats(stats))
            })();
            (res, false)
        }
        DaemonOp::VaultCheck => {
            let res = state
                .write_queue
                .submit(|reply| WriteCommand::VaultCheck { reply })
                .map(|(ok, detail)| DaemonData::VaultCheck { ok, detail });
            (res, false)
        }
        DaemonOp::VaultCompact => {
            let res = state
                .write_queue
                .submit(|reply| WriteCommand::VaultCompact { reply })
                .map(|compacted| DaemonData::VaultCompact { compacted });
            (res, false)
        }
        DaemonOp::VaultExport => {
            let res = (|| -> Result<DaemonData, String> {
                let vault = state.vault_ref()?;
                let val = vault
                    .read()
                    .map_err(|_| "vault 读锁中毒".to_string())?
                    .export_backup()?;
                Ok(DaemonData::VaultExport(val))
            })();
            (res, false)
        }
        DaemonOp::VaultImportBackup { data } => {
            let res = state
                .write_queue
                .submit(|reply| WriteCommand::VaultImportBackup { data, reply })
                .map(|(overrides, lists)| DaemonData::VaultImport { overrides, lists });
            (res, false)
        }
    }
}

fn handle_connection(mut stream: Stream, state: Arc<DaemonState>) {
    loop {
        let payload = match read_frame(&mut stream) {
            Ok(p) => p,
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::UnexpectedEof
                        | io::ErrorKind::BrokenPipe
                        | io::ErrorKind::ConnectionReset
                ) =>
            {
                break;
            }
            Err(e) => {
                state
                    .logger
                    .log("WARN", &format!("读取帧失败，断开连接: {e}"));
                break;
            }
        };

        let req: FrameRequest = match serde_json::from_slice(&payload) {
            Ok(r) => r,
            Err(e) => {
                state
                    .logger
                    .log("WARN", &format!("非法请求 JSON，断开连接: {e}"));
                break;
            }
        };

        let (result, should_stop) = dispatch_op(&state, req.op);
        let resp = match result {
            Ok(data) => FrameResponse {
                request_id: req.request_id,
                ok: true,
                data: Some(data),
                error: None,
            },
            Err(error) => FrameResponse {
                request_id: req.request_id,
                ok: false,
                data: None,
                error: Some(error),
            },
        };

        let Ok(resp_bytes) = serde_json::to_vec(&resp) else {
            break;
        };
        if write_frame(&mut stream, &resp_bytes).is_err() {
            break;
        }
        if should_stop {
            state.request_shutdown("收到客户端 Stop 或 exe 变更");
            break;
        }
    }
}

pub fn run_daemon(paths: DaemonPaths) -> Result<(), String> {
    let logger = Arc::new(DaemonLogger::new(paths.log_file.clone()));
    let listener = match acquire_listener(&paths.endpoint, &logger)? {
        AcquireOutcome::Won(l) => l,
        AcquireOutcome::AlreadyOwned => return Ok(()),
    };
    let _endpoint_cleanup = EndpointCleanup {
        endpoint: paths.endpoint.clone(),
    };

    logger.log(
        "INFO",
        &format!("daemon 已接管端点: {}", paths.endpoint.display()),
    );

    let (vault, vault_error) = match VaultDb::open(&paths.vault_db) {
        Ok(db) => (Some(Arc::new(RwLock::new(db))), None),
        Err(e) => {
            logger.log("ERROR", &e);
            (None, Some(e))
        }
    };

    let (cache, cache_error) = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        Cache::open(&paths.http_cache_db)
    })) {
        Ok(Some(c)) => (Some(Arc::new(c)), None),
        Ok(None) => {
            let msg = format!(
                "打开 http-cache 数据库失败（可能被另一进程占用）: {}",
                paths.http_cache_db.display()
            );
            logger.log("ERROR", &msg);
            (None, Some(msg))
        }
        Err(payload) => {
            let msg = format!(
                "打开 http-cache 数据库时发生异常: {}",
                panic_payload_message(payload)
            );
            logger.log("ERROR", &msg);
            (None, Some(msg))
        }
    };

    let (write_tx, write_rx) = mpsc::sync_channel::<WriteCommand>(WRITE_QUEUE_CAP);
    let queued = Arc::new(AtomicUsize::new(0));
    let writer_handle = spawn_writer_thread(
        write_rx,
        Arc::clone(&queued),
        WriterContext {
            vault: vault.clone(),
            vault_error: vault_error.clone(),
            cache: cache.clone(),
            cache_error: cache_error.clone(),
            library_index_path: paths.library_index.clone(),
        },
    );

    let initial_exe = std::env::current_exe()
        .ok()
        .and_then(|p| exe_fingerprint_of(&p));
    let exe_build_id = current_exe_build_id();

    let state = Arc::new(DaemonState {
        paths: paths.clone(),
        started_at: Instant::now(),
        exe_build_id,
        initial_exe,
        vault,
        vault_error,
        cache,
        cache_error,
        write_queue: WriteQueue::new(write_tx, queued),
        jobs: Mutex::new(HashMap::new()),
        job_seq: AtomicU64::new(0),
        shutdown: AtomicBool::new(false),
        logger: Arc::clone(&logger),
    });

    for incoming in listener.incoming() {
        if state.shutdown.load(Ordering::Acquire) {
            break;
        }
        match incoming {
            Ok(stream) => {
                if state.shutdown.load(Ordering::Acquire) {
                    break;
                }
                let conn_state = Arc::clone(&state);
                let _ = thread::Builder::new()
                    .name("bvt-daemon-conn".to_string())
                    .spawn(move || handle_connection(stream, conn_state));
            }
            Err(e) => {
                if state.shutdown.load(Ordering::Acquire) {
                    break;
                }
                logger.log("WARN", &format!("accept 连接出错: {e}"));
                thread::sleep(Duration::from_millis(20));
            }
        }
    }

    state.write_queue.close();
    drop(listener);
    let _ = writer_handle.join();
    drop(state);
    logger.log("INFO", "daemon 已优雅退出");
    Ok(())
}

fn resolve_daemon_bin(override_bin: Option<&Path>) -> Result<PathBuf, String> {
    if let Some(p) = override_bin {
        return Ok(p.to_path_buf());
    }
    let cur = std::env::current_exe().map_err(|e| format!("无法获取当前可执行文件路径: {e}"))?;
    let exe_name = if cfg!(windows) { "booth.exe" } else { "booth" };
    if cur
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case(exe_name))
    {
        return Ok(cur);
    }
    if let Some(parent) = cur.parent() {
        let sibling = parent.join(exe_name);
        if sibling.is_file() {
            return Ok(sibling);
        }
    }
    Err(format!(
        "未找到 {exe_name} 可执行文件（已检查 {} 及其同目录）",
        cur.display()
    ))
}

#[cfg(unix)]
fn build_spawn_command(bin: &Path, paths: &DaemonPaths) -> Command {
    let mut cmd = Command::new(bin);
    cmd.arg("vault-daemon")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .env(ENV_DAEMON_ENDPOINT, &paths.endpoint);
    if let Some(dir) = paths.vault_db.parent()
        && !dir.as_os_str().is_empty()
    {
        cmd.env(ENV_DAEMON_CONFIG_DIR, dir);
    }
    cmd
}

#[cfg(windows)]
mod win_spawn {
    use std::ffi::{OsStr, OsString, c_void};
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    const CREATE_UNICODE_ENVIRONMENT: u32 = 0x0000_0400;
    const ERROR_ACCESS_DENIED: i32 = 5;

    #[repr(C)]
    struct StartupInfoW {
        cb: u32,
        lp_reserved: *mut u16,
        lp_desktop: *mut u16,
        lp_title: *mut u16,
        dw_x: u32,
        dw_y: u32,
        dw_x_size: u32,
        dw_y_size: u32,
        dw_x_count_chars: u32,
        dw_y_count_chars: u32,
        dw_fill_attribute: u32,
        dw_flags: u32,
        w_show_window: u16,
        cb_reserved2: u16,
        lp_reserved2: *mut u8,
        h_std_input: *mut c_void,
        h_std_output: *mut c_void,
        h_std_error: *mut c_void,
    }

    #[repr(C)]
    struct ProcessInformation {
        h_process: *mut c_void,
        h_thread: *mut c_void,
        dw_process_id: u32,
        dw_thread_id: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateProcessW(
            lp_application_name: *const u16,
            lp_command_line: *mut u16,
            lp_process_attributes: *const c_void,
            lp_thread_attributes: *const c_void,
            b_inherit_handles: i32,
            dw_creation_flags: u32,
            lp_environment: *const c_void,
            lp_current_directory: *const u16,
            lp_startup_info: *const StartupInfoW,
            lp_process_information: *mut ProcessInformation,
        ) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    fn to_wide_nul(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    fn build_env_block(overrides: &[(&str, &OsStr)]) -> Vec<u16> {
        let mut vars: Vec<(OsString, OsString)> = std::env::vars_os().collect();
        for (k, v) in overrides {
            vars.retain(|(ek, _)| !ek.to_string_lossy().eq_ignore_ascii_case(k));
            vars.push((OsString::from(k), v.to_os_string()));
        }
        vars.sort_by(|a, b| {
            a.0.to_string_lossy()
                .to_ascii_uppercase()
                .cmp(&b.0.to_string_lossy().to_ascii_uppercase())
        });
        let mut block = Vec::new();
        for (k, v) in vars {
            block.extend(k.encode_wide());
            block.push(b'=' as u16);
            block.extend(v.encode_wide());
            block.push(0);
        }
        block.push(0);
        block
    }

    fn spawn_once(
        app: &[u16],
        cmdline_base: &[u16],
        env_block: &[u16],
        flags: u32,
    ) -> io::Result<()> {
        let mut cmdline = cmdline_base.to_vec();
        // SAFETY: StartupInfoW / ProcessInformation are plain Win32 POD structs.
        let mut si: StartupInfoW = unsafe { std::mem::zeroed() };
        si.cb = std::mem::size_of::<StartupInfoW>() as u32;
        let mut pi: ProcessInformation = unsafe { std::mem::zeroed() };
        // `bInheritHandles = FALSE` 防止常驻 daemon 继承父进程 stdout/stderr 管道写端，
        // 否则用 `Command::output()` / `subprocess` 捕获输出的 CLI/MCP 调用方会永远阻塞等 EOF。
        let ok = unsafe {
            CreateProcessW(
                app.as_ptr(),
                cmdline.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                flags,
                env_block.as_ptr().cast(),
                std::ptr::null(),
                &si,
                &mut pi,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        unsafe {
            if !pi.h_thread.is_null() {
                CloseHandle(pi.h_thread);
            }
            if !pi.h_process.is_null() {
                CloseHandle(pi.h_process);
            }
        }
        Ok(())
    }

    pub fn spawn(bin: &Path, overrides: &[(&str, &OsStr)]) -> Result<(), String> {
        let app = to_wide_nul(bin.as_os_str());
        let mut cmd_os = OsString::from("\"");
        cmd_os.push(bin.as_os_str());
        cmd_os.push("\" vault-daemon");
        let cmdline = to_wide_nul(&cmd_os);
        let env_block = build_env_block(overrides);

        let base_flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_UNICODE_ENVIRONMENT;
        match spawn_once(
            &app,
            &cmdline,
            &env_block,
            base_flags | CREATE_BREAKAWAY_FROM_JOB,
        ) {
            Ok(()) => Ok(()),
            Err(e) if e.raw_os_error() == Some(ERROR_ACCESS_DENIED) => {
                spawn_once(&app, &cmdline, &env_block, base_flags)
                    .map_err(|e2| format!("拉起 daemon 失败 ({}): {e2}", bin.display()))
            }
            Err(e) => Err(format!("拉起 daemon 失败 ({}): {e}", bin.display())),
        }
    }
}

fn spawn_daemon(paths: &DaemonPaths, spawn_bin: Option<&Path>) -> Result<(), String> {
    let bin = resolve_daemon_bin(spawn_bin)?;

    #[cfg(windows)]
    {
        let mut overrides: Vec<(&str, &std::ffi::OsStr)> =
            vec![(ENV_DAEMON_ENDPOINT, paths.endpoint.as_os_str())];
        if let Some(dir) = paths.vault_db.parent()
            && !dir.as_os_str().is_empty()
        {
            overrides.push((ENV_DAEMON_CONFIG_DIR, dir.as_os_str()));
        }
        win_spawn::spawn(&bin, &overrides)
    }

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        let mut cmd = build_spawn_command(&bin, paths);
        // SAFETY: `setsid` is async-signal-safe (POSIX.1-2001) and detaches the child session.
        unsafe {
            cmd.pre_exec(|| {
                let _ = libc::setsid();
                Ok(())
            });
        }
        cmd.spawn()
            .map(|_| ())
            .map_err(|e| format!("拉起 daemon 失败 ({}): {e}", bin.display()))
    }
}

fn apply_stream_timeouts(stream: &Stream, recv: Option<Duration>, send: Option<Duration>) {
    let _ = stream.set_recv_timeout(recv);
    let _ = stream.set_send_timeout(send);
}

pub struct DaemonClient {
    stream: Stream,
    next_request_id: u64,
    handshake: Option<HandshakeInfo>,
}

impl DaemonClient {
    fn connect_raw(paths: &DaemonPaths) -> Result<Self, String> {
        let stream = connect_endpoint(&paths.endpoint).map_err(|e| {
            format!(
                "无法连接 vault daemon 端点 {}: {e}",
                paths.endpoint.display()
            )
        })?;
        apply_stream_timeouts(&stream, Some(HANDSHAKE_TIMEOUT), Some(HANDSHAKE_TIMEOUT));
        Ok(Self {
            stream,
            next_request_id: 1,
            handshake: None,
        })
    }

    pub fn connect_existing(paths: &DaemonPaths) -> Result<Self, String> {
        let mut client = Self::connect_raw(paths)?;
        let info = client.handshake(current_exe_build_id())?;
        if info.protocol_version != PROTOCOL_VERSION {
            return Err(format!(
                "daemon 协议版本不兼容: 服务端 v{}，客户端 v{}",
                info.protocol_version, PROTOCOL_VERSION
            ));
        }
        apply_stream_timeouts(
            &client.stream,
            Some(REQUEST_TIMEOUT),
            Some(HANDSHAKE_TIMEOUT),
        );
        client.handshake = Some(info);
        Ok(client)
    }

    pub fn connect_or_spawn() -> Result<Self, String> {
        let paths = default_paths()?;
        Self::connect_or_spawn_with(&paths, None)
    }

    pub fn connect_or_spawn_with(
        paths: &DaemonPaths,
        spawn_bin: Option<&Path>,
    ) -> Result<Self, String> {
        let expected_build_id = resolve_daemon_bin(spawn_bin)
            .ok()
            .map(|bin| exe_build_id_for(&bin));
        let my_build_id = expected_build_id
            .clone()
            .unwrap_or_else(current_exe_build_id);

        let mut last_err = String::new();
        for _attempt in 0..=MAX_SPAWN_RESTARTS {
            match Self::connect_raw(paths) {
                Ok(mut client) => match client.handshake(my_build_id.clone()) {
                    Ok(info) => {
                        let proto_ok = info.protocol_version == PROTOCOL_VERSION;
                        let build_ok = expected_build_id
                            .as_deref()
                            .is_none_or(|exp| info.exe_build_id == exp);
                        if proto_ok && build_ok {
                            apply_stream_timeouts(
                                &client.stream,
                                Some(REQUEST_TIMEOUT),
                                Some(HANDSHAKE_TIMEOUT),
                            );
                            client.handshake = Some(info);
                            return Ok(client);
                        }
                        let _ = client.stop();
                        drop(client);
                        wait_endpoint_closed(&paths.endpoint, Duration::from_secs(1));
                    }
                    Err(e) => {
                        last_err = e;
                        drop(client);
                    }
                },
                Err(e) => {
                    last_err = e;
                }
            }

            if let Err(spawn_err) = spawn_daemon(paths, spawn_bin) {
                last_err = spawn_err;
                break;
            }

            let deadline = Instant::now() + CONNECT_RETRY_BUDGET;
            let mut backoff = Duration::from_millis(30);
            while Instant::now() < deadline {
                thread::sleep(backoff);
                backoff = (backoff * 3 / 2).min(Duration::from_millis(200));
                if let Ok(mut client) = Self::connect_raw(paths) {
                    match client.handshake(my_build_id.clone()) {
                        Ok(info) => {
                            let proto_ok = info.protocol_version == PROTOCOL_VERSION;
                            let build_ok = expected_build_id
                                .as_deref()
                                .is_none_or(|exp| info.exe_build_id == exp);
                            if proto_ok && build_ok {
                                apply_stream_timeouts(
                                    &client.stream,
                                    Some(REQUEST_TIMEOUT),
                                    Some(HANDSHAKE_TIMEOUT),
                                );
                                client.handshake = Some(info);
                                return Ok(client);
                            }
                            let _ = client.stop();
                            drop(client);
                            wait_endpoint_closed(&paths.endpoint, Duration::from_secs(1));
                            break;
                        }
                        Err(e) => {
                            last_err = e;
                        }
                    }
                }
            }
        }

        Err(match crate::i18n::current_locale() {
            crate::i18n::Locale::ZhCn => format!(
                "vault daemon 未就绪（{last_err}）。可检查日志 {} 或尝试运行 `booth vault daemon status`。",
                paths.log_file.display()
            ),
            crate::i18n::Locale::Ja => format!(
                "vault daemon が準備できていません（{last_err}）。ログ {} を確認するか `booth vault daemon status` を実行してください。",
                paths.log_file.display()
            ),
            crate::i18n::Locale::En => format!(
                "Vault daemon is not ready ({last_err}). Check log {} or run `booth vault daemon status`.",
                paths.log_file.display()
            ),
        })
    }

    pub fn handshake_info(&self) -> Option<&HandshakeInfo> {
        self.handshake.as_ref()
    }

    pub fn request(&mut self, op: DaemonOp) -> Result<DaemonData, String> {
        let req_id = self.next_request_id;
        self.next_request_id = self.next_request_id.wrapping_add(1).max(1);
        let req = FrameRequest {
            request_id: req_id,
            op,
        };
        let payload =
            serde_json::to_vec(&req).map_err(|e| format!("序列化 daemon 请求失败: {e}"))?;
        write_frame(&mut self.stream, &payload)
            .map_err(|e| format!("发送 daemon 请求失败: {e}"))?;
        let resp_bytes =
            read_frame(&mut self.stream).map_err(|e| format!("读取 daemon 响应失败: {e}"))?;
        let resp: FrameResponse = serde_json::from_slice(&resp_bytes)
            .map_err(|e| format!("解析 daemon 响应 JSON 失败: {e}"))?;
        if resp.request_id != req_id {
            return Err(format!(
                "daemon 响应 request_id 不匹配: 期望 {req_id}，实际 {}",
                resp.request_id
            ));
        }
        if resp.ok {
            resp.data
                .ok_or_else(|| "daemon 响应缺少 data 字段".to_string())
        } else {
            Err(resp
                .error
                .unwrap_or_else(|| "daemon 返回未知错误".to_string()))
        }
    }

    pub fn handshake(&mut self, exe_build_id: String) -> Result<HandshakeInfo, String> {
        match self.request(DaemonOp::Handshake {
            protocol_version: PROTOCOL_VERSION,
            exe_build_id,
        })? {
            DaemonData::HandshakeAck(info) => Ok(info),
            other => Err(format!("握手响应类型不匹配: {other:?}")),
        }
    }

    pub fn status(&mut self) -> Result<DaemonStatus, String> {
        match self.request(DaemonOp::Status)? {
            DaemonData::Status(s) => Ok(s),
            other => Err(format!("状态响应类型不匹配: {other:?}")),
        }
    }

    pub fn stop(&mut self) -> Result<(), String> {
        match self.request(DaemonOp::Stop)? {
            DaemonData::Ack => Ok(()),
            other => Err(format!("停止响应类型不匹配: {other:?}")),
        }
    }

    pub fn cache_get(
        &mut self,
        scope: Scope,
        url: &str,
        ttl: u64,
    ) -> Result<Option<StoredEntry>, String> {
        if ttl == 0 {
            return Ok(None);
        }
        match self.request(DaemonOp::CacheGet {
            scope_tag: scope_to_tag(scope),
            url: url.to_string(),
            ttl,
        })? {
            DaemonData::CacheEntry(e) => Ok(e.map(StoredEntry::from)),
            other => Err(format!("缓存读取响应类型不匹配: {other:?}")),
        }
    }

    pub fn cache_put(
        &mut self,
        scope: Scope,
        url: &str,
        entry: &StoredEntry,
    ) -> Result<(), String> {
        match self.request(DaemonOp::CachePut {
            scope_tag: scope_to_tag(scope),
            url: url.to_string(),
            entry: StoredEntryDto::from(entry),
        })? {
            DaemonData::Ack => Ok(()),
            other => Err(format!("缓存写入响应类型不匹配: {other:?}")),
        }
    }

    pub fn cache_remove(&mut self, scope: Scope, url: &str) -> Result<(), String> {
        match self.request(DaemonOp::CacheRemove {
            scope_tag: scope_to_tag(scope),
            url: url.to_string(),
        })? {
            DaemonData::Ack => Ok(()),
            other => Err(format!("缓存删除响应类型不匹配: {other:?}")),
        }
    }

    pub fn cache_stats(&mut self) -> Result<(usize, String), String> {
        match self.request(DaemonOp::CacheStats)? {
            DaemonData::CacheStats { count, path } => Ok((count, path)),
            other => Err(format!("缓存统计响应类型不匹配: {other:?}")),
        }
    }

    pub fn cache_clear(&mut self) -> Result<(), String> {
        match self.request(DaemonOp::CacheClear)? {
            DaemonData::Ack => Ok(()),
            other => Err(format!("清空缓存响应类型不匹配: {other:?}")),
        }
    }

    pub fn list_library_cached(
        &mut self,
        root: &Path,
        force: bool,
    ) -> Result<Vec<LibraryItem>, String> {
        match self.request(DaemonOp::ListLibraryCached {
            root: root.display().to_string(),
            force,
        })? {
            DaemonData::LibraryItems(items) => {
                Ok(items.into_iter().map(LibraryItem::from).collect())
            }
            other => Err(format!("库存列表响应类型不匹配: {other:?}")),
        }
    }

    pub fn refresh_library_cache(&mut self, root: &Path) -> Result<(), String> {
        match self.request(DaemonOp::RefreshLibraryCache {
            root: root.display().to_string(),
        })? {
            DaemonData::Ack => Ok(()),
            other => Err(format!("刷新库存缓存响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_list_items(
        &mut self,
        root: &Path,
        query: Option<&str>,
        sort: SortOrder,
    ) -> Result<(Vec<EffectiveItem>, bool), String> {
        match self.request(DaemonOp::VaultListItems {
            root: root.display().to_string(),
            query: query.map(str::to_string),
            sort,
        })? {
            DaemonData::VaultItems {
                items,
                fallback_from_index,
            } => Ok((items, fallback_from_index)),
            other => Err(format!("vault 列表响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_get_item(
        &mut self,
        root: &Path,
        item_id: &str,
    ) -> Result<Option<EffectiveItem>, String> {
        match self.request(DaemonOp::VaultGetItem {
            root: root.display().to_string(),
            item_id: item_id.to_string(),
        })? {
            DaemonData::VaultItem(item) => Ok(item.map(|b| *b)),
            other => Err(format!("vault 详情响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_resolve_item_path(
        &mut self,
        root: &Path,
        item_id: &str,
    ) -> Result<Option<PathBuf>, String> {
        match self.request(DaemonOp::VaultResolveItemPath {
            root: root.display().to_string(),
            item_id: item_id.to_string(),
        })? {
            DaemonData::ItemPath(p) => Ok(p.map(PathBuf::from)),
            other => Err(format!("vault 路径解析响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_suggest_completions(
        &mut self,
        root: &Path,
        input: &str,
        cursor: usize,
        limit: usize,
    ) -> Result<Vec<CompletionItem>, String> {
        match self.request(DaemonOp::VaultSuggestCompletions {
            root: root.display().to_string(),
            input: input.to_string(),
            cursor,
            limit,
        })? {
            DaemonData::Completions(list) => Ok(list),
            other => Err(format!("补全响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_migrate_batch(
        &mut self,
        root: &Path,
        max_items: usize,
        force_rescan: bool,
    ) -> Result<MigrationBatchReport, String> {
        match self.request(DaemonOp::VaultMigrateBatch {
            root: root.display().to_string(),
            max_items,
            force_rescan,
        })? {
            DaemonData::Migration(report) => Ok(report),
            other => Err(format!("迁移响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_set_overrides(
        &mut self,
        root: &Path,
        item_id: &str,
        overrides: UserOverrides,
    ) -> Result<(), String> {
        match self.request(DaemonOp::VaultSetOverrides {
            root: root.display().to_string(),
            item_id: item_id.to_string(),
            overrides,
        })? {
            DaemonData::Ack => Ok(()),
            other => Err(format!("写入覆写响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_list_lists(&mut self) -> Result<Vec<VaultList>, String> {
        match self.request(DaemonOp::VaultListLists)? {
            DaemonData::Lists(lists) => Ok(lists),
            other => Err(format!("合集列表响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_upsert_list(&mut self, list: VaultList) -> Result<(), String> {
        match self.request(DaemonOp::VaultUpsertList { list })? {
            DaemonData::Ack => Ok(()),
            other => Err(format!("更新合集响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_delete_list(&mut self, list_id: &str) -> Result<(), String> {
        match self.request(DaemonOp::VaultDeleteList {
            list_id: list_id.to_string(),
        })? {
            DaemonData::Ack => Ok(()),
            other => Err(format!("删除合集响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_update_version_status(
        &mut self,
        root: &Path,
        updates: Vec<VersionStatusUpdate>,
    ) -> Result<(), String> {
        match self.request(DaemonOp::VaultUpdateVersionStatus {
            root: root.display().to_string(),
            updates,
        })? {
            DaemonData::Ack => Ok(()),
            other => Err(format!("更新版本状态响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_start_enrich(
        &mut self,
        root: &Path,
        item_ids: Option<Vec<String>>,
        rate_limit_secs: f64,
    ) -> Result<String, String> {
        match self.request(DaemonOp::VaultStartEnrich {
            root: root.display().to_string(),
            item_ids,
            rate_limit_secs,
        })? {
            DaemonData::JobStarted { job_id } => Ok(job_id),
            other => Err(format!("启动补齐任务响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_job_status(&mut self, job_id: &str) -> Result<Option<DaemonJobInfo>, String> {
        match self.request(DaemonOp::VaultJobStatus {
            job_id: job_id.to_string(),
        })? {
            DaemonData::JobStatus(info) => Ok(info),
            other => Err(format!("查询任务状态响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_cancel_job(&mut self, job_id: &str) -> Result<(), String> {
        match self.request(DaemonOp::VaultCancelJob {
            job_id: job_id.to_string(),
        })? {
            DaemonData::Ack => Ok(()),
            other => Err(format!("取消任务响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_stats(&mut self) -> Result<VaultStats, String> {
        match self.request(DaemonOp::VaultStats)? {
            DaemonData::VaultStats(stats) => Ok(stats),
            other => Err(format!("vault 统计响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_check(&mut self) -> Result<(bool, String), String> {
        match self.request(DaemonOp::VaultCheck)? {
            DaemonData::VaultCheck { ok, detail } => Ok((ok, detail)),
            other => Err(format!("vault 完整性响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_compact(&mut self) -> Result<bool, String> {
        match self.request(DaemonOp::VaultCompact)? {
            DaemonData::VaultCompact { compacted } => Ok(compacted),
            other => Err(format!("vault 压缩响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_export(&mut self) -> Result<serde_json::Value, String> {
        match self.request(DaemonOp::VaultExport)? {
            DaemonData::VaultExport(val) => Ok(val),
            other => Err(format!("vault 导出响应类型不匹配: {other:?}")),
        }
    }

    pub fn vault_import_backup(
        &mut self,
        data: serde_json::Value,
    ) -> Result<(usize, usize), String> {
        match self.request(DaemonOp::VaultImportBackup { data })? {
            DaemonData::VaultImport { overrides, lists } => Ok((overrides, lists)),
            other => Err(format!("vault 导入响应类型不匹配: {other:?}")),
        }
    }
}

fn wait_endpoint_closed(endpoint: &Path, budget: Duration) {
    let deadline = Instant::now() + budget;
    while Instant::now() < deadline {
        if connect_endpoint(endpoint).is_err() {
            return;
        }
        thread::sleep(Duration::from_millis(40));
    }
}

fn shared_cache_client_cell() -> &'static Mutex<Option<(PathBuf, DaemonClient)>> {
    static CELL: OnceLock<Mutex<Option<(PathBuf, DaemonClient)>>> = OnceLock::new();
    CELL.get_or_init(|| Mutex::new(None))
}

fn with_shared_cache_client<T>(
    mut f: impl FnMut(&mut DaemonClient) -> Result<T, String>,
) -> Option<T> {
    let paths = default_paths().ok()?;
    let mut guard = shared_cache_client_cell().lock().ok()?;
    for attempt in 0..2 {
        let endpoint_matches = guard.as_ref().is_some_and(|(ep, _)| ep == &paths.endpoint);
        if !endpoint_matches {
            *guard = None;
        }
        if guard.is_none() {
            let client = DaemonClient::connect_or_spawn_with(&paths, None).ok()?;
            *guard = Some((paths.endpoint.clone(), client));
        }
        if let Some((_, client)) = guard.as_mut() {
            match f(client) {
                Ok(val) => return Some(val),
                Err(_) => {
                    *guard = None;
                    if attempt == 1 {
                        return None;
                    }
                }
            }
        }
    }
    None
}

/// 经 daemon 查询 HTTP 缓存。`ttl == 0`（`--no-cache`）直接返回 `None` 且不连 daemon。
pub fn try_cached_get(scope: Scope, url: &str, ttl: u64) -> Option<StoredEntry> {
    if ttl == 0 {
        return None;
    }
    with_shared_cache_client(|client| client.cache_get(scope, url, ttl)).flatten()
}

/// 经 daemon 写入 HTTP 缓存；daemon 不可达时静默退化为无缓存。
pub fn try_cached_put(scope: Scope, url: &str, entry: &StoredEntry) {
    let _ = with_shared_cache_client(|client| client.cache_put(scope, url, entry));
}

/// 经 daemon 删除单条 HTTP 缓存；daemon 不可达时静默忽略。
pub fn try_cached_remove(scope: Scope, url: &str) {
    let _ = with_shared_cache_client(|client| client.cache_remove(scope, url));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::ListKind;

    fn tmp_dir(tag: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("bvt_d_{tag}_{}_{n}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn isolated_paths(base: &Path, tag: &str) -> DaemonPaths {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        #[cfg(windows)]
        let endpoint = PathBuf::from(format!(
            r"\\.\pipe\booth-vault-toolhub-test-{tag}-{}-{nanos}",
            std::process::id()
        ));
        #[cfg(not(windows))]
        let endpoint = {
            let _ = (tag, nanos);
            base.join("d.sock")
        };

        DaemonPaths {
            endpoint,
            vault_db: base.join("vault.redb"),
            http_cache_db: base.join("http-cache.redb"),
            library_index: base.join("library-index.json"),
            log_file: base.join("daemon.log"),
        }
    }

    #[test]
    fn frame_roundtrip_and_rejections() {
        let mut buf = Vec::new();
        let payload = br#"{"request_id":1,"op":"status"}"#;
        write_frame(&mut buf, payload).unwrap();
        let mut cursor = io::Cursor::new(buf);
        let decoded = read_frame(&mut cursor).unwrap();
        assert_eq!(decoded, payload);

        let mut zero_cursor = io::Cursor::new(0u32.to_le_bytes().to_vec());
        let err = read_frame(&mut zero_cursor).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);

        let oversized_len = (MAX_FRAME_BYTES as u32 + 1).to_le_bytes().to_vec();
        let mut big_cursor = io::Cursor::new(oversized_len);
        let err = read_frame(&mut big_cursor).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);

        let too_big = vec![0u8; MAX_FRAME_BYTES + 1];
        let mut sink = Vec::new();
        let err = write_frame(&mut sink, &too_big).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
    }

    #[test]
    fn scope_tag_roundtrip_has_no_plaintext() {
        assert_eq!(scope_to_tag(Scope::Anonymous), "anon");
        assert_eq!(tag_to_scope("anon"), Scope::Anonymous);
        assert_eq!(tag_to_scope("auth:invalid"), Scope::Anonymous);

        let scope = scope_of(Some("_plaza_session_nktz7u=TOP_SECRET_COOKIE_VALUE"));
        let tag = scope_to_tag(scope);
        assert!(tag.starts_with("auth:"));
        assert!(!tag.contains("TOP_SECRET_COOKIE_VALUE"));
        assert!(!tag.contains("_plaza_session"));
        assert_eq!(tag_to_scope(&tag), scope);
    }

    #[test]
    fn stored_entry_dto_base64_roundtrip() {
        let raw_bytes: Vec<u8> = (0u8..=255).collect();
        let dto = StoredEntryDto {
            status: 200,
            final_url: "https://booth.pm/ja/items/1234567.json".to_string(),
            body: raw_bytes.clone(),
            diag_headers: "cf-ray: test\n".to_string(),
        };
        let json = serde_json::to_string(&dto).unwrap();
        let back: StoredEntryDto = serde_json::from_str(&json).unwrap();
        assert_eq!(back, dto);
        assert_eq!(back.body, raw_bytes);
    }

    #[test]
    fn resolve_safe_item_path_rejects_traversal() {
        let root = Path::new("mock_root");
        assert_eq!(
            resolve_safe_item_path(root, "3D衣装/1234567_Dress").unwrap(),
            root.join("3D衣装").join("1234567_Dress")
        );
        assert!(resolve_safe_item_path(root, "../escape").is_err());
        assert!(resolve_safe_item_path(root, "a/../../b").is_err());
        assert!(resolve_safe_item_path(root, "a/\0bad").is_err());
        assert!(resolve_safe_item_path(root, "C:evil").is_err());
        assert!(resolve_safe_item_path(root, "").is_err());
    }

    #[test]
    fn in_process_daemon_client_roundtrip() {
        let base = tmp_dir("roundtrip");
        let paths = isolated_paths(&base, "rt");
        let lib_root = base.join("library");
        let item_dir = lib_root.join("3D衣装").join("1234567_TestDress");
        std::fs::create_dir_all(&item_dir).unwrap();
        std::fs::write(
            item_dir.join("booth.txt"),
            "测试连衣裙\nID: 1234567\n店铺: 测试工坊\nhttps://booth.pm/ja/items/1234567\n\n<p>轻盈材质</p>\n",
        )
        .unwrap();
        std::fs::write(item_dir.join("dress_v1.0.zip"), b"zipdata").unwrap();

        let server_paths = paths.clone();
        let server_handle = thread::spawn(move || run_daemon(server_paths));

        let deadline = Instant::now() + Duration::from_secs(4);
        let mut client = loop {
            match DaemonClient::connect_existing(&paths) {
                Ok(c) => break c,
                Err(e) if Instant::now() < deadline => {
                    let _ = e;
                    thread::sleep(Duration::from_millis(25));
                }
                Err(e) => panic!("连接测试 daemon 失败: {e}"),
            }
        };

        let hs = client.handshake_info().unwrap();
        assert_eq!(hs.protocol_version, PROTOCOL_VERSION);
        assert!(hs.vault_ready);
        assert!(hs.cache_ready);

        // 第二个并发 daemon 抢不到端点必须零副作用退出。
        assert!(run_daemon(paths.clone()).is_ok());

        let st = client.status().unwrap();
        assert!(st.vault_ready);
        assert!(st.cache_ready);
        assert_eq!(st.write_queue_cap, WRITE_QUEUE_CAP);

        let scope = scope_of(Some("_plaza_session_nktz7u=TEST_TOKEN"));
        let url = "https://booth.pm/ja/items/1234567.json";
        let entry = StoredEntry {
            status: 200,
            final_url: url.to_string(),
            body: br#"{"id":1234567,"name":"Test"}"#.to_vec(),
            diag_headers: String::new(),
        };
        assert_eq!(client.cache_get(scope, url, TTL_ITEM).unwrap(), None);
        client.cache_put(scope, url, &entry).unwrap();
        assert_eq!(
            client.cache_get(scope, url, TTL_ITEM).unwrap(),
            Some(entry.clone())
        );
        assert_eq!(client.cache_get(scope, url, 0).unwrap(), None);
        assert_eq!(client.cache_stats().unwrap().0, 1);
        client.cache_remove(scope, url).unwrap();
        assert_eq!(client.cache_get(scope, url, TTL_ITEM).unwrap(), None);
        client.cache_put(scope, url, &entry).unwrap();
        client.cache_clear().unwrap();
        assert_eq!(client.cache_stats().unwrap().0, 0);

        let lib_items = client.list_library_cached(&lib_root, false).unwrap();
        assert_eq!(lib_items.len(), 1);
        assert_eq!(lib_items[0].id, "1234567");
        client.refresh_library_cache(&lib_root).unwrap();

        let mig = client.vault_migrate_batch(&lib_root, 50, false).unwrap();
        assert_eq!(mig.scanned_total, 1);
        assert_eq!(mig.migrated, 1);
        assert_eq!(mig.remaining, 0);

        let (all_items, fallback) = client
            .vault_list_items(&lib_root, None, SortOrder::AddedDesc)
            .unwrap();
        assert!(!fallback);
        assert_eq!(all_items.len(), 1);
        assert_eq!(all_items[0].meta.title, "测试连衣裙");

        let (matched, _) = client
            .vault_list_items(&lib_root, Some("shop:测试工坊"), SortOrder::NameAsc)
            .unwrap();
        assert_eq!(matched.len(), 1);

        assert!(
            client
                .vault_list_items(&lib_root, Some("(unclosed"), SortOrder::NameAsc)
                .is_err()
        );

        let one = client
            .vault_get_item(&lib_root, "1234567")
            .unwrap()
            .unwrap();
        assert_eq!(one.meta.shop_name, "测试工坊");
        let resolved = client
            .vault_resolve_item_path(&lib_root, "1234567")
            .unwrap()
            .unwrap();
        assert_eq!(resolved, item_dir);

        let comps = client
            .vault_suggest_completions(&lib_root, "shop:", 5, 10)
            .unwrap();
        assert!(comps.iter().any(|c| c.value == "测试工坊"));

        client
            .vault_set_overrides(
                &lib_root,
                "1234567",
                UserOverrides {
                    added_tags: vec!["精选".to_string()],
                    ..Default::default()
                },
            )
            .unwrap();
        let (tagged, _) = client
            .vault_list_items(&lib_root, Some("tag:精选"), SortOrder::IdAsc)
            .unwrap();
        assert_eq!(tagged.len(), 1);

        client
            .vault_update_version_status(
                &lib_root,
                vec![VersionStatusUpdate {
                    item_id: "1234567".to_string(),
                    remote_version: Some("Ver_2.0".to_string()),
                    missing_free_count: 1,
                    checked_at: 12345,
                }],
            )
            .unwrap();
        let updated = client
            .vault_get_item(&lib_root, "1234567")
            .unwrap()
            .unwrap();
        assert!(updated.is_outdated());

        let list = VaultList {
            id: "fav".to_string(),
            name: "常用服装".to_string(),
            description: None,
            kind: ListKind::Manual {
                item_ids: vec!["1234567".to_string()],
            },
            created_at: 100,
            updated_at: 100,
        };
        client.vault_upsert_list(list.clone()).unwrap();
        assert_eq!(client.vault_list_lists().unwrap(), vec![list]);

        let vstats = client.vault_stats().unwrap();
        assert_eq!(vstats.item_count, 1);
        assert_eq!(vstats.override_count, 1);
        assert_eq!(vstats.list_count, 1);
        let (ok, _) = client.vault_check().unwrap();
        assert!(ok);
        let _ = client.vault_compact().unwrap();
        let backup = client.vault_export().unwrap();
        client.vault_delete_list("fav").unwrap();
        assert!(client.vault_list_lists().unwrap().is_empty());
        let (ov_n, list_n) = client.vault_import_backup(backup).unwrap();
        assert_eq!(ov_n, 1);
        assert_eq!(list_n, 1);
        assert_eq!(client.vault_list_lists().unwrap().len(), 1);

        client.stop().unwrap();
        drop(client);
        server_handle.join().unwrap().unwrap();

        let _ = std::fs::remove_dir_all(&base);
    }
}
