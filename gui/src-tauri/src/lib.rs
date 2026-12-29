// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/

pub mod clipboard_monitor;
mod commands;
pub mod cover_proto;
pub mod deeplink;
pub mod extension_policy;
pub mod extension_server;
pub mod portable;
pub mod protocol_reg;
pub mod tray;

use commands::{
    TaskRegistry, audit, backfill_free, cancel_task, check_cookie, confirm_deeplink_download,
    dismiss_clipboard_toast, dismiss_deeplink, download, extract_archive_preview_image,
    extract_nested_archive_preview_image, fix_mismatch, get_clipboard_toast, get_disk_free_space,
    get_extension_policy_status, get_protocol_status, get_userscript_install_url,
    inspect_intake_paste, intake, intake_scan, list_item_files, list_library, load_app_config,
    mark_clipboard_self_copy, mismatch_audit, open_browser_extensions_page,
    open_extension_install_guide, organize, preview_archive_tree, preview_archives, preview_dir,
    preview_nested_archive_tree, read_archive_text_preview, read_item_file_preview,
    remove_extension_allowlist, repair_icons, save_app_config, search, set_app_icon,
    set_desktop_prefs, set_locale, set_official_protocol_takeover,
    set_portable_protocol_registration, start_extension_ping, take_pending_deeplinks,
    toast_open_in_app, toast_start_download, update_check, vault_cancel_job, vault_check,
    vault_compact, vault_daemon_status, vault_delete_list, vault_export_backup, vault_get_item,
    vault_import_backup, vault_job_status, vault_list_items, vault_list_lists, vault_migrate_batch,
    vault_set_overrides, vault_start_enrich, vault_stats, vault_suggest_completions,
    vault_upsert_list, version_audit, write_extension_allowlist,
};
use deeplink::{PendingDeeplinks, PendingPings};
use tauri::Manager;
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_window_state::StateFlags;
use tray::DesktopPrefsState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 顺序契约：`single-instance` 必须是第一个插件（早于 deep-link 及全部其余插件），
    // 确保二次实例在任何窗口/副作用初始化前移交参数并退出。
    let pending_pings = PendingPings::default();
    let builder = tauri::Builder::default()
        .manage(TaskRegistry::default())
        .manage(PendingDeeplinks::default())
        .manage(pending_pings.clone())
        .manage(extension_server::ExtensionLoopbackServer::new(
            pending_pings,
        ))
        .manage(DesktopPrefsState::default())
        .register_asynchronous_uri_scheme_protocol(
            cover_proto::COVER_SCHEME,
            cover_proto::handle_protocol,
        )
        .plugin(
            tauri_plugin_single_instance::Builder::new()
                .callback(|app, args, _cwd| {
                    deeplink::focus_main_window(app);
                    // `deep-link` feature 仅转发 tauri.conf.json 声明的协议；
                    // 此处统一扫 argv（跳 argv[0]）以承接 opt-in 的 booth-library-manager://，
                    // 同 URL 由短窗口指纹去重，不会重复触发。
                    deeplink::handle_incoming_argv(app, args.iter().skip(1));
                })
                .build(),
        )
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    StateFlags::SIZE
                        | StateFlags::POSITION
                        | StateFlags::MAXIMIZED
                        | StateFlags::FULLSCREEN,
                )
                .build(),
        );
    // 用 cfg 影子绑定而非 mut：mut 只有 macOS 分支用得上，Windows/Linux 上会撞 unused_mut。
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_plugin_liquid_glass::init());
    builder
        .invoke_handler(tauri::generate_handler![
            download,
            organize,
            search,
            audit,
            version_audit,
            backfill_free,
            list_library,
            preview_archives,
            preview_dir,
            mismatch_audit,
            fix_mismatch,
            intake_scan,
            intake,
            update_check,
            check_cookie,
            cancel_task,
            load_app_config,
            save_app_config,
            set_app_icon,
            take_pending_deeplinks,
            inspect_intake_paste,
            repair_icons,
            confirm_deeplink_download,
            dismiss_deeplink,
            get_protocol_status,
            set_official_protocol_takeover,
            set_portable_protocol_registration,
            get_extension_policy_status,
            write_extension_allowlist,
            remove_extension_allowlist,
            open_browser_extensions_page,
            get_userscript_install_url,
            open_extension_install_guide,
            start_extension_ping,
            get_disk_free_space,
            vault_daemon_status,
            vault_list_items,
            vault_get_item,
            vault_suggest_completions,
            vault_migrate_batch,
            vault_set_overrides,
            vault_list_lists,
            vault_upsert_list,
            vault_delete_list,
            vault_start_enrich,
            vault_job_status,
            vault_cancel_job,
            vault_stats,
            vault_check,
            vault_compact,
            vault_export_backup,
            vault_import_backup,
            list_item_files,
            preview_archive_tree,
            extract_archive_preview_image,
            preview_nested_archive_tree,
            extract_nested_archive_preview_image,
            read_archive_text_preview,
            read_item_file_preview,
            set_desktop_prefs,
            set_locale,
            mark_clipboard_self_copy,
            get_clipboard_toast,
            dismiss_clipboard_toast,
            toast_open_in_app,
            toast_start_download,
        ])
        .setup(|app| {
            // 仅主实例到达 setup：避免被 single-instance 拦截的二次实例重复写环境变量/LaunchAgent。
            #[cfg(windows)]
            register_location();
            #[cfg(target_os = "macos")]
            register_location_macos();

            // 运行中深链（含 Windows 二次实例转发与 macOS RunEvent::Opened）。
            let handle_for_open = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                let urls: Vec<String> = event.urls().into_iter().map(String::from).collect();
                deeplink::handle_incoming_urls(&handle_for_open, urls);
            });

            // 冷启动深链：Windows 直接扫 argv 统一承接自建协议与 opt-in 官方协议（避免与 get_current 重复喂入）；
            // macOS 通过 get_current() 承接冷启动前已触发的 RunEvent::Opened。
            #[cfg(windows)]
            deeplink::handle_incoming_argv(app.handle(), std::env::args().skip(1));
            #[cfg(not(windows))]
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                let raw: Vec<String> = urls.into_iter().map(String::from).collect();
                deeplink::handle_incoming_urls(app.handle(), raw);
            }

            // 启动预热：确保 daemon 已就绪并由 daemon 刷新库存索引（GUI 进程绝不直接写 library-index.json）。
            std::thread::spawn(|| {
                let config = engine::config::load_config();
                let Some(resolved) = engine::config::resolve_download_root(&config, None) else {
                    return;
                };
                if !resolved.path.is_dir() {
                    return;
                }
                if let Ok(mut client) = engine::daemon::DaemonClient::connect_or_spawn() {
                    let _ = client.refresh_library_cache(&resolved.path);
                }
            });
            if app.handle().get_webview_window("main").is_some() {
                return Ok(());
            }
            // 主窗口手建（config create:false）。
            // 便携模式：数据目录锚定 exe 目录内（data/webview），
            // 避免污染 %LOCALAPPDATA% 且跨机器可携带。
            let mut builder = tauri::WebviewWindowBuilder::from_config(
                app.handle(),
                &app.config().app.windows[0],
            )?;
            if let Some(data_dir) = portable::portable_webview_dir() {
                std::fs::create_dir_all(&data_dir).ok();
                builder = builder.data_directory(data_dir);
            }
            #[cfg(target_os = "macos")]
            {
                // Overlay + decorations:true 才会画出系统红黄绿；false 只留空位。
                builder = builder
                    .decorations(true)
                    .hidden_title(true)
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .transparent(true)
                    // y 不等于「距窗顶多少 pt」：实测带约 9.4pt 偏移（y=12 时灯顶只到 2.6pt，
                    // y=4 直接跑出窗外）。22 是按斜率 1 拟合出的值，灯心正好压在 36pt 标题栏中线。
                    .traffic_light_position(tauri::LogicalPosition::new(14.0, 22.0));
            }
            let window = builder.build()?;
            #[cfg(target_os = "macos")]
            {
                use tauri_plugin_liquid_glass::{
                    GlassMaterialVariant, LiquidGlassConfig, LiquidGlassExt,
                };
                // macOS 26：NSGlassEffectView；更旧系统回落 NSVisualEffectView。
                if let Err(e) = app.handle().liquid_glass().set_effect(
                    &window,
                    LiquidGlassConfig {
                        enabled: true,
                        corner_radius: 10.0,
                        tint_color: None,
                        variant: GlassMaterialVariant::Regular,
                    },
                ) {
                    eprintln!("liquid glass: {e}");
                }
            }
            let _ = window;
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let hide_to_tray = window
                    .try_state::<DesktopPrefsState>()
                    .is_some_and(|prefs| prefs.should_close_to_tray());
                if hide_to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                    return;
                }
                tray::perform_clean_exit(window.app_handle());
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

/// 自注册位置：把当前 exe 目录写入用户级环境变量 BOOTHVAULT_TOOLHUB。
/// 便携版无安装器记录安装位置，靠 GUI 主实例首次运行自报，agent 读该变量确定性发现工具目录。
/// 契约：值缺失或与当前目录不同才写；写入后广播 WM_SETTINGCHANGE；失败静默，不阻塞启动。
#[cfg(windows)]
fn register_location() {
    use windows::Win32::Foundation::{LPARAM, WPARAM};
    use windows::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE, REG_SZ, RRF_RT_REG_SZ, RegCloseKey, RegGetValueW,
        RegOpenKeyExW, RegSetValueExW,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        HWND_BROADCAST, SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_SETTINGCHANGE,
    };
    use windows::core::PCWSTR;

    const VAR: &str = "BOOTHVAULT_TOOLHUB";
    const KEY: &str = "Environment";

    fn wide(s: &str) -> Vec<u16> {
        let mut v: Vec<u16> = s.encode_utf16().collect();
        v.push(0);
        v
    }
    fn norm(v: &str) -> &str {
        v.trim_end_matches(['\\', '/'])
    }

    let Ok(exe_path) = std::env::current_exe() else {
        return;
    };
    let Some(dir) = exe_path.parent() else { return };
    let current = dir.to_string_lossy().into_owned();

    let var_wide = wide(VAR);
    let key_wide = wide(KEY);
    let var_pw = PCWSTR(var_wide.as_ptr());
    let key_pw = PCWSTR(key_wide.as_ptr());

    unsafe {
        let mut size = 0u32;
        let existing = if RegGetValueW(
            HKEY_CURRENT_USER,
            key_pw,
            var_pw,
            RRF_RT_REG_SZ,
            None,
            None,
            Some(&mut size),
        )
        .0 == 0
        {
            let mut buf = vec![0u16; (size as usize).div_ceil(2)];
            let mut value_type = REG_SZ;
            let mut size2 = size;
            if RegGetValueW(
                HKEY_CURRENT_USER,
                key_pw,
                var_pw,
                RRF_RT_REG_SZ,
                Some(&mut value_type),
                Some(buf.as_mut_ptr().cast()),
                Some(&mut size2),
            )
            .0 == 0
            {
                String::from_utf16_lossy(&buf)
                    .trim_end_matches('\0')
                    .to_owned()
            } else {
                String::new()
            }
        } else {
            String::new()
        };

        if norm(&existing) == norm(&current) {
            return;
        }

        let mut hkey = HKEY::default();
        if RegOpenKeyExW(HKEY_CURRENT_USER, key_pw, None, KEY_SET_VALUE, &mut hkey).0 != 0 {
            return;
        }
        let data = wide(&current);
        let bytes = std::slice::from_raw_parts(data.as_ptr().cast::<u8>(), data.len() * 2);
        let rc = RegSetValueExW(hkey, var_pw, None, REG_SZ, Some(bytes));
        let _ = RegCloseKey(hkey);
        if rc.0 != 0 {
            return;
        }

        let msg_wide = wide(KEY);
        SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            WPARAM(0),
            LPARAM(msg_wide.as_ptr() as isize),
            SMTO_ABORTIFHUNG,
            100,
            None,
        );
    }
}

/// 自注册位置：写入用户环境变量 BOOTHVAULT_TOOLHUB，并落一份 LaunchAgent 以便登录后仍在。
#[cfg(target_os = "macos")]
fn register_location_macos() {
    const VAR: &str = "BOOTHVAULT_TOOLHUB";
    let Ok(exe_path) = std::env::current_exe() else {
        return;
    };
    let Some(dir) = exe_path.parent() else {
        return;
    };
    let current = dir.to_string_lossy().replace('\\', "/");
    let current = current.trim_end_matches('/').to_string();

    let _ = std::process::Command::new("launchctl")
        .args(["setenv", VAR, &current])
        .status();

    let Some(home) = std::env::var_os("HOME").map(std::path::PathBuf::from) else {
        return;
    };
    let agents = home.join("Library/LaunchAgents");
    let _ = std::fs::create_dir_all(&agents);
    let plist = agents.join("com.boothvault.toolhub.env.plist");
    let xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.boothvault.toolhub.env</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/launchctl</string>
    <string>setenv</string>
    <string>{VAR}</string>
    <string>{current}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
"#
    );
    if std::fs::write(&plist, xml).is_ok() {
        let _ = std::process::Command::new("launchctl")
            .args(["load", "-w"])
            .arg(&plist)
            .status();
    }
}
