//! Windows HKCU 协议注册与备份恢复（ADR-0001 SI-1）。
//!
//! 安全与行为契约：
//!   - 默认关闭，严禁在应用启动时静默写协议注册表（尤其便携版 `portable.txt`）；
//!   - 严禁调用 `tauri-plugin-deep-link` 的 `unregister()`（它会无条件删除 HKLM + HKCU 整棵键）；
//!   - 写入任何协议前先把 `HKCU\Software\Classes\<scheme>` 原值原子落盘到用户配置目录备份文件，
//!     关闭或反注册时按备份精确恢复原值；原无键值时仅在 `shell\open\command` 仍指向本 exe 时清理
//!     HKCU 自建键，绝不触碰 HKLM 或误删其他应用/安装版的关联；
//!   - 非 Windows 平台优雅返回不支持与清晰说明（macOS 仅通过打包 `Info.plist` 注册自建协议）。

use std::collections::BTreeMap;
use std::path::Path;
#[cfg(any(windows, test))]
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

#[cfg(windows)]
use engine::config::{
    allow_official_protocol_takeover, load_config, protocol_backup_path, save_user_config,
};
use engine::deeplink::{OFFICIAL_HANDOFF_SCHEME, TOOL_SCHEME};

use crate::portable;

const BUNDLE_ID: &str = "com.boothvault.toolhub";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SchemeSnapshot {
    pub existed: bool,
    pub root_default: Option<String>,
    pub url_protocol: Option<String>,
    #[serde(default)]
    pub default_icon_key_existed: bool,
    pub default_icon: Option<String>,
    #[serde(default)]
    pub command_key_existed: bool,
    pub open_command: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProtocolBackupStore {
    pub schemes: BTreeMap<String, SchemeSnapshot>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub written_commands: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SchemeWriteSpec {
    pub root_default: String,
    pub default_icon: String,
    pub open_command: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtocolStatus {
    pub platform: String,
    pub runtime_registration_supported: bool,
    pub is_portable: bool,
    pub tool_scheme: String,
    pub official_scheme: String,
    pub tool_scheme_registered: bool,
    pub tool_scheme_hkcu_registered: bool,
    pub official_takeover_enabled: bool,
    pub official_scheme_registered: bool,
    pub platform_note: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub registry_changed: Option<bool>,
}

pub trait RegistryBackend {
    fn read_hkcu_scheme(&self, scheme: &str) -> Result<SchemeSnapshot, String>;
    fn read_effective_command(&self, scheme: &str) -> Result<Option<String>, String>;
    fn write_hkcu_scheme(&self, scheme: &str, spec: &SchemeWriteSpec) -> Result<(), String>;
    fn restore_hkcu_scheme(&self, scheme: &str, snapshot: &SchemeSnapshot) -> Result<(), String>;
    fn delete_hkcu_scheme_tree(&self, scheme: &str) -> Result<(), String>;
}

pub fn normalize_exe_path(exe: &Path) -> String {
    let raw = exe.to_string_lossy();
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    stripped.to_string()
}

pub fn expected_command(exe: &Path) -> String {
    let path = normalize_exe_path(exe);
    format!("\"{path}\" \"%1\"")
}

pub fn build_write_spec(exe: &Path) -> SchemeWriteSpec {
    let path = normalize_exe_path(exe);
    SchemeWriteSpec {
        root_default: format!("URL:{BUNDLE_ID} protocol"),
        default_icon: format!("\"{path}\",0"),
        open_command: format!("\"{path}\" \"%1\""),
    }
}

pub fn commands_match(a: &str, b: &str) -> bool {
    fn norm(s: &str) -> String {
        s.trim()
            .replace('/', "\\")
            .replace(r"\\?\", "")
            .to_ascii_lowercase()
    }
    norm(a) == norm(b)
}

pub fn command_matches_exe(cmd: &str, exe: &Path) -> bool {
    commands_match(cmd, &expected_command(exe))
}

pub fn load_backup_store(path: &Path) -> Result<ProtocolBackupStore, String> {
    if !path.is_file() {
        return Ok(ProtocolBackupStore::default());
    }
    let text = std::fs::read_to_string(path).map_err(|e| format!("读取协议备份失败: {e}"))?;
    serde_json::from_str(&text).map_err(|e| format!("解析协议备份失败: {e}"))
}

pub fn save_backup_store(path: &Path, store: &ProtocolBackupStore) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let json =
        serde_json::to_string_pretty(store).map_err(|e| format!("序列化协议备份失败: {e}"))?;
    let tmp = path.with_extension(format!("json.tmp.{}", std::process::id()));
    std::fs::write(&tmp, json).map_err(|e| format!("写入协议备份临时文件失败: {e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("替换协议备份文件失败: {e}")
    })
}

pub fn enable_scheme_with_backup<B: RegistryBackend>(
    backend: &B,
    backup_path: &Path,
    scheme: &str,
    exe: &Path,
) -> Result<(), String> {
    let mut store = load_backup_store(backup_path)?;
    // 已有备份时绝不覆盖原值，避免重复开启把本程序自己的路径写成"备份"。
    if !store.schemes.contains_key(scheme) {
        let snapshot = backend.read_hkcu_scheme(scheme)?;
        store.schemes.insert(scheme.to_string(), snapshot);
    }
    let spec = build_write_spec(exe);
    // 记录本次写入的命令行：便携版挪目录后仍可凭记录值识别归属并精确恢复/清理。
    store
        .written_commands
        .insert(scheme.to_string(), spec.open_command.clone());
    save_backup_store(backup_path, &store)?;
    backend.write_hkcu_scheme(scheme, &spec)
}

/// 关闭/取消指定 scheme 的 HKCU 注册。
/// 返回 `Ok(true)` 表示已按备份恢复或清理 HKCU；返回 `Ok(false)` 表示当前 HKCU 已归属其他程序，
/// 本次未改动注册表且保留原备份记录。
pub fn disable_scheme_with_backup<B: RegistryBackend>(
    backend: &B,
    backup_path: &Path,
    scheme: &str,
    exe: &Path,
) -> Result<bool, String> {
    let mut store = load_backup_store(backup_path)?;
    let backup = store.schemes.get(scheme).cloned();
    let recorded_cmd = store.written_commands.get(scheme).map(String::as_str);
    // 仅当当前 HKCU 仍指向本 exe 或上次写入记录值时才恢复快照或清理；
    // 若接管期间被新装/升级的其他程序覆写，不动注册表且保留备份记录不丢弃。
    let current = backend.read_hkcu_scheme(scheme)?;
    let still_ours = current.open_command.as_deref().is_some_and(|cmd| {
        command_matches_exe(cmd, exe) || recorded_cmd.is_some_and(|rec| commands_match(cmd, rec))
    });
    if !still_ours {
        return Ok(false);
    }
    match backup {
        Some(snapshot) if snapshot.existed => {
            backend.restore_hkcu_scheme(scheme, &snapshot)?;
        }
        Some(_) | None => {
            backend.delete_hkcu_scheme_tree(scheme)?;
        }
    }
    let mut changed_store = store.schemes.remove(scheme).is_some();
    changed_store |= store.written_commands.remove(scheme).is_some();
    if changed_store {
        save_backup_store(backup_path, &store)?;
    }
    Ok(true)
}

pub fn is_macos_app_bundle_exe(exe: &Path) -> bool {
    let Some(macos_dir) = exe.parent() else {
        return false;
    };
    if macos_dir.file_name().and_then(|s| s.to_str()) != Some("MacOS") {
        return false;
    }
    let Some(contents_dir) = macos_dir.parent() else {
        return false;
    };
    if contents_dir.file_name().and_then(|s| s.to_str()) != Some("Contents") {
        return false;
    }
    contents_dir
        .parent()
        .and_then(|app_dir| app_dir.file_name())
        .and_then(|s| s.to_str())
        .is_some_and(|name| name.ends_with(".app"))
}

#[cfg(windows)]
mod win_backend {
    use super::{RegistryBackend, SchemeSnapshot, SchemeWriteSpec};
    use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows::Win32::System::Registry::{
        HKEY, HKEY_CLASSES_ROOT, HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE,
        REG_OPTION_NON_VOLATILE, REG_SZ, RRF_RT_REG_SZ, RegCloseKey, RegCreateKeyExW,
        RegDeleteKeyW, RegDeleteTreeW, RegDeleteValueW, RegGetValueW, RegOpenKeyExW,
        RegSetValueExW,
    };
    use windows::core::PCWSTR;

    pub struct WinRegistryBackend;

    fn wide(s: &str) -> Vec<u16> {
        let mut v: Vec<u16> = s.encode_utf16().collect();
        v.push(0);
        v
    }

    fn key_exists(root: HKEY, subkey: &str) -> Result<bool, String> {
        let sub_w = wide(subkey);
        let mut hkey = HKEY::default();
        let rc = unsafe { RegOpenKeyExW(root, PCWSTR(sub_w.as_ptr()), None, KEY_READ, &mut hkey) };
        if rc == ERROR_SUCCESS {
            let _ = unsafe { RegCloseKey(hkey) };
            Ok(true)
        } else if rc == ERROR_FILE_NOT_FOUND {
            Ok(false)
        } else {
            Err(format!("读取注册表键 {subkey} 失败 (code {})", rc.0))
        }
    }

    fn read_sz(root: HKEY, subkey: &str, name: &str) -> Result<Option<String>, String> {
        let sub_w = wide(subkey);
        let name_w = wide(name);
        let name_pcw = if name.is_empty() {
            PCWSTR::null()
        } else {
            PCWSTR(name_w.as_ptr())
        };
        let mut size = 0u32;
        let rc = unsafe {
            RegGetValueW(
                root,
                PCWSTR(sub_w.as_ptr()),
                name_pcw,
                RRF_RT_REG_SZ,
                None,
                None,
                Some(&mut size),
            )
        };
        if rc == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if rc != ERROR_SUCCESS {
            return Err(format!(
                "读取注册表值 {subkey}\\{name} 失败 (code {})",
                rc.0
            ));
        }
        let mut buf = vec![0u16; (size as usize).div_ceil(2).max(1)];
        let mut size2 = size;
        let rc2 = unsafe {
            RegGetValueW(
                root,
                PCWSTR(sub_w.as_ptr()),
                name_pcw,
                RRF_RT_REG_SZ,
                None,
                Some(buf.as_mut_ptr().cast()),
                Some(&mut size2),
            )
        };
        if rc2 != ERROR_SUCCESS {
            return Err(format!(
                "读取注册表值内容 {subkey}\\{name} 失败 (code {})",
                rc2.0
            ));
        }
        Ok(Some(
            String::from_utf16_lossy(&buf)
                .trim_end_matches('\0')
                .to_string(),
        ))
    }

    fn write_sz(subkey: &str, name: &str, val: &str) -> Result<(), String> {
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
            return Err(format!("创建注册表键 {subkey} 失败 (code {})", rc.0));
        }
        let name_w = wide(name);
        let name_pcw = if name.is_empty() {
            PCWSTR::null()
        } else {
            PCWSTR(name_w.as_ptr())
        };
        let data = wide(val);
        let bytes =
            unsafe { std::slice::from_raw_parts(data.as_ptr().cast::<u8>(), data.len() * 2) };
        let rc_set = unsafe { RegSetValueExW(hkey, name_pcw, None, REG_SZ, Some(bytes)) };
        let _ = unsafe { RegCloseKey(hkey) };
        if rc_set != ERROR_SUCCESS {
            return Err(format!(
                "写入注册表值 {subkey}\\{name} 失败 (code {})",
                rc_set.0
            ));
        }
        Ok(())
    }

    fn delete_value(subkey: &str, name: &str) -> Result<(), String> {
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
            return Err(format!("打开注册表键 {subkey} 失败 (code {})", rc.0));
        }
        let name_w = wide(name);
        let name_pcw = if name.is_empty() {
            PCWSTR::null()
        } else {
            PCWSTR(name_w.as_ptr())
        };
        let rc_del = unsafe { RegDeleteValueW(hkey, name_pcw) };
        let _ = unsafe { RegCloseKey(hkey) };
        if rc_del != ERROR_SUCCESS && rc_del != ERROR_FILE_NOT_FOUND {
            return Err(format!(
                "删除注册表值 {subkey}\\{name} 失败 (code {})",
                rc_del.0
            ));
        }
        Ok(())
    }

    fn delete_empty_key(subkey: &str) {
        let sub_w = wide(subkey);
        let _ = unsafe { RegDeleteKeyW(HKEY_CURRENT_USER, PCWSTR(sub_w.as_ptr())) };
    }

    impl RegistryBackend for WinRegistryBackend {
        fn read_hkcu_scheme(&self, scheme: &str) -> Result<SchemeSnapshot, String> {
            let base = format!("Software\\Classes\\{scheme}");
            if !key_exists(HKEY_CURRENT_USER, &base)? {
                return Ok(SchemeSnapshot::default());
            }
            let icon_key = format!("{base}\\DefaultIcon");
            let cmd_key = format!("{base}\\shell\\open\\command");
            Ok(SchemeSnapshot {
                existed: true,
                root_default: read_sz(HKEY_CURRENT_USER, &base, "")?,
                url_protocol: read_sz(HKEY_CURRENT_USER, &base, "URL Protocol")?,
                default_icon_key_existed: key_exists(HKEY_CURRENT_USER, &icon_key)?,
                default_icon: read_sz(HKEY_CURRENT_USER, &icon_key, "")?,
                command_key_existed: key_exists(HKEY_CURRENT_USER, &cmd_key)?,
                open_command: read_sz(HKEY_CURRENT_USER, &cmd_key, "")?,
            })
        }

        fn read_effective_command(&self, scheme: &str) -> Result<Option<String>, String> {
            let cmd_key = format!("{scheme}\\shell\\open\\command");
            read_sz(HKEY_CLASSES_ROOT, &cmd_key, "")
        }

        fn write_hkcu_scheme(&self, scheme: &str, spec: &SchemeWriteSpec) -> Result<(), String> {
            let base = format!("Software\\Classes\\{scheme}");
            write_sz(&base, "", &spec.root_default)?;
            write_sz(&base, "URL Protocol", "")?;
            write_sz(&format!("{base}\\DefaultIcon"), "", &spec.default_icon)?;
            write_sz(
                &format!("{base}\\shell\\open\\command"),
                "",
                &spec.open_command,
            )?;
            Ok(())
        }

        fn restore_hkcu_scheme(
            &self,
            scheme: &str,
            snapshot: &SchemeSnapshot,
        ) -> Result<(), String> {
            let base = format!("Software\\Classes\\{scheme}");
            match &snapshot.root_default {
                Some(v) => write_sz(&base, "", v)?,
                None => delete_value(&base, "")?,
            }
            match &snapshot.url_protocol {
                Some(v) => write_sz(&base, "URL Protocol", v)?,
                None => delete_value(&base, "URL Protocol")?,
            }

            let icon_key = format!("{base}\\DefaultIcon");
            match &snapshot.default_icon {
                Some(v) => write_sz(&icon_key, "", v)?,
                None => {
                    delete_value(&icon_key, "")?;
                    if !snapshot.default_icon_key_existed {
                        delete_empty_key(&icon_key);
                    }
                }
            }

            let cmd_key = format!("{base}\\shell\\open\\command");
            match &snapshot.open_command {
                Some(v) => write_sz(&cmd_key, "", v)?,
                None => {
                    delete_value(&cmd_key, "")?;
                    if !snapshot.command_key_existed {
                        delete_empty_key(&cmd_key);
                        delete_empty_key(&format!("{base}\\shell\\open"));
                        delete_empty_key(&format!("{base}\\shell"));
                    }
                }
            }
            Ok(())
        }

        fn delete_hkcu_scheme_tree(&self, scheme: &str) -> Result<(), String> {
            let base = format!("Software\\Classes\\{scheme}");
            let base_w = wide(&base);
            let rc = unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, PCWSTR(base_w.as_ptr())) };
            if rc != ERROR_SUCCESS && rc != ERROR_FILE_NOT_FOUND {
                return Err(format!("清理 HKCU 协议键 {base} 失败 (code {})", rc.0));
            }
            Ok(())
        }
    }
}

#[cfg(windows)]
fn current_exe_path() -> Result<PathBuf, String> {
    std::env::current_exe().map_err(|e| format!("无法获取当前可执行文件路径: {e}"))
}

#[cfg(windows)]
fn resolve_backup_path() -> Result<PathBuf, String> {
    protocol_backup_path().ok_or_else(|| "无法定位用户配置目录以保存协议备份".to_string())
}

pub fn get_protocol_status() -> ProtocolStatus {
    let is_portable = portable::is_portable();

    #[cfg(windows)]
    {
        let cfg = load_config();
        let official_takeover_enabled = allow_official_protocol_takeover(&cfg);
        let backend = win_backend::WinRegistryBackend;
        let exe = current_exe_path().ok();
        let tool_effective = exe.as_ref().is_some_and(|e| {
            backend
                .read_effective_command(TOOL_SCHEME)
                .ok()
                .flatten()
                .is_some_and(|cmd| command_matches_exe(&cmd, e))
        });
        let recorded_tool_cmd = resolve_backup_path()
            .ok()
            .and_then(|p| load_backup_store(&p).ok())
            .and_then(|s| s.written_commands.get(TOOL_SCHEME).cloned());
        let tool_hkcu = exe.as_ref().is_some_and(|e| {
            backend
                .read_hkcu_scheme(TOOL_SCHEME)
                .ok()
                .and_then(|s| s.open_command)
                .is_some_and(|cmd| {
                    command_matches_exe(&cmd, e)
                        || recorded_tool_cmd
                            .as_deref()
                            .is_some_and(|rec| commands_match(&cmd, rec))
                })
        });
        let official_effective = exe.as_ref().is_some_and(|e| {
            backend
                .read_effective_command(OFFICIAL_HANDOFF_SCHEME)
                .ok()
                .flatten()
                .is_some_and(|cmd| command_matches_exe(&cmd, e))
        });
        let platform_note = if is_portable {
            engine::i18n::pick(
                "便携模式默认不写入系统协议注册表；如需通过浏览器唤起，可手动注册/取消当前用户（HKCU）协议，反注册时不会误删安装版。",
                "ポータブル版は既定でプロトコルをレジストリに登録しません。ブラウザ連携が必要な場合は HKCU に手動登録・解除でき、インストール版を誤って削除しません。",
                "Portable mode does not write protocol registry entries by default. You can manually register/unregister HKCU for browser handoff without affecting an installed copy.",
            )
            .to_string()
        } else {
            engine::i18n::pick(
                "自建协议 booth-vault-toolhub:// 由安装程序管理；官方 booth-library-manager:// 接管默认关闭，开启前会备份原 HKCU 注册表项，关闭后恢复原值。",
                "独自プロトコル booth-vault-toolhub:// はインストーラーで管理されます。公式 booth-library-manager:// の連携は既定でオフです。有効化前に既存の HKCU 値をバックアップし、無効化時に復元します。",
                "Custom protocol booth-vault-toolhub:// is managed by the installer. Official booth-library-manager:// takeover is off by default; existing HKCU values are backed up and restored when disabled.",
            )
            .to_string()
        };
        ProtocolStatus {
            platform: "windows".to_string(),
            runtime_registration_supported: true,
            is_portable,
            tool_scheme: TOOL_SCHEME.to_string(),
            official_scheme: OFFICIAL_HANDOFF_SCHEME.to_string(),
            tool_scheme_registered: tool_effective,
            tool_scheme_hkcu_registered: tool_hkcu,
            official_takeover_enabled,
            official_scheme_registered: official_effective,
            platform_note,
            registry_changed: None,
        }
    }

    #[cfg(target_os = "macos")]
    {
        let in_app_bundle = std::env::current_exe()
            .ok()
            .is_some_and(|p| is_macos_app_bundle_exe(&p));
        ProtocolStatus {
            platform: "macos".to_string(),
            runtime_registration_supported: false,
            is_portable,
            tool_scheme: TOOL_SCHEME.to_string(),
            official_scheme: OFFICIAL_HANDOFF_SCHEME.to_string(),
            tool_scheme_registered: in_app_bundle,
            tool_scheme_hkcu_registered: false,
            official_takeover_enabled: false,
            official_scheme_registered: false,
            platform_note: engine::i18n::pick(
                "macOS 仅通过打包产物 Info.plist 支持自建协议 booth-vault-toolhub://（请安装到 /Applications；未签名包首次运行需系统放行），不支持运行期动态注册或接管官方协议。",
                "macOS はパッケージ内の Info.plist 経由でのみ booth-vault-toolhub:// に対応します（/Applications に配置してください）。実行時の動的登録や公式プロトコル連携は未対応です。",
                "macOS supports booth-vault-toolhub:// only via the bundled Info.plist (install to /Applications). Runtime registration and official protocol takeover are not supported.",
            )
            .to_string(),
            registry_changed: None,
        }
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    {
        ProtocolStatus {
            platform: std::env::consts::OS.to_string(),
            runtime_registration_supported: false,
            is_portable,
            tool_scheme: TOOL_SCHEME.to_string(),
            official_scheme: OFFICIAL_HANDOFF_SCHEME.to_string(),
            tool_scheme_registered: false,
            tool_scheme_hkcu_registered: false,
            official_takeover_enabled: false,
            official_scheme_registered: false,
            platform_note: engine::i18n::pick(
                "当前版本暂不支持该平台的协议注册与深链路由（仅首期支持 Windows 与 macOS）。",
                "このプラットフォームではプロトコル登録とディープリンクにまだ対応していません（現在は Windows と macOS のみ対応）。",
                "Protocol registration and deep-link routing are not yet supported on this platform (currently Windows and macOS only).",
            )
            .to_string(),
            registry_changed: None,
        }
    }
}

pub fn set_official_protocol_takeover(enable: bool) -> Result<ProtocolStatus, String> {
    #[cfg(windows)]
    {
        let backend = win_backend::WinRegistryBackend;
        let exe = current_exe_path()?;
        let backup = resolve_backup_path()?;
        let changed = if enable {
            enable_scheme_with_backup(&backend, &backup, OFFICIAL_HANDOFF_SCHEME, &exe)?;
            true
        } else {
            disable_scheme_with_backup(&backend, &backup, OFFICIAL_HANDOFF_SCHEME, &exe)?
        };
        let mut cfg = load_config();
        cfg.allow_official_protocol_takeover = Some(enable);
        save_user_config(&cfg)?;
        let mut status = get_protocol_status();
        status.registry_changed = Some(changed);
        Ok(status)
    }

    #[cfg(target_os = "macos")]
    {
        let _ = enable;
        Err(
            engine::i18n::pick(
                "macOS 不支持运行期注册或接管官方协议 booth-library-manager://（仅通过打包 Info.plist 支持自建协议 booth-vault-toolhub://）",
                "macOS では公式プロトコル booth-library-manager:// の動的登録・連携に対応していません（Info.plist で booth-vault-toolhub:// のみ対応）",
                "macOS does not support runtime registration or takeover of booth-library-manager:// (only booth-vault-toolhub:// via Info.plist)",
            )
            .to_string(),
        )
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = enable;
        Err(engine::i18n::pick(
            "当前平台不支持运行期协议注册",
            "このプラットフォームは実行時のプロトコル登録に対応していません",
            "Runtime protocol registration is not supported on this platform",
        )
        .to_string())
    }
}

pub fn set_portable_protocol_registration(register: bool) -> Result<ProtocolStatus, String> {
    #[cfg(windows)]
    {
        if !portable::is_portable() {
            return Err(
                engine::i18n::pick(
                    "仅便携模式（存在 portable.txt）支持手动注册/取消自建协议；安装版由安装程序管理",
                    "独自プロトコルの手動登録・解除はポータブル版（portable.txt あり）のみ対応しています。インストール版はインストーラーで管理されます",
                    "Manual protocol registration is only available in portable mode (with portable.txt); installed builds are managed by the installer",
                )
                .to_string(),
            );
        }
        let backend = win_backend::WinRegistryBackend;
        let exe = current_exe_path()?;
        let backup = resolve_backup_path()?;
        let changed = if register {
            enable_scheme_with_backup(&backend, &backup, TOOL_SCHEME, &exe)?;
            true
        } else {
            disable_scheme_with_backup(&backend, &backup, TOOL_SCHEME, &exe)?
        };
        let mut status = get_protocol_status();
        status.registry_changed = Some(changed);
        Ok(status)
    }

    #[cfg(target_os = "macos")]
    {
        let _ = register;
        Err(
            engine::i18n::pick(
                "macOS 不支持运行期注册协议，自建协议 booth-vault-toolhub:// 由打包 Info.plist 提供",
                "macOS は実行時のプロトコル登録に対応していません。booth-vault-toolhub:// は Info.plist で提供されます",
                "macOS does not support runtime protocol registration; booth-vault-toolhub:// is provided by Info.plist",
            )
            .to_string(),
        )
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = register;
        Err(engine::i18n::pick(
            "当前平台不支持运行期协议注册",
            "このプラットフォームは実行時のプロトコル登録に対応していません",
            "Runtime protocol registration is not supported on this platform",
        )
        .to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[derive(Default)]
    struct MemoryRegistryBackend {
        hkcu: RefCell<BTreeMap<String, SchemeSnapshot>>,
        hklm: RefCell<BTreeMap<String, SchemeSnapshot>>,
    }

    impl RegistryBackend for MemoryRegistryBackend {
        fn read_hkcu_scheme(&self, scheme: &str) -> Result<SchemeSnapshot, String> {
            Ok(self.hkcu.borrow().get(scheme).cloned().unwrap_or_default())
        }

        fn read_effective_command(&self, scheme: &str) -> Result<Option<String>, String> {
            if let Some(cmd) = self
                .hkcu
                .borrow()
                .get(scheme)
                .and_then(|s| s.open_command.clone())
            {
                return Ok(Some(cmd));
            }
            Ok(self
                .hklm
                .borrow()
                .get(scheme)
                .and_then(|s| s.open_command.clone()))
        }

        fn write_hkcu_scheme(&self, scheme: &str, spec: &SchemeWriteSpec) -> Result<(), String> {
            self.hkcu.borrow_mut().insert(
                scheme.to_string(),
                SchemeSnapshot {
                    existed: true,
                    root_default: Some(spec.root_default.clone()),
                    url_protocol: Some(String::new()),
                    default_icon_key_existed: true,
                    default_icon: Some(spec.default_icon.clone()),
                    command_key_existed: true,
                    open_command: Some(spec.open_command.clone()),
                },
            );
            Ok(())
        }

        fn restore_hkcu_scheme(
            &self,
            scheme: &str,
            snapshot: &SchemeSnapshot,
        ) -> Result<(), String> {
            self.hkcu
                .borrow_mut()
                .insert(scheme.to_string(), snapshot.clone());
            Ok(())
        }

        fn delete_hkcu_scheme_tree(&self, scheme: &str) -> Result<(), String> {
            self.hkcu.borrow_mut().remove(scheme);
            Ok(())
        }
    }

    fn temp_backup_file(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bvt-proto-reg-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir.join("protocol-registry-backup.json")
    }

    #[test]
    fn official_takeover_backs_up_and_restores_existing_blm_values() {
        let backend = MemoryRegistryBackend::default();
        let original = SchemeSnapshot {
            existed: true,
            root_default: Some("URL:BOOTH Library Manager".to_string()),
            url_protocol: Some(String::new()),
            default_icon_key_existed: true,
            default_icon: Some(r#""C:\Program Files\BLM\blm.exe",0"#.to_string()),
            command_key_existed: true,
            open_command: Some(r#""C:\Program Files\BLM\blm.exe" "%1""#.to_string()),
        };
        backend
            .hkcu
            .borrow_mut()
            .insert(OFFICIAL_HANDOFF_SCHEME.to_string(), original.clone());

        let backup = temp_backup_file("restore-existing");
        let our_exe = Path::new(r"C:\Tools\booth-vault-toolhub.exe");

        enable_scheme_with_backup(&backend, &backup, OFFICIAL_HANDOFF_SCHEME, our_exe).unwrap();
        assert_eq!(
            backend
                .read_hkcu_scheme(OFFICIAL_HANDOFF_SCHEME)
                .unwrap()
                .open_command
                .as_deref(),
            Some(r#""C:\Tools\booth-vault-toolhub.exe" "%1""#)
        );

        // Re-enabling must NOT overwrite the original backup with our own exe path.
        enable_scheme_with_backup(&backend, &backup, OFFICIAL_HANDOFF_SCHEME, our_exe).unwrap();

        disable_scheme_with_backup(&backend, &backup, OFFICIAL_HANDOFF_SCHEME, our_exe).unwrap();
        assert_eq!(
            backend.read_hkcu_scheme(OFFICIAL_HANDOFF_SCHEME).unwrap(),
            original
        );
        assert!(
            !load_backup_store(&backup)
                .unwrap()
                .schemes
                .contains_key(OFFICIAL_HANDOFF_SCHEME)
        );
        let _ = std::fs::remove_dir_all(backup.parent().unwrap());
    }

    #[test]
    fn disable_removes_hkcu_when_originally_absent_and_never_touches_hklm() {
        let backend = MemoryRegistryBackend::default();
        let installed_hklm = SchemeSnapshot {
            existed: true,
            open_command: Some(
                r#""C:\Program Files\booth-vault-toolhub\booth-vault-toolhub.exe" "%1""#
                    .to_string(),
            ),
            ..SchemeSnapshot::default()
        };
        backend
            .hklm
            .borrow_mut()
            .insert(TOOL_SCHEME.to_string(), installed_hklm.clone());

        let backup = temp_backup_file("portable-hklm-safe");
        let portable_exe = Path::new(r"D:\Portable\booth-vault-toolhub.exe");

        enable_scheme_with_backup(&backend, &backup, TOOL_SCHEME, portable_exe).unwrap();
        assert_eq!(
            backend
                .read_effective_command(TOOL_SCHEME)
                .unwrap()
                .as_deref(),
            Some(r#""D:\Portable\booth-vault-toolhub.exe" "%1""#)
        );

        disable_scheme_with_backup(&backend, &backup, TOOL_SCHEME, portable_exe).unwrap();
        assert!(!backend.read_hkcu_scheme(TOOL_SCHEME).unwrap().existed);
        // Installed HKLM entry remains completely untouched!
        assert_eq!(
            backend.hklm.borrow().get(TOOL_SCHEME),
            Some(&installed_hklm)
        );
        assert_eq!(
            backend.read_effective_command(TOOL_SCHEME).unwrap(),
            installed_hklm.open_command
        );
        let _ = std::fs::remove_dir_all(backup.parent().unwrap());
    }

    #[test]
    fn disable_does_not_delete_hkcu_if_overwritten_by_another_app() {
        let backend = MemoryRegistryBackend::default();
        let backup = temp_backup_file("other-app-safe");
        let our_exe = Path::new(r"D:\Portable\booth-vault-toolhub.exe");

        enable_scheme_with_backup(&backend, &backup, OFFICIAL_HANDOFF_SCHEME, our_exe).unwrap();

        // Simulate user installing official BLM later, overwriting HKCU.
        let blm_cmd = r#""C:\Users\demo\AppData\Local\BLM\blm.exe" "%1""#;
        backend
            .hkcu
            .borrow_mut()
            .get_mut(OFFICIAL_HANDOFF_SCHEME)
            .unwrap()
            .open_command = Some(blm_cmd.to_string());

        let changed =
            disable_scheme_with_backup(&backend, &backup, OFFICIAL_HANDOFF_SCHEME, our_exe)
                .unwrap();
        assert!(!changed);
        assert_eq!(
            backend
                .read_hkcu_scheme(OFFICIAL_HANDOFF_SCHEME)
                .unwrap()
                .open_command
                .as_deref(),
            Some(blm_cmd)
        );
        // 未改写注册表时必须保留原备份记录，不静默丢弃。
        assert!(
            load_backup_store(&backup)
                .unwrap()
                .schemes
                .contains_key(OFFICIAL_HANDOFF_SCHEME)
        );
        let _ = std::fs::remove_dir_all(backup.parent().unwrap());
    }

    #[test]
    fn disable_does_not_overwrite_reinstalled_blm_even_when_backup_existed() {
        let backend = MemoryRegistryBackend::default();
        let old_blm = SchemeSnapshot {
            existed: true,
            root_default: Some("URL:BOOTH Library Manager".to_string()),
            url_protocol: Some(String::new()),
            default_icon_key_existed: true,
            default_icon: Some(r#""C:\OldBLM\blm.exe",0"#.to_string()),
            command_key_existed: true,
            open_command: Some(r#""C:\OldBLM\blm.exe" "%1""#.to_string()),
        };
        backend
            .hkcu
            .borrow_mut()
            .insert(OFFICIAL_HANDOFF_SCHEME.to_string(), old_blm);

        let backup = temp_backup_file("reinstalled-blm-safe");
        let our_exe = Path::new(r"C:\Tools\booth-vault-toolhub.exe");
        enable_scheme_with_backup(&backend, &backup, OFFICIAL_HANDOFF_SCHEME, our_exe).unwrap();

        let new_blm_cmd = r#""C:\Program Files\NewBLM\blm.exe" "%1""#;
        backend
            .hkcu
            .borrow_mut()
            .get_mut(OFFICIAL_HANDOFF_SCHEME)
            .unwrap()
            .open_command = Some(new_blm_cmd.to_string());

        let changed =
            disable_scheme_with_backup(&backend, &backup, OFFICIAL_HANDOFF_SCHEME, our_exe)
                .unwrap();
        assert!(!changed);
        assert_eq!(
            backend
                .read_hkcu_scheme(OFFICIAL_HANDOFF_SCHEME)
                .unwrap()
                .open_command
                .as_deref(),
            Some(new_blm_cmd)
        );
        assert!(
            load_backup_store(&backup)
                .unwrap()
                .schemes
                .contains_key(OFFICIAL_HANDOFF_SCHEME)
        );
        let _ = std::fs::remove_dir_all(backup.parent().unwrap());
    }

    #[test]
    fn portable_moved_to_new_dir_still_restores_or_cleans_via_recorded_command() {
        let backend = MemoryRegistryBackend::default();
        let backup = temp_backup_file("portable-moved");
        let old_portable = Path::new(r"D:\OldPortable\booth-vault-toolhub.exe");
        let new_portable = Path::new(r"E:\NewPortable\booth-vault-toolhub.exe");

        // 场景 1：原无 HKCU 键，便携版注册后挪目录，新路径下仍可清理指向旧路径的悬空键。
        enable_scheme_with_backup(&backend, &backup, TOOL_SCHEME, old_portable).unwrap();
        assert!(disable_scheme_with_backup(&backend, &backup, TOOL_SCHEME, new_portable).unwrap());
        assert!(!backend.read_hkcu_scheme(TOOL_SCHEME).unwrap().existed);
        let store = load_backup_store(&backup).unwrap();
        assert!(!store.schemes.contains_key(TOOL_SCHEME));
        assert!(!store.written_commands.contains_key(TOOL_SCHEME));

        // 场景 2：原有 NSIS HKCU 键，便携版注册后挪目录，新路径下仍可精确恢复原 NSIS 键。
        let nsis = SchemeSnapshot {
            existed: true,
            root_default: Some("URL:com.boothvault.toolhub protocol".to_string()),
            url_protocol: Some(String::new()),
            default_icon_key_existed: true,
            default_icon: Some(r#""C:\NSIS\booth-vault-toolhub.exe",0"#.to_string()),
            command_key_existed: true,
            open_command: Some(r#""C:\NSIS\booth-vault-toolhub.exe" "%1""#.to_string()),
        };
        backend
            .hkcu
            .borrow_mut()
            .insert(TOOL_SCHEME.to_string(), nsis.clone());
        enable_scheme_with_backup(&backend, &backup, TOOL_SCHEME, old_portable).unwrap();
        assert!(disable_scheme_with_backup(&backend, &backup, TOOL_SCHEME, new_portable).unwrap());
        assert_eq!(backend.read_hkcu_scheme(TOOL_SCHEME).unwrap(), nsis);
        let _ = std::fs::remove_dir_all(backup.parent().unwrap());
    }

    #[test]
    fn macos_app_bundle_exe_detection() {
        assert!(is_macos_app_bundle_exe(Path::new(
            "/Applications/booth-vault-toolhub.app/Contents/MacOS/booth-vault-toolhub"
        )));
        assert!(!is_macos_app_bundle_exe(Path::new(
            "/Users/dev/repo/target/debug/booth-vault-toolhub"
        )));
        assert!(!is_macos_app_bundle_exe(Path::new(
            "/Applications/booth-vault-toolhub/Contents/MacOS/booth-vault-toolhub"
        )));
    }

    #[test]
    fn command_matches_handles_verbatim_prefix_and_case() {
        let exe = Path::new(r"\\?\C:\Program Files\booth-vault-toolhub\booth-vault-toolhub.exe");
        assert!(command_matches_exe(
            r#""c:\program files\booth-vault-toolhub\booth-vault-toolhub.exe" "%1""#,
            exe
        ));
        assert!(!command_matches_exe(
            r#""D:\Other\booth-vault-toolhub.exe" "%1""#,
            exe
        ));
    }

    #[test]
    fn portable_registration_preserves_and_restores_existing_nsis_hkcu_install() {
        let backend = MemoryRegistryBackend::default();
        let nsis_install = SchemeSnapshot {
            existed: true,
            root_default: Some("URL:com.boothvault.toolhub protocol".to_string()),
            url_protocol: Some(String::new()),
            default_icon_key_existed: true,
            default_icon: Some(
                r#""C:\Users\demo\AppData\Local\booth-vault-toolhub\booth-vault-toolhub.exe",0"#
                    .to_string(),
            ),
            command_key_existed: true,
            open_command: Some(
                r#""C:\Users\demo\AppData\Local\booth-vault-toolhub\booth-vault-toolhub.exe" "%1""#
                    .to_string(),
            ),
        };
        backend
            .hkcu
            .borrow_mut()
            .insert(TOOL_SCHEME.to_string(), nsis_install.clone());

        let backup = temp_backup_file("portable-restore-nsis");
        let portable_exe = Path::new(r"E:\USB\booth-vault-toolhub.exe");

        enable_scheme_with_backup(&backend, &backup, TOOL_SCHEME, portable_exe).unwrap();
        assert_eq!(
            backend
                .read_hkcu_scheme(TOOL_SCHEME)
                .unwrap()
                .open_command
                .as_deref(),
            Some(r#""E:\USB\booth-vault-toolhub.exe" "%1""#)
        );

        disable_scheme_with_backup(&backend, &backup, TOOL_SCHEME, portable_exe).unwrap();
        assert_eq!(backend.read_hkcu_scheme(TOOL_SCHEME).unwrap(), nsis_install);
        let _ = std::fs::remove_dir_all(backup.parent().unwrap());
    }

    #[test]
    fn disable_without_backup_file_only_cleans_self_owned_hkcu() {
        let backend = MemoryRegistryBackend::default();
        let backup = temp_backup_file("missing-backup");
        let our_exe = Path::new(r"D:\Portable\booth-vault-toolhub.exe");

        // Self-owned without backup file -> cleaned safely
        backend.hkcu.borrow_mut().insert(
            TOOL_SCHEME.to_string(),
            SchemeSnapshot {
                existed: true,
                open_command: Some(expected_command(our_exe)),
                ..SchemeSnapshot::default()
            },
        );
        disable_scheme_with_backup(&backend, &backup, TOOL_SCHEME, our_exe).unwrap();
        assert!(!backend.read_hkcu_scheme(TOOL_SCHEME).unwrap().existed);

        // Other-owned without backup file -> left untouched
        let other_cmd = r#""C:\Program Files\booth-vault-toolhub\booth-vault-toolhub.exe" "%1""#;
        backend.hkcu.borrow_mut().insert(
            TOOL_SCHEME.to_string(),
            SchemeSnapshot {
                existed: true,
                open_command: Some(other_cmd.to_string()),
                ..SchemeSnapshot::default()
            },
        );
        disable_scheme_with_backup(&backend, &backup, TOOL_SCHEME, our_exe).unwrap();
        assert_eq!(
            backend
                .read_hkcu_scheme(TOOL_SCHEME)
                .unwrap()
                .open_command
                .as_deref(),
            Some(other_cmd)
        );
    }
}
