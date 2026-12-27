//! 应用配置：配置文件加载 + 代理三态裁决。
//!
//! 代理优先级（AGENTS.md 网络规则，禁止硬编码个人地址）：
//!   配置文件 `proxy`（用户目录 > 应用目录）> 环境变量 `HTTPS_PROXY` > 系统默认。
//!
//! 配置文件为 TOML，两处支持：
//!
//!   - 用户目录：`{dirs::config_dir()}/booth-vault-toolhub/config.toml`
//!   - 应用目录：`{current_exe 同目录或 CWD}/config.toml`
//!
//! 两处同时存在时用户目录优先；字段级合并。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// 应用级配置（TOML）。CLI / MCP / GUI 共用这一份。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct AppConfig {
    /// 显式代理地址；空则走环境变量/系统默认。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy: Option<String>,
    /// 是否启用代理。`Some(false)` 强制直连（忽略 HTTPS_PROXY / 系统代理）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy_enabled: Option<bool>,
    /// BOOTH 下载根目录（路径参数化，禁止硬编码）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_root: Option<String>,
    /// 网络限速区间（秒），0.5~0.8 为官方基线，三端统一不得绕过。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate_limit_secs: Option<f64>,
    /// BOOTH 登录 Cookie（仅用户目录；CLI `--cookie` / MCP 参数优先）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cookie: Option<String>,
    /// 下载失败时保留 `.part` 供取证。缺省关闭：清理并上报。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keep_failed_downloads: Option<bool>,
    /// description 加权：说明文中每个命中词的加分（缺省 / 0 = 不参与评分）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub desc_word_bonus: Option<i32>,
    /// description 加权：最多计多少个命中词（防长说明文堆词刷分）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub desc_max_words: Option<usize>,
    /// 是否显式允许接管官方 `booth-library-manager://` 协议（ADR-0001 SI-1，缺省关闭）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_official_protocol_takeover: Option<bool>,
}

/// GUI 设置页载荷（camelCase，与 Tauri invoke 对齐）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuiSettings {
    pub booth_root: String,
    #[serde(default)]
    pub default_booth_root: String,
    pub proxy: bool,
    pub proxy_url: String,
    pub cookie: String,
    pub keep_failed_downloads: bool,
    pub desc_word_bonus: i32,
    pub desc_max_words: usize,
}

/// 缺省归档目录名（便携版落在 exe 同目录，安装版落在文档或主目录）。
pub const DEFAULT_VAULT_DIR_NAME: &str = "BOOTH Vault";
/// 便携版标记文件名（exe 旁存在即视为便携模式）。
pub const PORTABLE_MARKER: &str = "portable.txt";

/// 归档根目录解析来源（供只读命令区分「缺省目录尚未创建」与「显式路径不存在」）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RootSource {
    Arg,
    Config,
    Default,
}

/// 解析后的归档根目录及其来源。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedRoot {
    pub path: PathBuf,
    pub source: RootSource,
}

/// 判断给定可执行文件目录是否处于便携模式。
pub fn is_portable_exe_dir(exe_dir: &Path) -> bool {
    exe_dir.join(PORTABLE_MARKER).is_file()
}

/// 根据可执行目录 / 文档目录 / 主目录推导缺省归档根目录（纯函数，便于单测）。
pub fn default_download_root_for(
    exe_dir: Option<&Path>,
    doc_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(dir) = exe_dir.filter(|d| is_portable_exe_dir(d)) {
        return Some(dir.join(DEFAULT_VAULT_DIR_NAME));
    }
    doc_dir
        .or(home_dir)
        .map(|dir| dir.join(DEFAULT_VAULT_DIR_NAME))
}

/// 计算当前运行环境的缺省归档根目录。
pub fn default_download_root() -> Option<PathBuf> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let doc_dir = dirs::document_dir();
    let home_dir = dirs::home_dir();
    default_download_root_for(exe_dir.as_deref(), doc_dir.as_deref(), home_dir.as_deref())
}

/// 三级解析归档根目录：显式参数 > 配置 `download_root` > 缺省目录。
pub fn resolve_download_root(config: &AppConfig, arg: Option<&Path>) -> Option<ResolvedRoot> {
    if let Some(p) = arg.filter(|p| !p.to_string_lossy().trim().is_empty()) {
        return Some(ResolvedRoot {
            path: p.to_path_buf(),
            source: RootSource::Arg,
        });
    }
    if let Some(p) = config
        .download_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(ResolvedRoot {
            path: PathBuf::from(p),
            source: RootSource::Config,
        });
    }
    default_download_root().map(|path| ResolvedRoot {
        path,
        source: RootSource::Default,
    })
}

/// 字符串参数版三级解析（空/全空白视为未传，回退到配置或缺省目录）。
pub fn resolve_download_root_str(config: &AppConfig, arg: Option<&str>) -> Option<ResolvedRoot> {
    let trimmed = arg.map(str::trim).filter(|s| !s.is_empty()).map(Path::new);
    resolve_download_root(config, trimmed)
}

/// 用户目录配置文件名。
const CONFIG_FILENAME: &str = "config.toml";
/// 应用目录配置文件名。
const LOCAL_CONFIG_FILENAME: &str = "config.toml";

/// 是否强制直连（设置页关掉代理）。
pub fn proxy_disabled(config: &AppConfig) -> bool {
    config.proxy_enabled == Some(false)
}

/// 解析代理三态：配置文件 > 环境变量 `HTTPS_PROXY`（无缺省回退）> None。
/// `proxy_enabled = false` 时返回 None（调用方应 `no_proxy()`）。
pub fn resolve_proxy(config: &AppConfig) -> Option<String> {
    if proxy_disabled(config) {
        return None;
    }
    if let Some(p) = config.proxy.as_ref() {
        let p = p.trim();
        if !p.is_empty() {
            return Some(p.to_string());
        }
    }
    let env = std::env::var("HTTPS_PROXY")
        .or_else(|_| std::env::var("https_proxy"))
        .unwrap_or_default();
    let env = env.trim();
    if !env.is_empty() {
        Some(env.to_string())
    } else {
        None
    }
}

/// Cookie：命令行 / MCP / GUI 传参优先，否则读配置。
pub fn resolve_cookie(arg: Option<&str>, config: &AppConfig) -> Option<String> {
    if let Some(c) = arg.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(c.to_string());
    }
    config
        .cookie
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

/// 下载失败是否保留临时文件。缺省关闭：失败即清理并上报。
pub fn keep_failed_downloads(config: &AppConfig) -> bool {
    config.keep_failed_downloads.unwrap_or(false)
}

/// 是否显式开启官方 `booth-library-manager://` 协议接管（ADR-0001 SI-1，缺省关闭）。
pub fn allow_official_protocol_takeover(config: &AppConfig) -> bool {
    config.allow_official_protocol_takeover.unwrap_or(false)
}

/// description 加权三态：显式参数 > 配置文件 > 关闭。
///
/// 校验集中在 `DescWeight::new`，因此非法组合（负数、超上限）在这里就报错，
/// 而不是静默降级成「看起来开了其实没开」。
pub fn desc_weight(
    arg_bonus: Option<i32>,
    arg_max_words: Option<usize>,
    config: &AppConfig,
) -> Result<crate::score::DescWeight, String> {
    let bonus = arg_bonus.or(config.desc_word_bonus).unwrap_or(0);
    let max_words = arg_max_words.or(config.desc_max_words).unwrap_or(0);
    if bonus == 0 && max_words == 0 {
        return Ok(crate::score::DescWeight::OFF);
    }
    // 只给了加分未给上限时用 3：上限是防「长说明文堆词刷分」的护栏，缺了它就等于
    // 让说明文按长度累积影响力，且会让搜索因一个未填字段整体报错。
    let max_words = if max_words == 0 { 3 } else { max_words };
    crate::score::DescWeight::new(bonus, max_words)
        .map_err(|e| format!("description 加权参数非法：{e}"))
}

/// 把已加载的配置投影成 GUI 设置页状态。
pub fn gui_settings_from_config(cfg: &AppConfig) -> GuiSettings {
    GuiSettings {
        booth_root: cfg.download_root.clone().unwrap_or_default(),
        default_booth_root: default_download_root()
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        proxy: cfg.proxy_enabled.unwrap_or(true),
        proxy_url: cfg.proxy.clone().unwrap_or_default(),
        cookie: cfg.cookie.clone().unwrap_or_default(),
        keep_failed_downloads: keep_failed_downloads(cfg),
        desc_word_bonus: cfg.desc_word_bonus.unwrap_or(0),
        desc_max_words: cfg.desc_max_words.unwrap_or(0),
    }
}

/// 用 GUI 设置覆盖配置中的对应字段（保留 rate_limit_secs 等未暴露项）。
pub fn apply_gui_settings(cfg: &mut AppConfig, g: &GuiSettings) {
    cfg.download_root = nonempty_opt(&g.booth_root);
    cfg.proxy_enabled = Some(g.proxy);
    cfg.proxy = nonempty_opt(&g.proxy_url);
    cfg.cookie = nonempty_opt(&g.cookie);
    cfg.keep_failed_downloads = Some(g.keep_failed_downloads);
    cfg.desc_word_bonus = (g.desc_word_bonus != 0).then_some(g.desc_word_bonus);
    cfg.desc_max_words = (g.desc_max_words != 0).then_some(g.desc_max_words);
}

fn nonempty_opt(s: &str) -> Option<String> {
    let t = s.trim();
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

/// 加载配置：用户目录优先，应用目录兜底，字段级合并。
pub fn load_config() -> AppConfig {
    let mut cfg = AppConfig::default();
    if let Some(dir) = local_config_dir() {
        let path = dir.join(LOCAL_CONFIG_FILENAME);
        merge_from_file(&mut cfg, &path);
    }
    if let Some(dir) = user_config_dir() {
        let path = dir.join(CONFIG_FILENAME);
        merge_from_file(&mut cfg, &path);
    }
    cfg
}

/// 库存索引缓存路径。
///
/// 落在用户配置目录而非 BOOTH 库内——库是主上的真实资产，只读（AGENTS 红线）。
pub fn library_cache_path() -> Option<PathBuf> {
    user_config_dir().map(|d| d.join("library-index.json"))
}

/// HTTP 内容缓存路径（redb 单文件）。
///
/// 同样落在用户配置目录：库是只读资产，任何派生数据都不得写进去。
pub fn http_cache_path() -> Option<PathBuf> {
    user_config_dir().map(|d| d.join("http-cache.redb"))
}

/// 关注/已购清单路径。
///
/// 与库存索引同一处置放：**个人数据与派生数据都不许写进 BOOTH 库**（库是只读资产）。
pub fn collections_path() -> Option<PathBuf> {
    user_config_dir().map(|d| d.join("collections.json"))
}

/// Windows 协议注册表接管前的原值备份路径（仅写用户配置目录，绝不写入 BOOTH 库）。
pub fn protocol_backup_path() -> Option<PathBuf> {
    user_config_dir().map(|d| d.join("protocol-registry-backup.json"))
}

/// 侧车元数据主库路径（vault.redb，daemon 独占，绝不写入 BOOTH 库）。
pub fn vault_db_path() -> Option<PathBuf> {
    user_config_dir().map(|d| d.join("vault.redb"))
}

/// daemon 日志路径（不写继承 stdio，避免污染 MCP JSON-RPC 通道）。
pub fn daemon_log_path() -> Option<PathBuf> {
    user_config_dir().map(|d| d.join("daemon.log"))
}

/// daemon 本地 IPC 端点目录（Unix 侧需收紧为 0700）。
pub fn daemon_runtime_dir() -> Option<PathBuf> {
    user_config_dir()
}

/// 包内预览缩略图缓存目录（位于用户配置目录，不写 %TEMP% 也不进 BOOTH 库）。
pub fn preview_cache_dir() -> Option<PathBuf> {
    user_config_dir().map(|d| d.join("preview-cache"))
}

/// 店铺头像小图缓存目录。
pub fn shop_avatar_cache_dir() -> Option<PathBuf> {
    user_config_dir().map(|d| d.join("shop-avatars"))
}

/// 用户级配置目录（`dirs::config_dir()/booth-vault-toolhub`）。
pub fn user_config_dir() -> Option<PathBuf> {
    dirs::config_dir().map(|d| d.join("booth-vault-toolhub"))
}

/// 应用级配置目录：优先当前可执行文件所在目录，回退工作目录。
fn local_config_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .or_else(|| std::env::current_dir().ok())
}

/// 若文件存在则解析 TOML 并字段级合并（覆盖已设置的字段）。
fn merge_from_file(cfg: &mut AppConfig, path: &Path) {
    if !path.is_file() {
        return;
    }
    let Ok(text) = std::fs::read_to_string(path) else {
        return;
    };
    let Ok(file_cfg) = toml::from_str::<AppConfig>(&text) else {
        return;
    };
    if file_cfg.proxy.is_some() {
        cfg.proxy = file_cfg.proxy;
    }
    if file_cfg.proxy_enabled.is_some() {
        cfg.proxy_enabled = file_cfg.proxy_enabled;
    }
    if file_cfg.download_root.is_some() {
        cfg.download_root = file_cfg.download_root;
    }
    if file_cfg.rate_limit_secs.is_some() {
        cfg.rate_limit_secs = file_cfg.rate_limit_secs;
    }
    if file_cfg.cookie.is_some() {
        cfg.cookie = file_cfg.cookie;
    }
    if file_cfg.allow_official_protocol_takeover.is_some() {
        cfg.allow_official_protocol_takeover = file_cfg.allow_official_protocol_takeover;
    }
}

/// 写入指定路径（测试 / 用户目录共用）。
pub fn save_config_to(cfg: &AppConfig, path: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let text = toml::to_string_pretty(cfg).map_err(|e| format!("序列化配置失败: {e}"))?;
    std::fs::write(path, text).map_err(|e| format!("写入配置失败: {e}"))
}

/// 写入用户目录 `config.toml`（GUI 保存设置走这里，CLI/MCP 下次启动能读到）。
pub fn save_user_config(cfg: &AppConfig) -> Result<(), String> {
    let dir = user_config_dir().ok_or_else(|| "无法解析用户配置目录".to_string())?;
    save_config_to(cfg, &dir.join(CONFIG_FILENAME))
}

/// 默认限速间隔（0.5~0.8s，三端统一，防触发风控）。
pub fn default_rate_limit_secs() -> f64 {
    0.8
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 隔离环境变量：测完必须还原，不得把调用者的代理清掉。
    fn with_env_vars(pairs: &[(&str, Option<&str>)], f: impl FnOnce()) {
        use std::sync::{Mutex, OnceLock};
        static ENV_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        let _guard = ENV_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let prev: Vec<(&str, Option<String>)> = pairs
            .iter()
            .map(|(k, _)| (*k, std::env::var(k).ok()))
            .collect();
        // SAFETY: 持锁串行执行，无并发竞争。
        unsafe {
            for (k, v) in pairs {
                match v {
                    Some(val) => std::env::set_var(k, val),
                    None => std::env::remove_var(k),
                }
            }
        }
        f();
        // SAFETY: 还原测试前的值（有则写回，无则删除）。
        unsafe {
            for (k, v) in prev {
                match v {
                    Some(val) => std::env::set_var(k, val),
                    None => std::env::remove_var(k),
                }
            }
        }
    }

    fn with_env_var(key: &str, value: Option<&str>, f: impl FnOnce()) {
        with_env_vars(&[(key, value)], f);
    }

    #[test]
    fn proxy_from_config_wins() {
        let cfg = AppConfig {
            proxy: Some("http://cfg.example:8080".to_string()),
            ..AppConfig::default()
        };
        assert_eq!(
            resolve_proxy(&cfg),
            Some("http://cfg.example:8080".to_string())
        );
    }

    #[test]
    fn proxy_empty_config_falls_to_env() {
        with_env_var("HTTPS_PROXY", Some("http://env.example:3128"), || {
            let cfg = AppConfig::default();
            assert_eq!(
                resolve_proxy(&cfg),
                Some("http://env.example:3128".to_string())
            );
        });
    }

    #[test]
    fn proxy_none_when_no_source() {
        with_env_vars(&[("HTTPS_PROXY", None), ("https_proxy", None)], || {
            let cfg = AppConfig::default();
            assert_eq!(resolve_proxy(&cfg), None);
        });
    }

    #[test]
    fn config_file_merge() {
        let mut cfg = AppConfig::default();
        let dir = std::env::temp_dir().join(format!("bvt_test_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.toml");
        std::fs::write(&path, "proxy = \"http://file.example:9090\"\n").unwrap();
        merge_from_file(&mut cfg, &path);
        assert_eq!(cfg.proxy.as_deref(), Some("http://file.example:9090"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn user_config_overrides_local_config() {
        let dir = std::env::temp_dir().join(format!("bvt_config_order_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let local = dir.join("local.toml");
        let user = dir.join("user.toml");
        std::fs::write(&local, "proxy = \"http://local.example:8080\"\n").unwrap();
        std::fs::write(&user, "proxy = \"http://user.example:8080\"\n").unwrap();

        let mut cfg = AppConfig::default();
        merge_from_file(&mut cfg, &local);
        merge_from_file(&mut cfg, &user);

        assert_eq!(cfg.proxy.as_deref(), Some("http://user.example:8080"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_config_is_noop() {
        let mut cfg = AppConfig::default();
        merge_from_file(&mut cfg, Path::new("nonexistent_config.toml"));
        assert!(cfg.proxy.is_none());
        assert!(cfg.download_root.is_none());
    }

    #[test]
    fn proxy_disabled_wins_over_url_and_env() {
        with_env_var("HTTPS_PROXY", Some("http://env.example:3128"), || {
            let cfg = AppConfig {
                proxy: Some("http://cfg.example:8080".to_string()),
                proxy_enabled: Some(false),
                ..AppConfig::default()
            };
            assert!(proxy_disabled(&cfg));
            assert_eq!(resolve_proxy(&cfg), None);
        });
    }

    #[test]
    fn resolve_cookie_arg_beats_config() {
        let cfg = AppConfig {
            cookie: Some("from_file=1".to_string()),
            ..AppConfig::default()
        };
        assert_eq!(
            resolve_cookie(Some("from_arg=2"), &cfg).as_deref(),
            Some("from_arg=2")
        );
        assert_eq!(
            resolve_cookie(Some("  "), &cfg).as_deref(),
            Some("from_file=1")
        );
        assert_eq!(resolve_cookie(None, &cfg).as_deref(), Some("from_file=1"));
    }

    #[test]
    fn gui_settings_roundtrip() {
        let mut cfg = AppConfig {
            rate_limit_secs: Some(0.8),
            ..AppConfig::default()
        };
        let g = GuiSettings {
            booth_root: "D:/BOOTH".to_string(),
            proxy: true,
            proxy_url: "http://127.0.0.1:7890".to_string(),
            cookie: "sid=abc".to_string(),
            keep_failed_downloads: true,
            ..GuiSettings::default()
        };
        apply_gui_settings(&mut cfg, &g);
        assert_eq!(cfg.download_root.as_deref(), Some("D:/BOOTH"));
        assert_eq!(cfg.proxy.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(cfg.cookie.as_deref(), Some("sid=abc"));
        assert_eq!(cfg.proxy_enabled, Some(true));
        assert_eq!(cfg.rate_limit_secs, Some(0.8));
        let back = gui_settings_from_config(&cfg);
        assert_eq!(back.booth_root, "D:/BOOTH");
        assert!(back.proxy);
        assert_eq!(back.cookie, "sid=abc");
    }

    #[test]
    fn save_and_reload_preserves_cookie_and_root() {
        let dir = std::env::temp_dir().join(format!("bvt_save_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.toml");
        let cfg = AppConfig {
            download_root: Some("/tmp/booth".to_string()),
            cookie: Some("k=v".to_string()),
            proxy_enabled: Some(false),
            ..AppConfig::default()
        };
        save_config_to(&cfg, &path).unwrap();
        let mut loaded = AppConfig::default();
        merge_from_file(&mut loaded, &path);
        assert_eq!(loaded.download_root.as_deref(), Some("/tmp/booth"));
        assert_eq!(loaded.cookie.as_deref(), Some("k=v"));
        assert_eq!(loaded.proxy_enabled, Some(false));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn desc_weight_is_off_unless_configured() {
        let cfg = AppConfig::default();
        let w = desc_weight(None, None, &cfg).unwrap();
        assert!(!w.is_on(), "缺省必须是关闭：否则既有选优结果会变");
    }

    #[test]
    fn desc_weight_param_overrides_config() {
        let cfg = AppConfig {
            desc_word_bonus: Some(10),
            desc_max_words: Some(2),
            ..AppConfig::default()
        };
        // 配置生效。
        let w = desc_weight(None, None, &cfg).unwrap();
        assert_eq!(w.word_bonus(), 10);
        assert_eq!(w.max_words(), 2);
        // 显式参数压过配置。
        let w = desc_weight(Some(20), Some(1), &cfg).unwrap();
        assert_eq!(w.word_bonus(), 20);
        assert_eq!(w.max_words(), 1);
    }

    #[test]
    fn desc_weight_defaults_max_words_when_only_bonus_given() {
        let cfg = AppConfig {
            desc_word_bonus: Some(30),
            ..AppConfig::default()
        };
        let w = desc_weight(None, None, &cfg).unwrap();
        assert!(w.is_on());
        assert_eq!(w.max_words(), 3, "只给加分时上限回退到 3，不得整体报错");
    }

    #[test]
    fn desc_weight_rejects_illegal_values_instead_of_silently_off() {
        let cfg = AppConfig::default();
        // 上限超 100 → 报错，而不是静默当成关闭（静默会让用户以为已开启）。
        assert!(desc_weight(Some(10), Some(101), &cfg).is_err());
        // 加分超过总闸（bonus × max_words > 100）→ 报错。
        assert!(desc_weight(Some(1000), Some(1), &cfg).is_err());
        // 负数加分 → 报错。
        assert!(desc_weight(Some(-5), Some(2), &cfg).is_err());
    }

    #[test]
    fn gui_settings_roundtrip_carries_desc_weight() {
        let cfg = AppConfig {
            desc_word_bonus: Some(25),
            desc_max_words: Some(4),
            ..AppConfig::default()
        };
        let g = gui_settings_from_config(&cfg);
        assert_eq!(g.desc_word_bonus, 25);
        assert_eq!(g.desc_max_words, 4);

        let mut back = AppConfig::default();
        apply_gui_settings(&mut back, &g);
        assert_eq!(back.desc_word_bonus, Some(25));
        assert_eq!(back.desc_max_words, Some(4));

        // 0 必须是「清空」而不是写进 0：否则配置里会留一个看起来开启的 0。
        let off = GuiSettings::default();
        apply_gui_settings(&mut back, &off);
        assert_eq!(back.desc_word_bonus, None);
        assert_eq!(back.desc_max_words, None);
    }

    #[test]
    fn official_protocol_takeover_defaults_off_and_survives_gui_settings() {
        let dir = std::env::temp_dir().join(format!("bvt_proto_optin_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.toml");

        let mut cfg = AppConfig::default();
        assert!(!allow_official_protocol_takeover(&cfg));

        cfg.allow_official_protocol_takeover = Some(true);
        apply_gui_settings(&mut cfg, &GuiSettings::default());
        assert!(allow_official_protocol_takeover(&cfg));

        save_config_to(&cfg, &path).unwrap();
        let mut reloaded = AppConfig::default();
        merge_from_file(&mut reloaded, &path);
        assert!(allow_official_protocol_takeover(&reloaded));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn default_download_root_prefers_portable_marker_over_documents() {
        let dir = std::env::temp_dir().join(format!("bvt_portable_root_{}", std::process::id()));
        let exe_dir = dir.join("exe");
        let doc_dir = dir.join("docs");
        let home_dir = dir.join("home");
        std::fs::create_dir_all(&exe_dir).unwrap();
        std::fs::write(exe_dir.join(PORTABLE_MARKER), "").unwrap();

        let got = default_download_root_for(Some(&exe_dir), Some(&doc_dir), Some(&home_dir));
        assert_eq!(got, Some(exe_dir.join(DEFAULT_VAULT_DIR_NAME)));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn default_download_root_falls_back_documents_then_home_then_none() {
        let dir = std::env::temp_dir().join(format!("bvt_default_root_{}", std::process::id()));
        let exe_dir = dir.join("exe");
        let doc_dir = dir.join("docs");
        let home_dir = dir.join("home");
        std::fs::create_dir_all(&exe_dir).unwrap();

        assert_eq!(
            default_download_root_for(Some(&exe_dir), Some(&doc_dir), Some(&home_dir)),
            Some(doc_dir.join(DEFAULT_VAULT_DIR_NAME))
        );
        assert_eq!(
            default_download_root_for(Some(&exe_dir), None, Some(&home_dir)),
            Some(home_dir.join(DEFAULT_VAULT_DIR_NAME))
        );
        assert_eq!(default_download_root_for(Some(&exe_dir), None, None), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_download_root_respects_priority_and_trims_blank_args() {
        let cfg = AppConfig {
            download_root: Some("  D:/Configured  ".to_string()),
            ..AppConfig::default()
        };

        let from_arg = resolve_download_root_str(&cfg, Some("E:/Override")).unwrap();
        assert_eq!(from_arg.source, RootSource::Arg);
        assert_eq!(from_arg.path, PathBuf::from("E:/Override"));

        let from_cfg = resolve_download_root_str(&cfg, Some("   ")).unwrap();
        assert_eq!(from_cfg.source, RootSource::Config);
        assert_eq!(from_cfg.path, PathBuf::from("D:/Configured"));

        let blank_cfg = AppConfig::default();
        if let Some(expected) = default_download_root() {
            let from_default = resolve_download_root_str(&blank_cfg, None).unwrap();
            assert_eq!(from_default.source, RootSource::Default);
            assert_eq!(from_default.path, expected);
        }
    }

    #[test]
    fn gui_settings_exposes_default_root_without_polluting_booth_root() {
        let cfg = AppConfig::default();
        let g = gui_settings_from_config(&cfg);
        assert!(g.booth_root.is_empty());
        assert_eq!(
            g.default_booth_root,
            default_download_root()
                .map(|p| p.display().to_string())
                .unwrap_or_default()
        );
    }
}
