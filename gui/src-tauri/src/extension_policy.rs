use std::collections::{BTreeMap, HashSet};
use std::path::Path;
#[cfg(windows)]
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

#[cfg(windows)]
use engine::config::protocol_backup_path;

pub const EDGE_ALLOWLIST_SUBKEY: &str =
    r"Software\Policies\Microsoft\Edge\ExtensionInstallAllowlist";
pub const CHROME_ALLOWLIST_SUBKEY: &str =
    r"Software\Policies\Google\Chrome\ExtensionInstallAllowlist";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserTarget {
    Edge,
    Chrome,
    Firefox,
}

impl BrowserTarget {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "edge" => Ok(Self::Edge),
            "chrome" => Ok(Self::Chrome),
            "firefox" => Ok(Self::Firefox),
            other => Err(match engine::i18n::current_locale() {
                engine::i18n::Locale::ZhCn => format!("不支持的浏览器目标：{other}"),
                engine::i18n::Locale::Ja => format!("未対応のブラウザ対象：{other}"),
                engine::i18n::Locale::En => format!("Unsupported browser target: {other}"),
            }),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Edge => "edge",
            Self::Chrome => "chrome",
            Self::Firefox => "firefox",
        }
    }

    pub fn allowlist_subkey(self) -> Option<&'static str> {
        match self {
            Self::Edge => Some(EDGE_ALLOWLIST_SUBKEY),
            Self::Chrome => Some(CHROME_ALLOWLIST_SUBKEY),
            Self::Firefox => None,
        }
    }

    pub fn extensions_url(self) -> &'static str {
        match self {
            Self::Edge => "edge://extensions",
            Self::Chrome => "chrome://extensions",
            Self::Firefox => "about:addons",
        }
    }
}

pub fn is_valid_extension_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b))
}

pub fn default_extension_id() -> Option<String> {
    let raw = option_env!("BOOTH_EXTENSION_ID")?.trim();
    is_valid_extension_id(raw).then(|| raw.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AllowlistBackupEntry {
    pub browser: String,
    pub value_name: String,
    pub extension_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AllowlistBackupStore {
    #[serde(default)]
    pub entries: Vec<AllowlistBackupEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AllowlistWriteResult {
    pub browser: String,
    pub extension_id: String,
    pub value_name: Option<String>,
    pub already_present: bool,
    pub written: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionPolicyStatus {
    pub platform: String,
    pub supported: bool,
    pub default_extension_id: Option<String>,
    pub edge_written: bool,
    pub chrome_written: bool,
}

pub trait PolicyRegistryBackend {
    fn read_entries(&self, subkey: &str) -> Result<Vec<(String, String)>, String>;
    fn write_entry(&self, subkey: &str, name: &str, value: &str) -> Result<(), String>;
    fn delete_entry(&self, subkey: &str, name: &str) -> Result<(), String>;
    fn delete_key_if_empty(&self, subkey: &str) -> Result<(), String>;
}

pub fn load_backup_store(path: &Path) -> Result<AllowlistBackupStore, String> {
    if !path.is_file() {
        return Ok(AllowlistBackupStore::default());
    }
    let text = std::fs::read_to_string(path).map_err(|e| format!("读取扩展策略备份失败: {e}"))?;
    serde_json::from_str(&text).map_err(|e| format!("解析扩展策略备份失败: {e}"))
}

pub fn save_backup_store(path: &Path, store: &AllowlistBackupStore) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let json =
        serde_json::to_string_pretty(store).map_err(|e| format!("序列化扩展策略备份失败: {e}"))?;
    let tmp = path.with_extension(format!("json.tmp.{}", std::process::id()));
    std::fs::write(&tmp, json).map_err(|e| format!("写入扩展策略备份临时文件失败: {e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("替换扩展策略备份文件失败: {e}")
    })
}

pub fn write_allowlist_with<B: PolicyRegistryBackend>(
    backend: &B,
    backup_path: &Path,
    browser: BrowserTarget,
    extension_id: &str,
) -> Result<AllowlistWriteResult, String> {
    let subkey = browser.allowlist_subkey().ok_or_else(|| {
        engine::i18n::pick(
            "Firefox 不使用 Chromium 扩展白名单策略",
            "Firefox は Chromium 拡張許可リストポリシーを使用しません",
            "Firefox does not use Chromium extension allowlist policies",
        )
        .to_string()
    })?;
    if !is_valid_extension_id(extension_id) {
        return Err(engine::i18n::pick(
            "扩展 ID 格式无效，须为 32 位小写字母 a-p",
            "拡張機能 ID の形式が無効です。32 文字の小文字 a-p である必要があります",
            "Invalid extension ID format; expected 32 lowercase letters a-p",
        )
        .to_string());
    }

    let entries = backend.read_entries(subkey)?;
    if let Some((existing_name, _)) = entries.iter().find(|(_, v)| v == extension_id) {
        return Ok(AllowlistWriteResult {
            browser: browser.as_str().to_string(),
            extension_id: extension_id.to_string(),
            value_name: Some(existing_name.clone()),
            already_present: true,
            written: false,
        });
    }

    let used: HashSet<&str> = entries.iter().map(|(k, _)| k.as_str()).collect();
    let mut index: u32 = 1;
    let value_name = loop {
        let candidate = index.to_string();
        if !used.contains(candidate.as_str()) {
            break candidate;
        }
        index = index
            .checked_add(1)
            .ok_or_else(|| "白名单序号已满".to_string())?;
    };

    let prev_store = load_backup_store(backup_path)?;
    let mut next_store = prev_store.clone();
    next_store.entries.push(AllowlistBackupEntry {
        browser: browser.as_str().to_string(),
        value_name: value_name.clone(),
        extension_id: extension_id.to_string(),
    });
    // 先原子落盘备份再写注册表，确保进程异常中断后仍可精确回滚；写注册表失败时回退备份。
    save_backup_store(backup_path, &next_store)?;
    if let Err(err) = backend.write_entry(subkey, &value_name, extension_id) {
        let _ = save_backup_store(backup_path, &prev_store);
        return Err(err);
    }

    Ok(AllowlistWriteResult {
        browser: browser.as_str().to_string(),
        extension_id: extension_id.to_string(),
        value_name: Some(value_name),
        already_present: false,
        written: true,
    })
}

pub fn remove_allowlist_with<B: PolicyRegistryBackend>(
    backend: &B,
    backup_path: &Path,
    browser: BrowserTarget,
) -> Result<bool, String> {
    let subkey = browser.allowlist_subkey().ok_or_else(|| {
        engine::i18n::pick(
            "Firefox 不使用 Chromium 扩展白名单策略",
            "Firefox は Chromium 拡張許可リストポリシーを使用しません",
            "Firefox does not use Chromium extension allowlist policies",
        )
        .to_string()
    })?;
    let store = load_backup_store(backup_path)?;
    let target_browser = browser.as_str();
    let (mine, kept): (Vec<_>, Vec<_>) = store
        .entries
        .into_iter()
        .partition(|entry| entry.browser == target_browser);
    if mine.is_empty() {
        return Ok(false);
    }

    let current: BTreeMap<String, String> = backend.read_entries(subkey)?.into_iter().collect();
    let mut deleted_any = false;
    for entry in mine {
        if current.get(&entry.value_name).map(String::as_str) == Some(entry.extension_id.as_str()) {
            backend.delete_entry(subkey, &entry.value_name)?;
            deleted_any = true;
        }
    }

    save_backup_store(backup_path, &AllowlistBackupStore { entries: kept })?;
    if deleted_any {
        backend.delete_key_if_empty(subkey)?;
    }
    Ok(deleted_any)
}

#[cfg(windows)]
fn resolve_backup_path() -> Result<PathBuf, String> {
    protocol_backup_path()
        .and_then(|p| {
            p.parent()
                .map(|dir| dir.join("extension-policy-backup.json"))
        })
        .ok_or_else(|| "无法定位用户配置目录以保存扩展策略备份".to_string())
}

#[cfg(windows)]
mod win_backend {
    use super::PolicyRegistryBackend;
    use windows::Win32::Foundation::{
        ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_NO_MORE_ITEMS, ERROR_SUCCESS,
    };
    use windows::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_READ, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE,
        REG_SZ, RegCloseKey, RegCreateKeyExW, RegDeleteKeyW, RegDeleteValueW, RegEnumKeyExW,
        RegEnumValueW, RegOpenKeyExW, RegSetValueExW,
    };
    use windows::core::{PCWSTR, PWSTR};

    pub struct WinPolicyRegistryBackend;

    fn wide(s: &str) -> Vec<u16> {
        let mut v: Vec<u16> = s.encode_utf16().collect();
        v.push(0);
        v
    }

    impl PolicyRegistryBackend for WinPolicyRegistryBackend {
        fn read_entries(&self, subkey: &str) -> Result<Vec<(String, String)>, String> {
            let sub_w = wide(subkey);
            let mut hkey = HKEY::default();
            let rc = unsafe {
                RegOpenKeyExW(
                    HKEY_CURRENT_USER,
                    PCWSTR(sub_w.as_ptr()),
                    None,
                    KEY_READ,
                    &mut hkey,
                )
            };
            if rc == ERROR_FILE_NOT_FOUND {
                return Ok(Vec::new());
            }
            if rc != ERROR_SUCCESS {
                return Err(format!("读取策略注册表键 {subkey} 失败 (code {})", rc.0));
            }

            let mut out = Vec::new();
            let mut index = 0u32;
            let mut name_buf = vec![0u16; 256];
            let mut data_buf = vec![0u8; 512];
            loop {
                let mut name_len = name_buf.len() as u32;
                let mut data_len = data_buf.len() as u32;
                let mut value_type = 0u32;
                let rc_enum = unsafe {
                    RegEnumValueW(
                        hkey,
                        index,
                        Some(PWSTR(name_buf.as_mut_ptr())),
                        &mut name_len,
                        None,
                        Some(&mut value_type),
                        Some(data_buf.as_mut_ptr()),
                        Some(&mut data_len),
                    )
                };
                if rc_enum == ERROR_NO_MORE_ITEMS {
                    break;
                }
                if rc_enum == ERROR_MORE_DATA {
                    if (name_len as usize) + 1 > name_buf.len() {
                        name_buf.resize((name_len as usize) + 1, 0);
                    } else {
                        name_buf.resize(name_buf.len() * 2, 0);
                    }
                    if data_len as usize > data_buf.len() {
                        data_buf.resize(data_len as usize, 0);
                    } else {
                        data_buf.resize(data_buf.len() * 2, 0);
                    }
                    continue;
                }
                if rc_enum != ERROR_SUCCESS {
                    let _ = unsafe { RegCloseKey(hkey) };
                    return Err(format!(
                        "枚举策略注册表键 {subkey} 失败 (code {})",
                        rc_enum.0
                    ));
                }

                let name = String::from_utf16_lossy(&name_buf[..name_len as usize]);
                // 非 REG_SZ 值仍占位记录空串，避免选号时覆盖外部策略。
                let value = if value_type == REG_SZ.0 {
                    let units = (data_len as usize) / 2;
                    let mut utf16 = Vec::with_capacity(units);
                    for chunk in data_buf[..units * 2].chunks_exact(2) {
                        utf16.push(u16::from_le_bytes([chunk[0], chunk[1]]));
                    }
                    String::from_utf16_lossy(&utf16)
                        .trim_end_matches('\0')
                        .to_string()
                } else {
                    String::new()
                };
                out.push((name, value));
                index += 1;
            }
            let _ = unsafe { RegCloseKey(hkey) };
            Ok(out)
        }

        fn write_entry(&self, subkey: &str, name: &str, value: &str) -> Result<(), String> {
            let sub_w = wide(subkey);
            let mut hkey = HKEY::default();
            let rc = unsafe {
                RegCreateKeyExW(
                    HKEY_CURRENT_USER,
                    PCWSTR(sub_w.as_ptr()),
                    None,
                    PCWSTR::null(),
                    REG_OPTION_NON_VOLATILE,
                    KEY_SET_VALUE,
                    None,
                    &mut hkey,
                    None,
                )
            };
            if rc != ERROR_SUCCESS {
                return Err(format!("创建策略注册表键 {subkey} 失败 (code {})", rc.0));
            }
            let name_w = wide(name);
            let data = wide(value);
            let bytes =
                unsafe { std::slice::from_raw_parts(data.as_ptr().cast::<u8>(), data.len() * 2) };
            let rc_set =
                unsafe { RegSetValueExW(hkey, PCWSTR(name_w.as_ptr()), None, REG_SZ, Some(bytes)) };
            let _ = unsafe { RegCloseKey(hkey) };
            if rc_set != ERROR_SUCCESS {
                return Err(format!(
                    "写入策略注册表值 {subkey}\\{name} 失败 (code {})",
                    rc_set.0
                ));
            }
            Ok(())
        }

        fn delete_entry(&self, subkey: &str, name: &str) -> Result<(), String> {
            let sub_w = wide(subkey);
            let mut hkey = HKEY::default();
            let rc = unsafe {
                RegOpenKeyExW(
                    HKEY_CURRENT_USER,
                    PCWSTR(sub_w.as_ptr()),
                    None,
                    KEY_SET_VALUE,
                    &mut hkey,
                )
            };
            if rc == ERROR_FILE_NOT_FOUND {
                return Ok(());
            }
            if rc != ERROR_SUCCESS {
                return Err(format!("打开策略注册表键 {subkey} 失败 (code {})", rc.0));
            }
            let name_w = wide(name);
            let rc_del = unsafe { RegDeleteValueW(hkey, PCWSTR(name_w.as_ptr())) };
            let _ = unsafe { RegCloseKey(hkey) };
            if rc_del != ERROR_SUCCESS && rc_del != ERROR_FILE_NOT_FOUND {
                return Err(format!(
                    "删除策略注册表值 {subkey}\\{name} 失败 (code {})",
                    rc_del.0
                ));
            }
            Ok(())
        }

        fn delete_key_if_empty(&self, subkey: &str) -> Result<(), String> {
            let sub_w = wide(subkey);
            let mut hkey = HKEY::default();
            let rc = unsafe {
                RegOpenKeyExW(
                    HKEY_CURRENT_USER,
                    PCWSTR(sub_w.as_ptr()),
                    None,
                    KEY_READ | KEY_QUERY_VALUE,
                    &mut hkey,
                )
            };
            if rc == ERROR_FILE_NOT_FOUND {
                return Ok(());
            }
            if rc != ERROR_SUCCESS {
                return Err(format!("检查策略注册表键 {subkey} 失败 (code {})", rc.0));
            }

            let mut name_buf = vec![0u16; 256];
            let mut name_len = name_buf.len() as u32;
            let rc_val = unsafe {
                RegEnumValueW(
                    hkey,
                    0,
                    Some(PWSTR(name_buf.as_mut_ptr())),
                    &mut name_len,
                    None,
                    None,
                    None,
                    None,
                )
            };
            let mut sub_buf = vec![0u16; 256];
            let mut sub_len = sub_buf.len() as u32;
            let rc_sub = unsafe {
                RegEnumKeyExW(
                    hkey,
                    0,
                    Some(PWSTR(sub_buf.as_mut_ptr())),
                    &mut sub_len,
                    None,
                    None,
                    None,
                    None,
                )
            };
            let _ = unsafe { RegCloseKey(hkey) };

            if rc_val != ERROR_NO_MORE_ITEMS || rc_sub != ERROR_NO_MORE_ITEMS {
                return Ok(());
            }
            let rc_del = unsafe { RegDeleteKeyW(HKEY_CURRENT_USER, PCWSTR(sub_w.as_ptr())) };
            if rc_del != ERROR_SUCCESS && rc_del != ERROR_FILE_NOT_FOUND {
                return Err(format!(
                    "删除空策略注册表键 {subkey} 失败 (code {})",
                    rc_del.0
                ));
            }
            Ok(())
        }
    }
}

pub fn get_policy_status() -> ExtensionPolicyStatus {
    #[cfg(windows)]
    {
        let (edge_written, chrome_written) = resolve_backup_path()
            .ok()
            .and_then(|path| load_backup_store(&path).ok())
            .map(|store| {
                (
                    store.entries.iter().any(|e| e.browser == "edge"),
                    store.entries.iter().any(|e| e.browser == "chrome"),
                )
            })
            .unwrap_or((false, false));
        ExtensionPolicyStatus {
            platform: "windows".to_string(),
            supported: true,
            default_extension_id: default_extension_id(),
            edge_written,
            chrome_written,
        }
    }

    #[cfg(not(windows))]
    {
        ExtensionPolicyStatus {
            platform: std::env::consts::OS.to_string(),
            supported: false,
            default_extension_id: default_extension_id(),
            edge_written: false,
            chrome_written: false,
        }
    }
}

pub fn write_extension_allowlist(
    browser: BrowserTarget,
    extension_id: &str,
) -> Result<AllowlistWriteResult, String> {
    #[cfg(windows)]
    {
        let backend = win_backend::WinPolicyRegistryBackend;
        let backup_path = resolve_backup_path()?;
        write_allowlist_with(&backend, &backup_path, browser, extension_id.trim())
    }

    #[cfg(not(windows))]
    {
        let _ = (browser, extension_id);
        Err(
            engine::i18n::pick(
                "仅 Windows 支持自动写入当前用户浏览器白名单策略",
                "現在のユーザー向けブラウザ許可リストポリシーの自動書き込みは Windows のみ対応しています",
                "Writing per-user browser allowlist policies is only supported on Windows",
            )
            .to_string(),
        )
    }
}

pub fn remove_extension_allowlist(browser: BrowserTarget) -> Result<bool, String> {
    #[cfg(windows)]
    {
        let backend = win_backend::WinPolicyRegistryBackend;
        let backup_path = resolve_backup_path()?;
        remove_allowlist_with(&backend, &backup_path, browser)
    }

    #[cfg(not(windows))]
    {
        let _ = browser;
        Err(engine::i18n::pick(
            "仅 Windows 支持撤销当前用户浏览器白名单策略",
            "現在のユーザー向けブラウザ許可リストポリシーの削除は Windows のみ対応しています",
            "Removing per-user browser allowlist policies is only supported on Windows",
        )
        .to_string())
    }
}

#[cfg(windows)]
fn candidate_browser_exes(browser: BrowserTarget) -> (Vec<PathBuf>, &'static str) {
    let pf = std::env::var_os("ProgramFiles").map(PathBuf::from);
    let pf86 = std::env::var_os("ProgramFiles(x86)").map(PathBuf::from);
    let local = std::env::var_os("LocalAppData").map(PathBuf::from);
    match browser {
        BrowserTarget::Edge => {
            let mut list = Vec::new();
            if let Some(dir) = pf86 {
                list.push(dir.join(r"Microsoft\Edge\Application\msedge.exe"));
            }
            if let Some(dir) = pf {
                list.push(dir.join(r"Microsoft\Edge\Application\msedge.exe"));
            }
            (list, "msedge.exe")
        }
        BrowserTarget::Chrome => {
            let mut list = Vec::new();
            if let Some(dir) = pf {
                list.push(dir.join(r"Google\Chrome\Application\chrome.exe"));
            }
            if let Some(dir) = pf86 {
                list.push(dir.join(r"Google\Chrome\Application\chrome.exe"));
            }
            if let Some(dir) = local {
                list.push(dir.join(r"Google\Chrome\Application\chrome.exe"));
            }
            (list, "chrome.exe")
        }
        BrowserTarget::Firefox => {
            let mut list = Vec::new();
            if let Some(dir) = pf {
                list.push(dir.join(r"Mozilla Firefox\firefox.exe"));
            }
            if let Some(dir) = pf86 {
                list.push(dir.join(r"Mozilla Firefox\firefox.exe"));
            }
            (list, "firefox.exe")
        }
    }
}

pub fn open_browser_url(browser: BrowserTarget, url: &str) -> Result<bool, String> {
    #[cfg(windows)]
    {
        let (candidates, fallback) = candidate_browser_exes(browser);
        if let Some(exe) = candidates.into_iter().find(|p| p.is_file()) {
            return match std::process::Command::new(exe).arg(url).spawn() {
                Ok(_) => Ok(true),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(e) => Err(format!("启动浏览器失败: {e}")),
            };
        }
        match std::process::Command::new(fallback).arg(url).spawn() {
            Ok(_) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(format!("启动浏览器失败: {e}")),
        }
    }

    #[cfg(not(windows))]
    {
        let _ = (browser, url);
        Ok(false)
    }
}

pub fn open_browser_extensions_page(browser: BrowserTarget) -> Result<bool, String> {
    open_browser_url(browser, browser.extensions_url())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::path::PathBuf;

    #[derive(Default)]
    struct MemoryPolicyBackend {
        keys: RefCell<BTreeMap<String, BTreeMap<String, String>>>,
    }

    impl PolicyRegistryBackend for MemoryPolicyBackend {
        fn read_entries(&self, subkey: &str) -> Result<Vec<(String, String)>, String> {
            Ok(self
                .keys
                .borrow()
                .get(subkey)
                .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
                .unwrap_or_default())
        }

        fn write_entry(&self, subkey: &str, name: &str, value: &str) -> Result<(), String> {
            self.keys
                .borrow_mut()
                .entry(subkey.to_string())
                .or_default()
                .insert(name.to_string(), value.to_string());
            Ok(())
        }

        fn delete_entry(&self, subkey: &str, name: &str) -> Result<(), String> {
            if let Some(map) = self.keys.borrow_mut().get_mut(subkey) {
                map.remove(name);
            }
            Ok(())
        }

        fn delete_key_if_empty(&self, subkey: &str) -> Result<(), String> {
            let empty = self
                .keys
                .borrow()
                .get(subkey)
                .is_some_and(BTreeMap::is_empty);
            if empty {
                self.keys.borrow_mut().remove(subkey);
            }
            Ok(())
        }
    }

    fn temp_backup_file(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bvt-ext-policy-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir.join("extension-policy-backup.json")
    }

    const ID_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const ID_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    #[test]
    fn validates_extension_id_format() {
        assert!(is_valid_extension_id(ID_A));
        assert!(is_valid_extension_id("abcdefghijklmnopabcdefghijklmnop"));
        assert!(!is_valid_extension_id(""));
        assert!(!is_valid_extension_id("short"));
        assert!(!is_valid_extension_id("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));
        assert!(!is_valid_extension_id("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));
        assert!(!is_valid_extension_id("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaA"));
        assert!(!is_valid_extension_id("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0"));
        assert!(!is_valid_extension_id("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa q"));
    }

    #[test]
    fn parses_browser_target_case_insensitively() {
        assert_eq!(BrowserTarget::parse("Edge"), Ok(BrowserTarget::Edge));
        assert_eq!(BrowserTarget::parse("CHROME"), Ok(BrowserTarget::Chrome));
        assert_eq!(
            BrowserTarget::parse(" firefox "),
            Ok(BrowserTarget::Firefox)
        );
        assert!(BrowserTarget::parse("safari").is_err());
    }

    #[test]
    fn rejects_firefox_allowlist_write_and_remove() {
        let backend = MemoryPolicyBackend::default();
        let backup = temp_backup_file("firefox");
        assert!(write_allowlist_with(&backend, &backup, BrowserTarget::Firefox, ID_A).is_err());
        assert!(remove_allowlist_with(&backend, &backup, BrowserTarget::Firefox).is_err());
        assert!(backend.keys.borrow().is_empty());
    }

    #[test]
    fn writes_skips_occupied_slot_and_is_idempotent() {
        let backend = MemoryPolicyBackend::default();
        let backup = temp_backup_file("skip-and-idempotent");
        backend
            .write_entry(EDGE_ALLOWLIST_SUBKEY, "1", ID_B)
            .unwrap();

        let first = write_allowlist_with(&backend, &backup, BrowserTarget::Edge, ID_A).unwrap();
        assert_eq!(first.value_name.as_deref(), Some("2"));
        assert!(!first.already_present);
        assert!(first.written);

        let second = write_allowlist_with(&backend, &backup, BrowserTarget::Edge, ID_A).unwrap();
        assert_eq!(second.value_name.as_deref(), Some("2"));
        assert!(second.already_present);
        assert!(!second.written);

        let store = load_backup_store(&backup).unwrap();
        assert_eq!(store.entries.len(), 1);
        assert_eq!(store.entries[0].value_name, "2");
        assert_eq!(store.entries[0].extension_id, ID_A);
        let _ = std::fs::remove_dir_all(backup.parent().unwrap());
    }

    #[test]
    fn rollback_removes_only_matching_owned_entries_and_preserves_foreign() {
        let backend = MemoryPolicyBackend::default();
        let backup = temp_backup_file("rollback-foreign");
        backend
            .write_entry(EDGE_ALLOWLIST_SUBKEY, "1", ID_B)
            .unwrap();
        write_allowlist_with(&backend, &backup, BrowserTarget::Edge, ID_A).unwrap();

        assert!(remove_allowlist_with(&backend, &backup, BrowserTarget::Edge).unwrap());
        let remaining = backend.read_entries(EDGE_ALLOWLIST_SUBKEY).unwrap();
        assert_eq!(remaining, vec![("1".to_string(), ID_B.to_string())]);
        assert!(load_backup_store(&backup).unwrap().entries.is_empty());
        let _ = std::fs::remove_dir_all(backup.parent().unwrap());
    }

    #[test]
    fn rollback_does_not_delete_overwritten_value() {
        let backend = MemoryPolicyBackend::default();
        let backup = temp_backup_file("rollback-overwritten");
        write_allowlist_with(&backend, &backup, BrowserTarget::Chrome, ID_A).unwrap();
        backend
            .write_entry(CHROME_ALLOWLIST_SUBKEY, "1", ID_B)
            .unwrap();

        assert!(!remove_allowlist_with(&backend, &backup, BrowserTarget::Chrome).unwrap());
        let remaining = backend.read_entries(CHROME_ALLOWLIST_SUBKEY).unwrap();
        assert_eq!(remaining, vec![("1".to_string(), ID_B.to_string())]);
        assert!(load_backup_store(&backup).unwrap().entries.is_empty());
        let _ = std::fs::remove_dir_all(backup.parent().unwrap());
    }

    #[test]
    fn rollback_deletes_empty_key_when_only_owned_entry_existed() {
        let backend = MemoryPolicyBackend::default();
        let backup = temp_backup_file("rollback-empty-key");
        write_allowlist_with(&backend, &backup, BrowserTarget::Edge, ID_A).unwrap();
        assert!(remove_allowlist_with(&backend, &backup, BrowserTarget::Edge).unwrap());
        assert!(!backend.keys.borrow().contains_key(EDGE_ALLOWLIST_SUBKEY));
        let _ = std::fs::remove_dir_all(backup.parent().unwrap());
    }
}
