//! Tauri command 层：download / organize / search / audit 的 GUI 接口。
//!
//! engine 使用 blocking reqwest，GUI 为 async —— 用 `spawn_blocking` 包裹。
//! 进度通过 `tauri::ipc::Channel` 流式推送（官方推荐，有序低延迟）。
//! 取消：managed state 维护 `Arc<AtomicBool>` 取消标志，长任务内协作式检查。

use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State};

use engine::config::{
    AppConfig, GuiSettings, apply_gui_settings, default_rate_limit_secs, gui_settings_from_config,
    load_config, resolve_cookie, save_user_config,
};
use engine::download_input::{DownloadRequest, resolve_or_message};
use engine::session::make_session;

/// 全局任务取消状态：`task_id -> cancel_flag`。
#[derive(Clone, Default)]
pub struct TaskRegistry(pub Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>);

impl TaskRegistry {
    pub fn cancel_all(&self) {
        for flag in registry_lock(&self.0).values() {
            flag.store(true, Ordering::Release);
        }
    }

    pub fn active_count(&self) -> usize {
        registry_lock(&self.0).len()
    }
}

/// 进度事件（前端 Channel 载荷）。
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ProgressEvent {
    /// 队列级：任务开始。
    TaskStarted { total: usize },
    /// 单项完成（id + 结果状态）。
    #[allow(dead_code)] // organize/search 命令使用
    ItemDone {
        id: String,
        message: String,
        status: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        path: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        price: Option<i64>,
    },
    /// 检索候选（dry-run / 预览与正式选优同一套 score_and_pick）。
    Candidates {
        source: String,
        candidates: Vec<SearchCandidate>,
        picked: Option<String>,
        ambiguous: bool,
    },
    /// 进度推进（done/total）。
    Progress { done: usize, total: usize },
    /// 单文件流式字节进度（已节流）。
    ByteProgress {
        #[serde(skip_serializing_if = "Option::is_none")]
        filename: Option<String>,
        downloaded: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        total: Option<u64>,
    },
    /// 单项失败。
    ItemError { id: String, message: String },
    /// 任务完成（含统计；`updateable` 供版本巡检类命令承载「可更新数」，其余命令为 0）。
    Finished {
        done: usize,
        failed: usize,
        #[serde(default)]
        updateable: usize,
    },
    /// 文本日志（用于 scan/fix 等详细输出）。
    #[allow(dead_code)] // audit 命令使用
    Log { line: String },
    /// 任务被取消。
    Cancelled,
}

#[derive(Clone, Debug, Serialize)]
pub struct SearchCandidate {
    pub id: String,
    pub name: String,
    pub price: i64,
}

/// 解析下载根目录：参数 > 配置 > 缺省目录。
fn resolve_root(
    config: &AppConfig,
    arg: Option<&str>,
) -> Result<engine::config::ResolvedRoot, String> {
    engine::config::resolve_download_root_str(config, arg).ok_or_else(|| {
        engine::i18n::pick(
            "未指定输出目录（设置页配置或传参）",
            "出力先フォルダが指定されていません（設定画面で指定してください）",
            "No output folder specified (configure it in Settings or pass a path)",
        )
        .to_string()
    })
}

/// 注册任务，返回 (task_id, cancel_flag)。
fn register_task(registry: &State<'_, TaskRegistry>) -> (String, Arc<AtomicBool>) {
    let task_id = uuid();
    let flag = Arc::new(AtomicBool::new(false));
    registry_lock(&registry.0).insert(task_id.clone(), flag.clone());
    (task_id, flag)
}

fn registry_lock(
    map: &Mutex<HashMap<String, Arc<AtomicBool>>>,
) -> MutexGuard<'_, HashMap<String, Arc<AtomicBool>>> {
    map.lock().unwrap_or_else(PoisonError::into_inner)
}

fn cancelled(flag: &AtomicBool) -> bool {
    flag.load(Ordering::Acquire)
}

/// 简单 task id（时间戳 + 随机后缀）。
fn uuid() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("task-{now}")
}

/// 取消任务。
#[tauri::command]
pub fn cancel_task(registry: State<'_, TaskRegistry>, task_id: String) -> bool {
    let guard = registry_lock(&registry.0);
    if let Some(flag) = guard.get(&task_id) {
        flag.store(true, Ordering::Release);
        true
    } else {
        false
    }
}

struct JobGuard {
    map: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    tid: String,
    on_event: Channel<ProgressEvent>,
    done: bool,
}

impl Drop for JobGuard {
    fn drop(&mut self) {
        registry_lock(&self.map).remove(&self.tid);
        if !self.done {
            let _ = self.on_event.send(ProgressEvent::ItemError {
                id: String::new(),
                message: engine::i18n::pick(
                    "任务异常终止",
                    "タスクが異常終了しました",
                    "Task terminated unexpectedly",
                )
                .to_string(),
            });
            let _ = self.on_event.send(ProgressEvent::Finished {
                done: 0,
                failed: 1,
                updateable: 0,
            });
        }
    }
}

fn spawn_job<F>(
    registry: &State<'_, TaskRegistry>,
    on_event: Channel<ProgressEvent>,
    job: F,
) -> String
where
    F: FnOnce(Arc<AtomicBool>) + Send + 'static,
{
    let (task_id, flag) = register_task(registry);
    let map = registry.0.clone();
    let tid = task_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = JobGuard {
            map,
            tid,
            on_event,
            done: false,
        };
        guard.done = catch_unwind(AssertUnwindSafe(|| job(flag))).is_ok();
    });
    task_id
}

#[tauri::command]
pub fn load_app_config() -> GuiSettings {
    gui_settings_from_config(&load_config())
}

#[tauri::command]
pub fn save_app_config(
    booth_root: String,
    proxy: bool,
    proxy_url: String,
    cookie: String,
    keep_failed_downloads: bool,
    desc_word_bonus: i32,
    desc_max_words: usize,
) -> Result<(), String> {
    let mut cfg = load_config();
    apply_gui_settings(
        &mut cfg,
        &GuiSettings {
            booth_root,
            default_booth_root: String::new(),
            proxy,
            proxy_url,
            cookie,
            keep_failed_downloads,
            desc_word_bonus,
            desc_max_words,
        },
    );
    save_user_config(&cfg)
}

/// 下载输入预检：解析错误必须在 spawn_job 之前以 Err 返回。
/// 不能把解析失败发成 ProgressEvent::ItemError —— retryFailed 会把其中的 id 当商品 ID 重试。
fn preflight_download(items: &[String], shop: Option<&str>) -> Result<DownloadRequest, String> {
    resolve_or_message(items, shop)
}

/// download：下载免费商品（散链/店铺）。立刻返回 task_id。
#[allow(clippy::too_many_arguments)] // Tauri command 参数由前端 invoke 传入
#[tauri::command]
pub fn download(
    registry: State<'_, TaskRegistry>,
    items: Vec<String>,
    shop: Option<String>,
    out: Option<String>,
    limit: Option<usize>,
    dry_run: bool,
    cookie: Option<String>,
    on_event: Channel<ProgressEvent>,
) -> Result<String, String> {
    let config = load_config();
    let out_root = resolve_root(&config, out.as_deref())?.path;
    let request = preflight_download(&items, shop.as_deref())?;
    let cookie = resolve_cookie(cookie.as_deref(), &config);
    let client = make_session(&config, cookie.as_deref());
    let rate_limit = config
        .rate_limit_secs
        .unwrap_or_else(default_rate_limit_secs);
    let keep_failed = engine::config::keep_failed_downloads(&config);
    let limit = limit.unwrap_or(0);
    let ids = request.item_ids;
    let deeplinks = request.deeplinks;
    let shop_id = request.shop;

    Ok(spawn_job(&registry, on_event.clone(), move |flag| {
        let mut ids = ids;
        if let Some(sub) = shop_id {
            if cancelled(&flag) {
                let _ = on_event.send(ProgressEvent::Cancelled);
                return;
            }
            match engine::search::crawl_item_ids(&client, &sub, rate_limit) {
                Ok(found) => {
                    for id in found {
                        if !ids.contains(&id) {
                            ids.push(id);
                        }
                    }
                }
                Err(e) => {
                    let _ = on_event.send(ProgressEvent::ItemError {
                        id: sub,
                        message: match engine::i18n::current_locale() {
                            engine::i18n::Locale::ZhCn => format!("店铺翻页失败: {e}"),
                            engine::i18n::Locale::Ja => {
                                format!("ショップ一覧の取得に失敗しました: {e}")
                            }
                            engine::i18n::Locale::En => format!("Failed to fetch shop pages: {e}"),
                        },
                    });
                    let _ = on_event.send(ProgressEvent::Finished {
                        done: 0,
                        failed: 1,
                        updateable: 0,
                    });
                    return;
                }
            }
        }
        let total = ids.len() + deeplinks.len();
        let _ = on_event.send(ProgressEvent::TaskStarted { total });
        let mut d = 0usize;
        let mut f = 0usize;
        let mut processed = 0usize;
        let mut cancelled_now = false;
        for item_id in ids {
            if cancelled(&flag) {
                cancelled_now = true;
                break;
            }
            if limit > 0 && d >= limit {
                break;
            }
            match download_one(
                &client,
                &out_root,
                &item_id,
                dry_run,
                rate_limit,
                keep_failed,
                &flag,
                |fname, p| {
                    let _ = on_event.send(ProgressEvent::ByteProgress {
                        filename: Some(fname.to_string()),
                        downloaded: p.downloaded,
                        total: p.total,
                    });
                },
            ) {
                Ok(res) if !res.has_free => {
                    let _ = on_event.send(ProgressEvent::ItemDone {
                        id: item_id.clone(),
                        message: engine::i18n::pick(
                            "无免费文件",
                            "無料ファイルなし",
                            "No free files",
                        )
                        .to_string(),
                        status: "warn".to_string(),
                        path: None,
                        price: None,
                    });
                }
                Ok(res) if res.all_skipped => {
                    d += 1;
                    let _ = on_event.send(ProgressEvent::ItemDone {
                        id: item_id.clone(),
                        message: engine::i18n::pick(
                            "已存在跳过",
                            "既存のためスキップ",
                            "Already exists, skipped",
                        )
                        .to_string(),
                        status: "exists".to_string(),
                        path: Some(res.folder.display().to_string()),
                        price: None,
                    });
                }
                Ok(res) => {
                    d += 1;
                    let _ = on_event.send(ProgressEvent::ItemDone {
                        id: item_id.clone(),
                        message: engine::i18n::pick("已下载", "ダウンロード済み", "Downloaded")
                            .to_string(),
                        status: "ok".to_string(),
                        path: Some(res.folder.display().to_string()),
                        price: None,
                    });
                }
                Err(engine::download::DownloadError::Cancelled) => {
                    cancelled_now = true;
                    break;
                }
                Err(engine::download::DownloadError::Failed(e)) => {
                    f += 1;
                    let _ = on_event.send(ProgressEvent::ItemError {
                        id: item_id.clone(),
                        message: e,
                    });
                }
            }
            processed += 1;
            let _ = on_event.send(ProgressEvent::Progress {
                done: processed,
                total,
            });
        }
        let dl_opts = engine::deeplink::DeeplinkDownloadOptions {
            out_root: &out_root,
            dry_run,
            rate_limit,
            keep_failed,
        };
        for dl in deeplinks {
            if cancelled_now || cancelled(&flag) {
                cancelled_now = true;
                break;
            }
            if limit > 0 && d >= limit {
                break;
            }
            match engine::deeplink::download_deeplink_with_progress(
                &config,
                cookie.as_deref(),
                &dl,
                &dl_opts,
                icon_fn,
                &flag,
                |fname, p| {
                    let _ = on_event.send(ProgressEvent::ByteProgress {
                        filename: Some(fname.to_string()),
                        downloaded: p.downloaded,
                        total: p.total,
                    });
                },
            ) {
                Ok(outcome) => {
                    d += 1;
                    let (msg, status) = if outcome.dry_run {
                        (format!("[dry-run] {}", outcome.filename), "ok")
                    } else if outcome.skipped {
                        (format!("{}（已存在跳过）", outcome.filename), "exists")
                    } else {
                        (outcome.filename, "ok")
                    };
                    let _ = on_event.send(ProgressEvent::ItemDone {
                        id: outcome.item_id.unwrap_or_else(|| dl.label.clone()),
                        message: msg,
                        status: status.to_string(),
                        path: Some(outcome.target_dir.display().to_string()),
                        price: None,
                    });
                }
                Err(engine::deeplink::DeeplinkError::Cancelled) => {
                    cancelled_now = true;
                    break;
                }
                Err(e) => {
                    f += 1;
                    let _ = on_event.send(ProgressEvent::ItemError {
                        id: dl.label.clone(),
                        message: e.user_message(),
                    });
                }
            }
            processed += 1;
            let _ = on_event.send(ProgressEvent::Progress {
                done: processed,
                total,
            });
        }
        if cancelled_now {
            let _ = on_event.send(ProgressEvent::Cancelled);
        } else {
            let _ = on_event.send(ProgressEvent::Finished {
                done: d,
                failed: f,
                updateable: 0,
            });
        }
    }))
}

struct DownloadOneResult {
    folder: std::path::PathBuf,
    has_free: bool,
    all_skipped: bool,
}

/// 单个商品下载（spawn_blocking 内执行）。
#[allow(clippy::too_many_arguments)]
fn download_one(
    client: &reqwest::blocking::Client,
    out_root: &std::path::Path,
    item_id: &str,
    dry_run: bool,
    rate_limit: f64,
    keep_failed: bool,
    cancel: &AtomicBool,
    mut on_byte: impl FnMut(&str, engine::download::TransferProgress),
) -> Result<DownloadOneResult, engine::download::DownloadError> {
    if cancelled(cancel) {
        return Err(engine::download::DownloadError::Cancelled);
    }
    let item = engine::fetch::fetch_item(client, item_id)
        .map_err(|e| engine::download::DownloadError::Failed(format!("获取商品元数据失败: {e}")))?;
    let files = engine::fetch::free_downloads(&item);
    if files.is_empty() {
        return Ok(DownloadOneResult {
            folder: std::path::PathBuf::new(),
            has_free: false,
            all_skipped: false,
        });
    }
    let folder = engine::organize::target_folder(out_root, &item, item_id);
    if dry_run {
        return Ok(DownloadOneResult {
            folder,
            has_free: true,
            all_skipped: false,
        });
    }
    std::fs::create_dir_all(&folder)
        .map_err(|e| engine::download::DownloadError::Failed(format!("建目录失败: {e}")))?;
    engine::organize::write_booth_txt(&folder, &item);
    let mut all_skipped = true;
    for (url, fname) in files {
        if cancelled(cancel) {
            return Err(engine::download::DownloadError::Cancelled);
        }
        let safe_name = engine::clean::sanitize(&fname, 120);
        let dest = folder.join(&safe_name);
        // 幂等：已存在且有效则跳过（判定与整理链共用同一实现，含完整性校验）。
        if engine::organize::is_locally_valid(&dest) {
            continue;
        }
        all_skipped = false;
        let dl_opts = engine::download::DownloadOptions {
            check_html: true,
            rate_limit: 0.0,
            keep_failed,
        };
        engine::download::download_with_progress(client, &url, &dest, dl_opts, cancel, &mut |p| {
            on_byte(&safe_name, p);
        })
        .map_err(|e| match e {
            engine::download::DownloadError::Cancelled => e,
            engine::download::DownloadError::Failed(msg) => {
                engine::download::DownloadError::Failed(format!(
                    "下载失败 {fname}: {}",
                    engine::download::with_cookie_hint(msg)
                ))
            }
        })?;
    }
    if cancelled(cancel) {
        return Err(engine::download::DownloadError::Cancelled);
    }
    let thumb = engine::fetch::thumb_from_json(&item);
    let cover = folder.join("cover.jpg");
    if !thumb.is_empty()
        && !cover.exists()
        && let Err(e) = engine::cover::download_cover(client, &thumb, &folder)
    {
        let _ = e;
    }
    apply_icon(&cover, &folder);
    if !all_skipped {
        engine::download::sleep_rate_limit(rate_limit);
    }
    Ok(DownloadOneResult {
        folder,
        has_free: true,
        all_skipped,
    })
}

/// 图标注入（Windows / macOS 走 engine 默认实现）。
fn apply_icon(cover: &std::path::Path, folder: &std::path::Path) {
    if cover.is_file() {
        let _ = engine::organize::default_icon_fn(cover, folder);
    }
}

/// 图标注入（返回 Result，供 organize 编排）。
fn icon_fn(cover: &std::path::Path, folder: &std::path::Path) -> Result<(), String> {
    engine::organize::default_icon_fn(cover, folder)
}

/// organize：按 ID 整理本地压缩包。立刻返回 task_id。
#[tauri::command]
pub fn organize(
    registry: State<'_, TaskRegistry>,
    archives: Vec<String>,
    out: Option<String>,
    force_id: Option<String>,
    dry_run: bool,
    cookie: Option<String>,
    on_event: Channel<ProgressEvent>,
) -> Result<String, String> {
    let config = load_config();
    let out_root = resolve_root(&config, out.as_deref())?.path;
    let cookie = resolve_cookie(cookie.as_deref(), &config);
    let client = make_session(&config, cookie.as_deref());
    let total = archives.len();

    Ok(spawn_job(&registry, on_event.clone(), move |flag| {
        let _ = on_event.send(ProgressEvent::TaskStarted { total });
        let mut ok = 0usize;
        let mut failed = 0usize;
        let mut cancelled_now = false;
        for path_str in archives {
            if cancelled(&flag) {
                cancelled_now = true;
                break;
            }
            let path = std::path::PathBuf::from(&path_str);
            let item_id = match force_id.as_deref().filter(|s| !s.is_empty()) {
                Some(id) => id.to_string(),
                None => {
                    let stem = path
                        .file_stem()
                        .map(|s| s.to_string_lossy().to_string())
                        .unwrap_or_default();
                    engine::id::extract_id(&stem)
                }
            };
            if item_id.is_empty() {
                failed += 1;
                let _ = on_event.send(ProgressEvent::ItemError {
                    id: path_str.clone(),
                    message: engine::i18n::pick(
                        "文件名中未找到 7 位数字 BOOTH ID",
                        "ファイル名に 7 桁の BOOTH ID が見つかりません",
                        "No 7-digit BOOTH ID found in filename",
                    )
                    .to_string(),
                });
                continue;
            }
            let opts = engine::organize::OrganizeOptions {
                out_root: &out_root,
                dry_run,
                cookie: cookie.as_deref(),
                keep_failed_downloads: engine::config::keep_failed_downloads(&config),
            };
            let outcome =
                engine::organize::organize_archive(&client, &path, &item_id, &opts, icon_fn);
            if outcome.ok {
                ok += 1;
                let status_str = match outcome.status {
                    engine::organize::OrganizeStatus::Exists => "exists",
                    engine::organize::OrganizeStatus::Mismatch => "mismatch",
                    _ => "ok",
                };
                let _ = on_event.send(ProgressEvent::ItemDone {
                    id: item_id,
                    message: outcome.target_dir.display().to_string(),
                    status: status_str.to_string(),
                    path: Some(path_str.clone()),
                    price: None,
                });
            } else {
                failed += 1;
                let _ = on_event.send(ProgressEvent::ItemError {
                    id: path_str,
                    message: outcome.message,
                });
            }
            let _ = on_event.send(ProgressEvent::Progress {
                done: ok + failed,
                total,
            });
        }
        if cancelled_now {
            let _ = on_event.send(ProgressEvent::Cancelled);
        } else {
            let _ = on_event.send(ProgressEvent::Finished {
                done: ok,
                failed,
                updateable: 0,
            });
        }
    }))
}

/// search：按名搜索并整理本地文件。立刻返回 task_id。
///
/// 输入允许混入文件夹：此处先递归展开为其中的普通文件，
/// 使「拖入文件夹 → 逐文件检索」而非仅按文件夹名搜一次。
fn expand_directories(files: &[String]) -> Vec<String> {
    fn walk(dir: &std::path::Path, out: &mut Vec<String>) {
        let Ok(rd) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in rd.filter_map(Result::ok) {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let path = entry.path();
            if ft.is_dir() {
                walk(&path, out);
            } else if entry.file_name() != "desktop.ini"
                && entry.file_name() != "Thumbs.db"
                && entry.file_name() != ".DS_Store"
            {
                out.push(path.to_string_lossy().into_owned());
            }
        }
    }
    let mut out = Vec::new();
    for f in files {
        let p = std::path::Path::new(f);
        if p.is_dir() {
            walk(p, &mut out);
        } else {
            out.push(f.clone());
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn search(
    registry: State<'_, TaskRegistry>,
    files: Vec<String>,
    base_dir: Option<String>,
    dry_run: bool,
    force_id: Option<String>,
    force_ids: Option<Vec<String>>,
    cookie: Option<String>,
    on_event: Channel<ProgressEvent>,
) -> Result<String, String> {
    let config = load_config();
    let base = resolve_root(&config, base_dir.as_deref())?.path;
    let cookie = resolve_cookie(cookie.as_deref(), &config);
    let client = make_session(&config, cookie.as_deref());
    let keep_failed = engine::config::keep_failed_downloads(&config);
    let desc = engine::config::desc_weight(None, None, &config)?;
    let files = expand_directories(&files);
    let total = files.len();

    Ok(spawn_job(&registry, on_event.clone(), move |flag| {
        let _ = on_event.send(ProgressEvent::TaskStarted { total });
        let mut matched = 0usize;
        let mut failed = 0usize;
        let mut cancelled_now = false;
        for (i, path_str) in files.iter().enumerate() {
            if cancelled(&flag) {
                cancelled_now = true;
                break;
            }
            let path = std::path::Path::new(path_str);
            let file_force = force_ids
                .as_ref()
                .filter(|ids| ids.len() == files.len())
                .and_then(|ids| ids.get(i))
                .map(String::as_str)
                .filter(|s| !s.is_empty())
                .or_else(|| force_id.as_deref().filter(|s| !s.is_empty()));
            if dry_run {
                match pick_search_match(&client, path, desc) {
                    Ok(pick) => {
                        let picked_id = pick.picked.as_ref().map(|p| p.id.clone());
                        let _ = on_event.send(ProgressEvent::Candidates {
                            source: path_str.clone(),
                            candidates: pick.candidates,
                            picked: picked_id,
                            ambiguous: pick.ambiguous,
                        });
                        if let Some(p) = pick.picked {
                            matched += 1;
                            let _ = on_event.send(ProgressEvent::ItemDone {
                                id: p.id,
                                message: p.name,
                                status: if pick.ambiguous {
                                    "ambiguous".to_string()
                                } else {
                                    "ok".to_string()
                                },
                                path: Some(path_str.clone()),
                                price: Some(p.price),
                            });
                        } else {
                            failed += 1;
                            let _ = on_event.send(ProgressEvent::ItemError {
                                id: path_str.clone(),
                                message: engine::i18n::pick(
                                    "未找到匹配商品",
                                    "一致する商品が見つかりません",
                                    "No matching item found",
                                )
                                .to_string(),
                            });
                        }
                    }
                    Err(e) => {
                        failed += 1;
                        let _ = on_event.send(ProgressEvent::ItemError {
                            id: path_str.clone(),
                            message: e,
                        });
                    }
                }
            } else {
                match process_search_file(
                    &client,
                    path,
                    &base,
                    file_force,
                    cookie.as_deref(),
                    keep_failed,
                    desc,
                ) {
                    Ok(Some(id)) => {
                        matched += 1;
                        let _ = on_event.send(ProgressEvent::ItemDone {
                            id,
                            message: path_str.clone(),
                            status: "ok".to_string(),
                            path: Some(path_str.clone()),
                            price: None,
                        });
                    }
                    Ok(None) => {
                        failed += 1;
                        let _ = on_event.send(ProgressEvent::ItemError {
                            id: path_str.clone(),
                            message: "未找到匹配商品".to_string(),
                        });
                    }
                    Err(e) => {
                        failed += 1;
                        let _ = on_event.send(ProgressEvent::ItemError {
                            id: path_str.clone(),
                            message: e,
                        });
                    }
                }
            }
            let _ = on_event.send(ProgressEvent::Progress {
                done: matched + failed,
                total,
            });
        }
        if cancelled_now {
            let _ = on_event.send(ProgressEvent::Cancelled);
        } else {
            let _ = on_event.send(ProgressEvent::Finished {
                done: matched,
                failed,
                updateable: 0,
            });
        }
    }))
}

struct SearchPick {
    candidates: Vec<SearchCandidate>,
    picked: Option<engine::score::Item>,
    ambiguous: bool,
}

fn pick_search_match(
    client: &reqwest::blocking::Client,
    path: &std::path::Path,
    desc: engine::score::DescWeight,
) -> Result<SearchPick, String> {
    let fname = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let queries = engine::clean::sanitize_query(&fname);
    let names = engine::unitypackage::names_for_score(path);

    // 命中判定与 CLI/MCP **共用 engine 实现**：此处此前只判 `is_some()`、
    // 无名称命中与歧义校验、无同义词轮与 kana 变体轮，三端行为不一致。
    let outcome = engine::search::resolve_by_name(
        client,
        &queries,
        names.as_deref(),
        engine::kana::MAX_VARIANTS,
        engine::synonyms::MAX_SYNONYMS,
        |id| canonical_info(client, id),
        desc,
    );

    // 候选列表供界面展示：取「最后尝试的那个检索词」的结果即可，
    // 不再重复完整评分链（那是命中判定的职责）。
    let mut last: Vec<SearchCandidate> = Vec::new();
    if let Some(q) = outcome.tried.last()
        && let Ok(results) = engine::search::search_booth(client, q)
    {
        last = results
            .iter()
            .map(|r| SearchCandidate {
                id: r.id.clone(),
                name: r.name.clone(),
                price: r.price,
            })
            .collect();
    }
    Ok(SearchPick {
        candidates: last,
        picked: outcome.hit.map(|h| h.item),
        ambiguous: false,
    })
}

fn process_search_file(
    client: &reqwest::blocking::Client,
    path: &std::path::Path,
    base: &std::path::Path,
    force_id: Option<&str>,
    cookie: Option<&str>,
    keep_failed: bool,
    desc: engine::score::DescWeight,
) -> Result<Option<String>, String> {
    let item = if let Some(id) = force_id.filter(|s| !s.is_empty()) {
        engine::fetch::fetch_item(client, id).map_err(|e| format!("指定 ID {id} 获取失败: {e}"))?
    } else {
        match pick_search_match(client, path, desc)?.picked {
            Some(it) => engine::fetch::fetch_item(client, &it.id)
                .map_err(|e| format!("获取元数据失败: {e}"))?,
            None => return Ok(None),
        }
    };
    let opts = engine::organize::OrganizeOptions {
        out_root: base,
        dry_run: false,
        cookie,
        keep_failed_downloads: keep_failed,
    };
    let outcome = engine::organize::organize_archive(client, path, &item.id, &opts, icon_fn);
    if !outcome.ok {
        return Err(outcome.message);
    }
    Ok(Some(item.id))
}

/// 规范名 + 说明文（评分依赖注入；两者同源，见 `engine::search::CanonInfo`）。
///
/// 与 CLI/MCP 同构：取不到返回 `None`。压成空串会让「规范名命中 +100」静默失效，
/// 并让同名判定退化成 `"" == ""`（不同商品被判成同名）。
fn canonical_info(
    client: &reqwest::blocking::Client,
    id: &str,
) -> Option<engine::search::CanonInfo> {
    engine::fetch::fetch_item(client, id)
        .map(|i| engine::search::CanonInfo {
            name: i.name,
            description: i.description,
        })
        .ok()
}

/// audit：全库文件夹图标三件套巡检（递归扫描 ID 目录）。立刻返回 task_id。
#[tauri::command]
pub fn audit(
    registry: State<'_, TaskRegistry>,
    base: Option<String>,
    dry_run: bool,
    no_fix: bool,
    on_event: Channel<ProgressEvent>,
) -> Result<String, String> {
    let config = load_config();
    let resolved = resolve_root(&config, base.as_deref())?;
    let base_path = resolved.path;
    if !base_path.is_dir() {
        if resolved.source == engine::config::RootSource::Default {
            return Ok(spawn_job(&registry, on_event.clone(), move |_flag| {
                let _ = on_event.send(ProgressEvent::TaskStarted { total: 0 });
                let _ = on_event.send(ProgressEvent::Log {
                    line: "共 0 件，0 件缺失三件套".to_string(),
                });
                let _ = on_event.send(ProgressEvent::Finished {
                    done: 0,
                    failed: 0,
                    updateable: 0,
                });
            }));
        }
        return Err(format!("FATAL: {} 不存在", base_path.display()));
    }

    Ok(spawn_job(&registry, on_event.clone(), move |flag| {
        let dirs = engine::audit::scan_library(&base_path);
        let total = dirs.len();
        let _ = on_event.send(ProgressEvent::TaskStarted { total });
        let mut missing = 0usize;
        let mut cancelled_now = false;
        for d in &dirs {
            if cancelled(&flag) {
                cancelled_now = true;
                break;
            }
            if !d.missing.is_empty() {
                missing += 1;
                if !dry_run && !no_fix {
                    let cover = d.path.join(engine::audit::COVER_FILENAME);
                    if cover.is_file()
                        && let Err(e) = icon_fn(&cover, &d.path)
                    {
                        let _ = on_event.send(ProgressEvent::Log {
                            line: format!("修复失败 {}: {e}", d.path.display()),
                        });
                    }
                }
            }
            let _ = on_event.send(ProgressEvent::ItemDone {
                id: d.id.clone(),
                message: format!(
                    "{} · {}",
                    d.name,
                    if d.missing.is_empty() {
                        "[完整]".to_string()
                    } else {
                        format!("[缺{}]", d.missing.join("/"))
                    }
                ),
                status: if d.missing.is_empty() {
                    "ok".to_string()
                } else {
                    "warn".to_string()
                },
                path: Some(d.path.display().to_string()),
                price: None,
            });
        }
        if cancelled_now {
            let _ = on_event.send(ProgressEvent::Cancelled);
            return;
        }
        let _ = on_event.send(ProgressEvent::Log {
            line: format!("共 {total} 件，{missing} 件缺失三件套"),
        });
        let _ = on_event.send(ProgressEvent::Finished {
            done: total,
            failed: missing,
            updateable: 0,
        });
    }))
}

/// version_audit：联网比对远程免费文件名版本，报告可补全/可更新的商品。
#[tauri::command]
pub fn version_audit(
    registry: State<'_, TaskRegistry>,
    base: Option<String>,
    on_event: Channel<ProgressEvent>,
) -> Result<String, String> {
    let config = load_config();
    let resolved = resolve_root(&config, base.as_deref())?;
    let base_path = resolved.path;
    if !base_path.is_dir() {
        if resolved.source == engine::config::RootSource::Default {
            return Ok(spawn_job(&registry, on_event.clone(), move |_flag| {
                let _ = on_event.send(ProgressEvent::TaskStarted { total: 0 });
                let _ = on_event.send(ProgressEvent::Finished {
                    done: 0,
                    failed: 0,
                    updateable: 0,
                });
            }));
        }
        return Err(format!("FATAL: {} 不存在", base_path.display()));
    }
    let cookie = resolve_cookie(None, &config);
    let client = make_session(&config, cookie.as_deref());
    let rate_limit = config
        .rate_limit_secs
        .unwrap_or_else(default_rate_limit_secs);

    Ok(spawn_job(&registry, on_event.clone(), move |flag| {
        let total = engine::audit::scan_library(&base_path).len();
        let _ = on_event.send(ProgressEvent::TaskStarted { total });
        let mut updateable = 0usize;
        let mut seen = 0usize;
        let mut cancelled_now = false;
        let mut compared_status: HashMap<String, engine::daemon::VersionStatusUpdate> =
            HashMap::new();
        let checked_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let infos = engine::audit::version_audit_with_progress(
            &base_path,
            rate_limit,
            |id| engine::fetch::fetch_item(&client, id).map_err(|e| e.to_string()),
            |evt| {
                if cancelled(&flag) {
                    cancelled_now = true;
                    return false;
                }
                match evt {
                    engine::audit::VersionEvent::FetchError { id, error } => {
                        seen += 1;
                        let _ = on_event.send(ProgressEvent::Log {
                            line: format!("错误 {id}: {error}"),
                        });
                        let _ = on_event.send(ProgressEvent::Progress { done: seen, total });
                    }
                    engine::audit::VersionEvent::Compared {
                        dir,
                        local,
                        official,
                        updateable: is_updateable,
                    } => {
                        seen += 1;
                        compared_status.insert(
                            dir.id.clone(),
                            engine::daemon::VersionStatusUpdate {
                                item_id: dir.id.clone(),
                                remote_version: (!official.is_empty())
                                    .then(|| official.to_string()),
                                missing_free_count: 0,
                                checked_at,
                            },
                        );
                        let local_s = if local.is_empty() { "-" } else { local };
                        let official_s = if official.is_empty() { "-" } else { official };
                        let _ = on_event.send(ProgressEvent::Log {
                            line: format!("核对 {}: 本地 {local_s} / 远程 {official_s}", dir.id),
                        });
                        let _ = on_event.send(ProgressEvent::Progress { done: seen, total });
                        if is_updateable {
                            updateable += 1;
                            let _ = on_event.send(ProgressEvent::ItemDone {
                                id: dir.id.clone(),
                                message: format!(
                                    "{} · 本地 {local_s} → 远程 {official_s} 可更新",
                                    dir.name
                                ),
                                status: "ok".to_string(),
                                path: Some(dir.path.display().to_string()),
                                price: None,
                            });
                        }
                    }
                }
                true
            },
        );
        for info in infos {
            if let Some(entry) = compared_status.get_mut(&info.id) {
                entry.missing_free_count = info.missing;
            }
        }
        if !compared_status.is_empty()
            && let Ok(mut daemon) = engine::daemon::DaemonClient::connect_or_spawn()
        {
            let updates: Vec<_> = compared_status.into_values().collect();
            let _ = daemon.vault_update_version_status(&base_path, updates);
        }
        if cancelled_now {
            let _ = on_event.send(ProgressEvent::Cancelled);
        } else {
            let _ = on_event.send(ProgressEvent::Finished {
                done: total,
                failed: 0,
                updateable,
            });
        }
    }))
}

/// intake_scan：只做身份判定，不联网、不改盘（#54 P4）。
///
/// 拖拽页此前用前端正则 `hasFileProductId` 冒充判定：路径里带 7 位数字就当
/// 一个条目投递、目录名无 ID 就整包归入「缺少 ID」，里面有什么文件完全没看。
/// 现在判定统一走 engine，前端只负责分组渲染。
#[tauri::command]
pub fn intake_scan(dirs: Vec<String>, out: Option<String>) -> Result<serde_json::Value, String> {
    let config = load_config();
    let out_root = resolve_root(&config, out.as_deref())
        .map(|r| r.path)
        .unwrap_or_default();
    let desc = engine::config::desc_weight(None, None, &config)?;
    let opts = engine::intake::IntakeOptions {
        out_root,
        on_unknown: engine::intake::OnUnknown::Report,
        on_ambiguous: engine::intake::AmbiguousPolicy::Ask,
        dry_run: true,
        confirm: false,
        cookie: None,
        keep_failed_downloads: false,
        rate_limit_secs: 0.0,
        desc,
    };
    let mut rows: Vec<serde_json::Value> = Vec::new();
    for dir in &dirs {
        for item in engine::intake::intake_scan(std::path::Path::new(dir), &opts) {
            rows.push(serde_json::json!({
                "path": item.path.display().to_string(),
                "kind": item.kind.as_str(),
                "id": item.id.unwrap_or_default(),
                "reason": item.reason,
            }));
        }
    }
    Ok(serde_json::json!({ "command": "intake_scan", "total": rows.len(), "items": rows }))
}

/// intake：执行入库（扫描 → 判定 → 归档），进度经 Channel 流式推送。
///
/// `confirm` 对应 `--yes`：未确认时只有带 ID 的项会执行，按名检索项只报告
/// 不联网（engine 内实现，三端同一份判据）。
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn intake(
    registry: State<'_, TaskRegistry>,
    dirs: Vec<String>,
    out: Option<String>,
    dry_run: bool,
    on_unknown: Option<String>,
    on_ambiguous: Option<String>,
    confirm: bool,
    cookie: Option<String>,
    on_event: Channel<ProgressEvent>,
) -> Result<String, String> {
    let config = load_config();
    let out_root = resolve_root(&config, out.as_deref())?.path;
    let cookie = resolve_cookie(cookie.as_deref(), &config);
    let client = make_session(&config, cookie.as_deref());
    let desc = engine::config::desc_weight(None, None, &config)?;
    let policy_unknown =
        engine::intake::parse_on_unknown(on_unknown.as_deref().unwrap_or("report"), &out_root)?;
    let policy_ambiguous =
        engine::intake::parse_ambiguous(on_ambiguous.as_deref().unwrap_or("ask"))?;
    let opts = engine::intake::IntakeOptions {
        out_root,
        on_unknown: policy_unknown,
        on_ambiguous: policy_ambiguous,
        dry_run,
        confirm,
        cookie,
        keep_failed_downloads: engine::config::keep_failed_downloads(&config),
        rate_limit_secs: config
            .rate_limit_secs
            .unwrap_or_else(default_rate_limit_secs),
        desc,
    };
    let total = dirs.len();

    Ok(spawn_job(&registry, on_event.clone(), move |flag| {
        let _ = on_event.send(ProgressEvent::TaskStarted { total });
        let mut done = 0usize;
        let mut failed = 0usize;
        for dir in &dirs {
            if cancelled(&flag) {
                let _ = on_event.send(ProgressEvent::Cancelled);
                return;
            }
            let report = engine::intake::intake_run(&client, std::path::Path::new(dir), &opts);
            for e in &report.entries {
                let status = match e.status {
                    engine::intake::IntakeStatus::Failed => "err",
                    engine::intake::IntakeStatus::Ambiguous => "ambiguous",
                    engine::intake::IntakeStatus::Skipped => "exists",
                    engine::intake::IntakeStatus::Moved => "ok",
                    engine::intake::IntakeStatus::Archived => "ok",
                    engine::intake::IntakeStatus::Reported => "warn",
                };
                if e.status == engine::intake::IntakeStatus::Failed {
                    failed += 1;
                    let _ = on_event.send(ProgressEvent::ItemError {
                        id: e.item.path.display().to_string(),
                        message: e.message.clone(),
                    });
                } else {
                    done += 1;
                    let _ = on_event.send(ProgressEvent::ItemDone {
                        id: e.item.id.clone().unwrap_or_else(|| {
                            e.item
                                .path
                                .file_name()
                                .map(|n| n.to_string_lossy().into_owned())
                                .unwrap_or_default()
                        }),
                        message: e.message.clone(),
                        status: status.to_string(),
                        path: Some(e.item.path.display().to_string()),
                        price: None,
                    });
                }
            }
        }
        let _ = on_event.send(ProgressEvent::Finished {
            done,
            failed,
            updateable: 0,
        });
    }))
}

/// mismatch_audit：联网比对官方分类，报告目录所在分类与官方分类不一致的商品。
#[tauri::command]
pub fn mismatch_audit(
    registry: State<'_, TaskRegistry>,
    base: Option<String>,
    on_event: Channel<ProgressEvent>,
) -> Result<String, String> {
    let config = load_config();
    let resolved = resolve_root(&config, base.as_deref())?;
    let base_path = resolved.path;
    if !base_path.is_dir() {
        if resolved.source == engine::config::RootSource::Default {
            return Ok(spawn_job(&registry, on_event.clone(), move |_flag| {
                let _ = on_event.send(ProgressEvent::TaskStarted { total: 0 });
                let _ = on_event.send(ProgressEvent::Finished {
                    done: 0,
                    failed: 0,
                    updateable: 0,
                });
            }));
        }
        return Err(format!("FATAL: {} 不存在", base_path.display()));
    }
    let cookie = resolve_cookie(None, &config);
    let client = make_session(&config, cookie.as_deref());

    Ok(spawn_job(&registry, on_event.clone(), move |flag| {
        let total = engine::audit::scan_library(&base_path).len();
        let _ = on_event.send(ProgressEvent::TaskStarted { total });
        let rate = config
            .rate_limit_secs
            .unwrap_or_else(engine::config::default_rate_limit_secs);
        let found = engine::audit::mismatch_audit(&base_path, rate, |id| {
            if cancelled(&flag) {
                return None;
            }
            engine::fetch::fetch_item(&client, id).ok()
        });
        if cancelled(&flag) {
            let _ = on_event.send(ProgressEvent::Cancelled);
            return;
        }
        for m in &found {
            if cancelled(&flag) {
                let _ = on_event.send(ProgressEvent::Cancelled);
                return;
            }
            let _ = on_event.send(ProgressEvent::ItemDone {
                id: m.id.clone(),
                message: format!("{} · [{} → 期望 {}]", m.name, m.wrong_cat, m.dest_cat),
                status: "warn".to_string(),
                path: Some(m.path.clone()),
                price: None,
            });
        }
        let _ = on_event.send(ProgressEvent::Finished {
            done: total,
            failed: found.len(),
            updateable: 0,
        });
    }))
}

/// fix_mismatch：重检测错位目录并强制重归档到正确分类。
/// `ids` 为空或未传时保持全量旧语义。
#[tauri::command]
pub fn fix_mismatch(
    registry: State<'_, TaskRegistry>,
    base: Option<String>,
    ids: Option<Vec<String>>,
    on_event: Channel<ProgressEvent>,
) -> Result<String, String> {
    let config = load_config();
    let resolved = resolve_root(&config, base.as_deref())?;
    let base_path = resolved.path;
    if !base_path.is_dir() {
        if resolved.source == engine::config::RootSource::Default {
            return Ok(spawn_job(&registry, on_event.clone(), move |_flag| {
                let _ = on_event.send(ProgressEvent::TaskStarted { total: 0 });
                let _ = on_event.send(ProgressEvent::Finished {
                    done: 0,
                    failed: 0,
                    updateable: 0,
                });
            }));
        }
        return Err(format!("FATAL: {} 不存在", base_path.display()));
    }
    let cookie = resolve_cookie(None, &config);
    let client = make_session(&config, cookie.as_deref());

    Ok(spawn_job(&registry, on_event.clone(), move |flag| {
        let rate = config
            .rate_limit_secs
            .unwrap_or_else(engine::config::default_rate_limit_secs);
        let found = engine::audit::mismatch_audit(&base_path, rate, |id| {
            if cancelled(&flag) {
                return None;
            }
            engine::fetch::fetch_item(&client, id).ok()
        });
        if cancelled(&flag) {
            let _ = on_event.send(ProgressEvent::Cancelled);
            return;
        }
        let found: Vec<_> = match ids {
            Some(ref filter) if !filter.is_empty() => found
                .into_iter()
                .filter(|m| filter.iter().any(|id| id == &m.id))
                .collect(),
            _ => found,
        };
        let total = found.len();
        let _ = on_event.send(ProgressEvent::TaskStarted { total });
        let opts = engine::organize::OrganizeOptions {
            out_root: &base_path,
            dry_run: false,
            cookie: cookie.as_deref(),
            keep_failed_downloads: engine::config::keep_failed_downloads(&config),
        };
        let mut fixed = 0usize;
        let mut failed = 0usize;
        for m in &found {
            if cancelled(&flag) {
                let _ = on_event.send(ProgressEvent::Cancelled);
                return;
            }
            let outcome = engine::organize::reorganize_dir(
                &client,
                std::path::Path::new(&m.path),
                &m.id,
                &opts,
                icon_fn,
            );
            if outcome.ok {
                fixed += 1;
                let _ = on_event.send(ProgressEvent::Log {
                    line: format!("已纠正 {} · {} → {}", m.id, m.name, m.dest_cat),
                });
            } else {
                failed += 1;
                let _ = on_event.send(ProgressEvent::ItemError {
                    id: m.id.clone(),
                    message: format!("{} · {}", m.name, outcome.message),
                });
            }
        }
        let _ = on_event.send(ProgressEvent::Finished {
            done: fixed,
            failed,
            updateable: 0,
        });
    }))
}

#[derive(Clone, Debug, Serialize)]
pub struct LibraryRow {
    pub id: String,
    pub name: String,
    pub category: String,
    pub path: String,
}

/// list_library：本地扫描库存，不联网（经 daemon 独占读写 `library-index.json`）。
#[tauri::command]
pub async fn list_library(
    base: Option<String>,
    force: Option<bool>,
) -> Result<Vec<LibraryRow>, String> {
    let config = load_config();
    let resolved = resolve_root(&config, base.as_deref())?;
    let base_path = resolved.path;
    let source = resolved.source;
    tauri::async_runtime::spawn_blocking(move || {
        if !base_path.is_dir() {
            if source == engine::config::RootSource::Default {
                return Ok(Vec::new());
            }
            return Err(format!("FATAL: {} 不存在", base_path.display()));
        }
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        let items = client.list_library_cached(&base_path, force.unwrap_or(false))?;
        Ok(items
            .into_iter()
            .map(|i| LibraryRow {
                id: i.id,
                name: i.name,
                category: i.category,
                path: i.path.display().to_string(),
            })
            .collect())
    })
    .await
    .map_err(|e| format!("扫描库存失败: {e}"))?
}

/// 打包预览载荷（供两个 preview 命令共用）。
fn preview_payload(paths: &[std::path::PathBuf], limit: usize) -> serde_json::Value {
    let mut archives = Vec::new();
    let mut failures = Vec::new();
    for p in paths {
        match engine::integrity::preview_archive(p, limit) {
            Ok(pv) => archives.push(serde_json::json!({
                "path": pv.path.display().to_string(),
                "name": pv.path.file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default(),
                "format": pv.format,
                "totalEntries": pv.total_entries,
                "truncated": pv.truncated,
                "entries": pv.entries.iter().map(|e| serde_json::json!({
                    "name": e.name,
                    "size": e.size,
                    "compressedSize": e.compressed_size,
                    "method": e.method,
                })).collect::<Vec<_>>(),
            })),
            Err(e) => failures.push(format!("{}: {e}", p.display())),
        }
    }
    serde_json::json!({ "archives": archives, "failures": failures })
}

/// 预览指定压缩包的条目（只读，不联网）。
#[tauri::command]
pub async fn preview_archives(
    paths: Vec<String>,
    limit: Option<usize>,
) -> Result<serde_json::Value, String> {
    let limit = limit.unwrap_or(engine::integrity::PREVIEW_LIMIT);
    let paths: Vec<std::path::PathBuf> = paths.iter().map(std::path::PathBuf::from).collect();
    // 预览要全量解压（unitypackage 还会读干 gzip 流），耗时不可预测——
    // 必须移出主线程，否则大包时整个界面冻结。
    tauri::async_runtime::spawn_blocking(move || Ok(preview_payload(&paths, limit)))
        .await
        .map_err(|e| format!("预览任务失败: {e}"))?
}

/// 预览某个商品目录内所有压缩包的条目（只读，不联网）。
///
/// 目录里的包按名字排序，只取 `is_checkable` 认得的格式；其余文件不出现在结果里。
#[tauri::command]
pub async fn preview_dir(dir: String, limit: Option<usize>) -> Result<serde_json::Value, String> {
    let limit = limit.unwrap_or(engine::integrity::PREVIEW_LIMIT);
    // 同 `preview_archives`：目录内可能有多个大包，解压必须移出主线程。
    tauri::async_runtime::spawn_blocking(move || {
        let dir = std::path::PathBuf::from(dir);
        if !dir.is_dir() {
            return Err(match engine::i18n::current_locale() {
                engine::i18n::Locale::ZhCn => format!("目录不存在：{}", dir.display()),
                engine::i18n::Locale::Ja => format!("フォルダが見つかりません：{}", dir.display()),
                engine::i18n::Locale::En => format!("Folder not found: {}", dir.display()),
            });
        }
        let mut paths: Vec<std::path::PathBuf> = std::fs::read_dir(&dir)
            .map_err(|e| format!("读取目录失败：{e}"))?
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| p.is_file() && engine::integrity::is_checkable(p))
            .collect();
        paths.sort();
        Ok(preview_payload(&paths, limit))
    })
    .await
    .map_err(|e| format!("预览任务失败: {e}"))?
}

/// backfill_free：对指定商品目录补免费文件。
#[tauri::command]
pub fn backfill_free(
    registry: State<'_, TaskRegistry>,
    folders: Vec<String>,
    cookie: Option<String>,
    on_event: Channel<ProgressEvent>,
) -> Result<String, String> {
    let config = load_config();
    let cookie = resolve_cookie(cookie.as_deref(), &config);
    if cookie.as_deref().is_none_or(|c| c.trim().is_empty()) {
        return Err(engine::download::cookie_required_msg().to_string());
    }
    let client = make_session(&config, cookie.as_deref());
    let rate_limit = config
        .rate_limit_secs
        .unwrap_or_else(default_rate_limit_secs);
    let total = folders.len();

    Ok(spawn_job(&registry, on_event.clone(), move |flag| {
        let _ = on_event.send(ProgressEvent::TaskStarted { total });
        let mut done = 0usize;
        let mut failed = 0usize;
        let mut cancelled_now = false;
        let mut first = true;
        for folder in folders {
            if cancelled(&flag) {
                cancelled_now = true;
                break;
            }
            if !first {
                engine::download::sleep_rate_limit(rate_limit);
            }
            first = false;
            let path = std::path::PathBuf::from(&folder);
            let stem = path
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            let item_id = engine::id::extract_id(&stem);
            if item_id.is_empty() {
                failed += 1;
                let _ = on_event.send(ProgressEvent::ItemError {
                    id: folder,
                    message: engine::i18n::pick(
                        "目录名中未找到 7 位商品 ID",
                        "フォルダ名に 7 桁の商品 ID が見つかりません",
                        "No 7-digit item ID found in folder name",
                    )
                    .to_string(),
                });
                continue;
            }
            match engine::fetch::fetch_item(&client, &item_id) {
                Ok(item) => {
                    let (n, errs) = engine::organize::backfill_free_files(
                        &client,
                        &path,
                        &item,
                        cookie.as_deref(),
                        engine::config::keep_failed_downloads(&config),
                    );
                    if errs.is_empty() {
                        done += 1;
                        let _ = on_event.send(ProgressEvent::ItemDone {
                            id: item_id,
                            message: if n > 0 {
                                format!("补免费文件 +{n}")
                            } else {
                                "无需补全".to_string()
                            },
                            status: "ok".to_string(),
                            path: Some(folder),
                            price: None,
                        });
                    } else {
                        failed += 1;
                        let detail = errs.join("；");
                        let _ = on_event.send(ProgressEvent::ItemError {
                            id: item_id,
                            message: if n > 0 {
                                format!("补免费文件 +{n}；{detail}")
                            } else {
                                detail
                            },
                        });
                    }
                }
                Err(e) => {
                    failed += 1;
                    let _ = on_event.send(ProgressEvent::ItemError {
                        id: item_id,
                        message: e.to_string(),
                    });
                }
            }
            let _ = on_event.send(ProgressEvent::Progress {
                done: done + failed,
                total,
            });
        }
        if cancelled_now {
            let _ = on_event.send(ProgressEvent::Cancelled);
        } else {
            let _ = on_event.send(ProgressEvent::Finished {
                done,
                failed,
                updateable: 0,
            });
        }
    }))
}

/// update_check：检查工具自身是否有新版本（GitHub Releases）。
#[tauri::command]
pub async fn update_check(use_proxy: bool) -> Result<serde_json::Value, String> {
    let info =
        tauri::async_runtime::spawn_blocking(move || engine::update::check_update(use_proxy))
            .await
            .map_err(|e| format!("更新检查任务失败: {e}"))?;
    Ok(serde_json::json!({
        "command": "update_check",
        "has_update": info.has_update,
        "local_version": info.local_version,
        "remote_version": info.remote_version,
        "url": info.url,
        "release_title": info.release_title,
        "release_body": info.release_body,
        "error": info.error,
    }))
}

/// check_cookie：检测 BOOTH Cookie 是否可用（单次探针，不触发下载）。
///
/// `cookie` 传空则用配置里的值，便于「先检测再保存」。
/// 代理同理：传了 `proxy` 就用界面上的当前值覆盖磁盘配置——否则首配用户
/// 「填完代理没保存就点检测」会拿到 `unreachable`，而界面不会提示是代理没生效，
/// 与 cookie 的待遇不一致（cookie 早就支持未保存先测）。
#[tauri::command]
pub async fn check_cookie(
    cookie: Option<String>,
    proxy: Option<bool>,
    proxy_url: Option<String>,
) -> Result<serde_json::Value, String> {
    let mut config = load_config();
    if let Some(enabled) = proxy {
        config.proxy_enabled = Some(enabled);
        config.proxy = proxy_url.and_then(|u| {
            let t = u.trim();
            if t.is_empty() {
                None
            } else {
                Some(t.to_string())
            }
        });
    }
    let effective = cookie
        .filter(|s| !s.trim().is_empty())
        .or_else(|| config.cookie.clone());
    let check = tauri::async_runtime::spawn_blocking(move || {
        engine::session::check_cookie(&config, effective.as_deref())
    })
    .await
    .map_err(|e| format!("检测任务失败: {e}"))?;
    // 信封由 engine 单点定义，避免三端各写一份后漂移。
    Ok(check.to_command_json())
}

fn app_icon_png(id: &str) -> &'static [u8] {
    match id {
        "zhuyin" => include_bytes!("../app-icons/zhuyin-256.png"),
        "liujin" => include_bytes!("../app-icons/liujin-256.png"),
        "guwen" => include_bytes!("../app-icons/guwen-256.png"),
        _ => include_bytes!("../app-icons/default-256.png"),
    }
}

#[tauri::command]
pub fn set_app_icon(app: AppHandle, id: String) -> Result<(), String> {
    let icon = tauri::image::Image::from_bytes(app_icon_png(&id)).map_err(|e| e.to_string())?;
    if let Some(w) = app.get_webview_window("main") {
        w.set_icon(icon).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn take_pending_deeplinks(
    pending: State<'_, crate::deeplink::PendingDeeplinks>,
) -> Vec<crate::deeplink::DeeplinkNotice> {
    pending.take_pending_notices()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntakePasteInspection {
    recognized: bool,
    item_text: String,
    shop: Option<String>,
    deeplink_notices: Vec<crate::deeplink::DeeplinkNotice>,
    errors: Vec<String>,
}

fn inspect_intake_paste_with(
    pending: &crate::deeplink::PendingDeeplinks,
    allow_official: bool,
    text: String,
) -> Result<IntakePasteInspection, String> {
    if text.len() > 64 * 1024 {
        return Err(engine::i18n::pick(
            "粘贴内容超过 64 KiB，请在工作台粘贴框中分批处理",
            "貼り付け内容が 64 KiB を超えています。分割して処理してください",
            "Pasted content exceeds 64 KiB; split it into smaller batches",
        )
        .to_string());
    }
    let parsed =
        engine::download_input::resolve_download_request(std::slice::from_ref(&text), None);
    let item_text = parsed
        .item_ids
        .iter()
        .map(|id| format!("https://booth.pm/ja/items/{id}"))
        .collect::<Vec<_>>()
        .join("\n");
    let errors = parsed
        .errors
        .iter()
        .map(|error| error.message.clone())
        .collect();
    let shop =
        if parsed.item_ids.is_empty() && parsed.deeplinks.is_empty() && parsed.errors.is_empty() {
            engine::download_input::parse_booth_shop_url(&text)
        } else {
            parsed.shop
        };
    let mut notices = Vec::new();
    for link in engine::download_input::validated_paste_deeplinks(&text) {
        if let crate::deeplink::IngestOutcome::Emit(notice) =
            pending.ingest_validated(link, allow_official)
        {
            notices.push(notice);
        }
    }
    Ok(IntakePasteInspection {
        recognized: !item_text.is_empty() || shop.is_some() || !notices.is_empty(),
        item_text,
        shop,
        deeplink_notices: notices,
        errors,
    })
}

#[tauri::command]
pub fn inspect_intake_paste(
    pending: State<'_, crate::deeplink::PendingDeeplinks>,
    text: String,
) -> Result<IntakePasteInspection, String> {
    let allow_official = engine::config::allow_official_protocol_takeover(&load_config());
    inspect_intake_paste_with(&pending, allow_official, text)
}

#[tauri::command]
pub fn repair_icons(
    registry: State<'_, TaskRegistry>,
    dirs: Vec<String>,
    on_event: Channel<ProgressEvent>,
) -> Result<String, String> {
    let config = load_config();
    let root = resolve_root(&config, None)?.path;
    let mut items = Vec::new();
    for raw in dirs {
        let dir = std::path::PathBuf::from(raw);
        if !crate::cover_proto::validate_path_in_root(&dir, &root) || !dir.is_dir() {
            return Err(engine::i18n::pick(
                "待修复目录不存在或不在当前归档库内",
                "修復対象フォルダが存在しないか、現在のライブラリ外です",
                "Target folder does not exist or is outside the active library",
            )
            .to_string());
        }
        let Some(name) = dir.file_name().and_then(|name| name.to_str()) else {
            return Err(engine::i18n::pick(
                "待修复目录名不是有效 UTF-8",
                "フォルダ名が有効な UTF-8 ではありません",
                "Target folder name is not valid UTF-8",
            )
            .to_string());
        };
        let Some((id, title)) = engine::audit::id_dir_of(name) else {
            return Err(match engine::i18n::current_locale() {
                engine::i18n::Locale::ZhCn => format!("待修复目录缺少商品 ID：{}", dir.display()),
                engine::i18n::Locale::Ja => {
                    format!("フォルダ名に商品 ID がありません：{}", dir.display())
                }
                engine::i18n::Locale::En => {
                    format!("Folder is missing an item ID: {}", dir.display())
                }
            });
        };
        items.push((id, title, dir));
    }
    Ok(spawn_job(&registry, on_event.clone(), move |flag| {
        let _ = on_event.send(ProgressEvent::TaskStarted { total: items.len() });
        let mut done = 0;
        let mut failed = 0;
        for (id, title, dir) in items {
            if cancelled(&flag) {
                let _ = on_event.send(ProgressEvent::Cancelled);
                return;
            }
            let cover = dir.join(engine::audit::COVER_FILENAME);
            let report = if !cover.is_file() {
                Err(engine::i18n::pick(
                    "缺少 cover.jpg，未修改目录",
                    "cover.jpg がないためフォルダを変更しませんでした",
                    "Missing cover.jpg; folder was not modified",
                )
                .to_string())
            } else {
                icon_fn(&cover, &dir)
            };
            match report {
                Ok(()) => {
                    done += 1;
                    let _ = on_event.send(ProgressEvent::ItemDone {
                        id,
                        message: format!("{title} · 三件套已修复"),
                        status: "ok".to_string(),
                        path: Some(dir.display().to_string()),
                        price: None,
                    });
                }
                Err(error) => {
                    failed += 1;
                    let _ = on_event.send(ProgressEvent::ItemError { id, message: error });
                }
            }
        }
        let _ = on_event.send(ProgressEvent::Finished {
            done,
            failed,
            updateable: 0,
        });
    }))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartExtensionPingResponse {
    pub nonce: String,
    pub url: String,
    pub expires_in_ms: u64,
}

#[tauri::command]
pub fn start_extension_ping(
    app: AppHandle,
    pending_pings: State<'_, crate::deeplink::PendingPings>,
    item_id: Option<String>,
) -> Result<StartExtensionPingResponse, String> {
    let safe_id = item_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 12 && s.bytes().all(|b| b.is_ascii_digit()))
        .unwrap_or("0");
    let nonce = pending_pings.issue_nonce();
    let url = format!("https://booth.pm/ja/items/{safe_id}#bvt_ping={nonce}");
    tauri_plugin_opener::OpenerExt::opener(&app)
        .open_url(&url, None::<&str>)
        .map_err(|e| match engine::i18n::current_locale() {
            engine::i18n::Locale::ZhCn => format!("无法打开浏览器：{e}"),
            engine::i18n::Locale::Ja => format!("ブラウザを開けませんでした：{e}"),
            engine::i18n::Locale::En => format!("Failed to open browser: {e}"),
        })?;
    Ok(StartExtensionPingResponse {
        nonce,
        url,
        expires_in_ms: 60_000,
    })
}

#[tauri::command]
pub fn dismiss_deeplink(
    pending: State<'_, crate::deeplink::PendingDeeplinks>,
    token: String,
) -> bool {
    pending.dismiss_token(&token)
}

#[tauri::command]
pub fn confirm_deeplink_download(
    registry: State<'_, TaskRegistry>,
    pending: State<'_, crate::deeplink::PendingDeeplinks>,
    token: String,
    out: Option<String>,
    dry_run: bool,
    cookie: Option<String>,
    on_event: Channel<ProgressEvent>,
) -> Result<String, String> {
    let config = load_config();
    let out_root = resolve_root(&config, out.as_deref())?.path;
    let Some(dl) = pending.take_token(&token) else {
        return Err(
            engine::i18n::pick(
                "该深链下载请求已失效或已处理，请从浏览器重新点击",
                "このディープリンク要求は期限切れか処理済みです。ブラウザからもう一度押してください",
                "This deeplink request has expired or was already handled. Click Download again in your browser.",
            )
            .to_string(),
        );
    };
    let cookie = resolve_cookie(cookie.as_deref(), &config);
    let rate_limit = config
        .rate_limit_secs
        .unwrap_or_else(default_rate_limit_secs);
    let keep_failed = engine::config::keep_failed_downloads(&config);

    Ok(spawn_job(&registry, on_event.clone(), move |flag| {
        let _ = on_event.send(ProgressEvent::TaskStarted { total: 1 });
        if cancelled(&flag) {
            let _ = on_event.send(ProgressEvent::Cancelled);
            return;
        }
        let dl_opts = engine::deeplink::DeeplinkDownloadOptions {
            out_root: &out_root,
            dry_run,
            rate_limit,
            keep_failed,
        };
        let (done, failed) = match engine::deeplink::download_deeplink_with_progress(
            &config,
            cookie.as_deref(),
            &dl,
            &dl_opts,
            icon_fn,
            &flag,
            |fname, p| {
                let _ = on_event.send(ProgressEvent::ByteProgress {
                    filename: Some(fname.to_string()),
                    downloaded: p.downloaded,
                    total: p.total,
                });
            },
        ) {
            Ok(outcome) => {
                let (msg, status) = if outcome.dry_run {
                    (format!("[dry-run] {}", outcome.filename), "ok")
                } else if outcome.skipped {
                    (format!("{}（已存在跳过）", outcome.filename), "exists")
                } else {
                    (outcome.filename, "ok")
                };
                let _ = on_event.send(ProgressEvent::ItemDone {
                    id: outcome.item_id.unwrap_or_else(|| dl.label.clone()),
                    message: msg,
                    status: status.to_string(),
                    path: Some(outcome.target_dir.display().to_string()),
                    price: None,
                });
                (1, 0)
            }
            Err(engine::deeplink::DeeplinkError::Cancelled) => {
                let _ = on_event.send(ProgressEvent::Cancelled);
                return;
            }
            Err(e) => {
                let _ = on_event.send(ProgressEvent::ItemError {
                    id: dl.label.clone(),
                    message: e.user_message(),
                });
                (0, 1)
            }
        };
        let _ = on_event.send(ProgressEvent::Progress { done: 1, total: 1 });
        let _ = on_event.send(ProgressEvent::Finished {
            done,
            failed,
            updateable: 0,
        });
    }))
}

#[tauri::command]
pub fn get_protocol_status() -> crate::protocol_reg::ProtocolStatus {
    crate::protocol_reg::get_protocol_status()
}

#[tauri::command]
pub fn set_official_protocol_takeover(
    enable: bool,
) -> Result<crate::protocol_reg::ProtocolStatus, String> {
    crate::protocol_reg::set_official_protocol_takeover(enable)
}

#[tauri::command]
pub fn set_portable_protocol_registration(
    register: bool,
) -> Result<crate::protocol_reg::ProtocolStatus, String> {
    crate::protocol_reg::set_portable_protocol_registration(register)
}

#[tauri::command]
pub fn get_extension_policy_status() -> crate::extension_policy::ExtensionPolicyStatus {
    crate::extension_policy::get_policy_status()
}

#[tauri::command]
pub fn write_extension_allowlist(
    browser: String,
    extension_id: String,
) -> Result<crate::extension_policy::AllowlistWriteResult, String> {
    let target = crate::extension_policy::BrowserTarget::parse(&browser)?;
    crate::extension_policy::write_extension_allowlist(target, &extension_id)
}

#[tauri::command]
pub fn remove_extension_allowlist(browser: String) -> Result<bool, String> {
    let target = crate::extension_policy::BrowserTarget::parse(&browser)?;
    crate::extension_policy::remove_extension_allowlist(target)
}

#[tauri::command]
pub fn open_browser_extensions_page(browser: String) -> Result<bool, String> {
    let target = crate::extension_policy::BrowserTarget::parse(&browser)?;
    crate::extension_policy::open_browser_extensions_page(target)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserscriptUrlInfo {
    pub url: String,
    pub available: bool,
    pub source_path: Option<String>,
}

#[tauri::command]
pub fn get_userscript_install_url(
    server: State<'_, crate::extension_server::ExtensionLoopbackServer>,
) -> Result<UserscriptUrlInfo, String> {
    let (url, available, source_path) = server.userscript_info()?;
    Ok(UserscriptUrlInfo {
        url,
        available,
        source_path,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallGuideOpenResult {
    pub url: String,
    pub launched: bool,
}

#[tauri::command]
pub fn open_extension_install_guide(
    app: AppHandle,
    server: State<'_, crate::extension_server::ExtensionLoopbackServer>,
    browser: String,
    mode: String,
    allowlist_state: Option<String>,
) -> Result<InstallGuideOpenResult, String> {
    let target = crate::extension_policy::BrowserTarget::parse(&browser)?;
    let install_mode = crate::extension_server::InstallMode::parse(&mode)?;
    let allowlist = allowlist_state
        .as_deref()
        .and_then(|raw| crate::extension_server::AllowlistState::parse(raw).ok());
    match install_mode {
        crate::extension_server::InstallMode::Crx
        | crate::extension_server::InstallMode::Firefox => {
            let _ = crate::extension_server::reveal_extension_asset(install_mode);
        }
        crate::extension_server::InstallMode::Unpacked => {
            let _ = crate::extension_server::sync_unpacked_extension();
        }
        crate::extension_server::InstallMode::Userscript => {}
    }
    let url = server.build_install_url(target, install_mode, allowlist)?;
    let launched = match crate::extension_policy::open_browser_url(target, &url)? {
        true => true,
        false => tauri_plugin_opener::OpenerExt::opener(&app)
            .open_url(&url, None::<&str>)
            .is_ok(),
    };
    Ok(InstallGuideOpenResult { url, launched })
}

fn nearest_existing_dir(path: &std::path::Path) -> Option<std::path::PathBuf> {
    let mut cur = path;
    loop {
        if cur.is_dir() {
            return Some(cur.to_path_buf());
        }
        if cur.is_file() {
            return cur.parent().map(std::path::Path::to_path_buf);
        }
        cur = cur.parent()?;
    }
}

fn query_disk_free_bytes(dir: &std::path::Path) -> Option<u64> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
        use windows::core::PCWSTR;

        let mut wide: Vec<u16> = dir.as_os_str().encode_wide().collect();
        wide.push(0);
        let mut free_bytes: u64 = 0;
        let res = unsafe {
            GetDiskFreeSpaceExW(PCWSTR(wide.as_ptr()), Some(&mut free_bytes), None, None)
        };
        res.is_ok().then_some(free_bytes)
    }

    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let cpath = CString::new(dir.as_os_str().as_bytes()).ok()?;
        let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::statvfs(cpath.as_ptr(), &mut stat) };
        if rc != 0 {
            return None;
        }
        #[allow(clippy::useless_conversion, clippy::unnecessary_fallible_conversions)]
        let frsize = u64::try_from(stat.f_frsize).unwrap_or(0);
        #[allow(clippy::useless_conversion, clippy::unnecessary_fallible_conversions)]
        let bsize = u64::try_from(stat.f_bsize).unwrap_or(0);
        #[allow(clippy::useless_conversion, clippy::unnecessary_fallible_conversions)]
        let avail = u64::try_from(stat.f_bavail).unwrap_or(0);
        let block_size = if frsize > 0 { frsize } else { bsize };
        Some(avail.saturating_mul(block_size))
    }

    #[cfg(not(any(windows, unix)))]
    {
        let _ = dir;
        None
    }
}

#[tauri::command]
pub async fn get_disk_free_space(path: String) -> Result<Option<u64>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        let Some(existing) = nearest_existing_dir(std::path::Path::new(trimmed)) else {
            return Ok(None);
        };
        Ok(query_disk_free_bytes(&existing))
    })
    .await
    .map_err(|e| format!("查询磁盘剩余空间失败: {e}"))?
}

#[tauri::command]
pub async fn vault_daemon_status() -> Result<engine::daemon::DaemonStatus, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        client.status()
    })
    .await
    .map_err(|e| format!("查询 daemon 状态失败: {e}"))?
}

#[tauri::command]
pub async fn vault_list_items(
    base: Option<String>,
    query: Option<String>,
    sort: Option<String>,
) -> Result<serde_json::Value, String> {
    let config = load_config();
    let resolved = resolve_root(&config, base.as_deref())?;
    let base_path = resolved.path;
    let source = resolved.source;
    let sort_order = match sort.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => s.parse::<engine::vault::SortOrder>()?,
        None => engine::vault::SortOrder::AddedDesc,
    };
    tauri::async_runtime::spawn_blocking(move || {
        if !base_path.is_dir() {
            if source == engine::config::RootSource::Default {
                return Ok(serde_json::json!({
                    "items": [],
                    "fallback_from_index": false,
                }));
            }
            return Err(format!("FATAL: {} 不存在", base_path.display()));
        }
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        let (items, fallback_from_index) =
            client.vault_list_items(&base_path, query.as_deref(), sort_order)?;
        Ok(serde_json::json!({
            "items": items,
            "fallback_from_index": fallback_from_index,
        }))
    })
    .await
    .map_err(|e| format!("读取藏品列表失败: {e}"))?
}

#[tauri::command]
pub async fn vault_get_item(
    base: Option<String>,
    item_id: String,
) -> Result<Option<engine::vault::EffectiveItem>, String> {
    let config = load_config();
    let resolved = resolve_root(&config, base.as_deref())?;
    let base_path = resolved.path;
    let source = resolved.source;
    tauri::async_runtime::spawn_blocking(move || {
        if !base_path.is_dir() {
            if source == engine::config::RootSource::Default {
                return Ok(None);
            }
            return Err(format!("FATAL: {} 不存在", base_path.display()));
        }
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        client.vault_get_item(&base_path, &item_id)
    })
    .await
    .map_err(|e| format!("读取藏品详情失败: {e}"))?
}

#[tauri::command]
pub async fn vault_suggest_completions(
    base: Option<String>,
    input: String,
    cursor: usize,
    limit: Option<usize>,
) -> Result<Vec<engine::query::CompletionItem>, String> {
    let config = load_config();
    let resolved = resolve_root(&config, base.as_deref())?;
    let base_path = resolved.path;
    let source = resolved.source;
    let limit = limit.unwrap_or(20);
    tauri::async_runtime::spawn_blocking(move || {
        if !base_path.is_dir() {
            if source == engine::config::RootSource::Default {
                return Ok(Vec::new());
            }
            return Err(format!("FATAL: {} 不存在", base_path.display()));
        }
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        client.vault_suggest_completions(&base_path, &input, cursor, limit)
    })
    .await
    .map_err(|e| format!("查询自动补全失败: {e}"))?
}

#[tauri::command]
pub async fn vault_migrate_batch(
    base: Option<String>,
    max_items: Option<usize>,
    force_rescan: Option<bool>,
) -> Result<engine::vault::MigrationBatchReport, String> {
    let config = load_config();
    let resolved = resolve_root(&config, base.as_deref())?;
    let base_path = resolved.path;
    let source = resolved.source;
    let max_items = max_items.unwrap_or(200);
    let force_rescan = force_rescan.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        if !base_path.is_dir() {
            if source == engine::config::RootSource::Default {
                return Ok(engine::vault::MigrationBatchReport::default());
            }
            return Err(format!("FATAL: {} 不存在", base_path.display()));
        }
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        client.vault_migrate_batch(&base_path, max_items, force_rescan)
    })
    .await
    .map_err(|e| format!("批量迁移失败: {e}"))?
}

#[tauri::command]
pub async fn vault_set_overrides(
    base: Option<String>,
    item_id: String,
    overrides: engine::vault::UserOverrides,
) -> Result<(), String> {
    let config = load_config();
    let base_path = resolve_root(&config, base.as_deref())?.path;
    tauri::async_runtime::spawn_blocking(move || {
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        client.vault_set_overrides(&base_path, &item_id, overrides)
    })
    .await
    .map_err(|e| format!("保存用户覆写失败: {e}"))?
}

#[tauri::command]
pub async fn vault_list_lists() -> Result<Vec<engine::vault::VaultList>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        client.vault_list_lists()
    })
    .await
    .map_err(|e| format!("读取合集列表失败: {e}"))?
}

#[tauri::command]
pub async fn vault_upsert_list(list: engine::vault::VaultList) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        client.vault_upsert_list(list)
    })
    .await
    .map_err(|e| format!("保存合集失败: {e}"))?
}

#[tauri::command]
pub async fn vault_delete_list(list_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        client.vault_delete_list(&list_id)
    })
    .await
    .map_err(|e| format!("删除合集失败: {e}"))?
}

#[tauri::command]
pub async fn vault_start_enrich(
    base: Option<String>,
    item_ids: Option<Vec<String>>,
) -> Result<String, String> {
    let config = load_config();
    let base_path = resolve_root(&config, base.as_deref())?.path;
    let rate_limit = config
        .rate_limit_secs
        .unwrap_or_else(default_rate_limit_secs);
    tauri::async_runtime::spawn_blocking(move || {
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        client.vault_start_enrich(&base_path, item_ids, rate_limit)
    })
    .await
    .map_err(|e| format!("启动元数据补齐失败: {e}"))?
}

#[tauri::command]
pub async fn vault_job_status(
    job_id: String,
) -> Result<Option<engine::daemon::DaemonJobInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        client.vault_job_status(&job_id)
    })
    .await
    .map_err(|e| format!("查询后台任务状态失败: {e}"))?
}

#[tauri::command]
pub async fn vault_cancel_job(job_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        client.vault_cancel_job(&job_id)
    })
    .await
    .map_err(|e| format!("取消后台任务失败: {e}"))?
}

#[tauri::command]
pub async fn vault_stats() -> Result<engine::vault::VaultStats, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        client.vault_stats()
    })
    .await
    .map_err(|e| format!("读取索引统计失败: {e}"))?
}

#[tauri::command]
pub async fn vault_check() -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        let (ok, detail) = client.vault_check()?;
        Ok(serde_json::json!({ "ok": ok, "detail": detail }))
    })
    .await
    .map_err(|e| format!("检查索引完整性失败: {e}"))?
}

#[tauri::command]
pub async fn vault_compact() -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        client.vault_compact()
    })
    .await
    .map_err(|e| format!("压缩索引库失败: {e}"))?
}

#[tauri::command]
pub async fn vault_export_backup(dest_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = dest_path.trim();
        if trimmed.is_empty() {
            return Err(engine::i18n::pick(
                "导出路径不能为空",
                "エクスポート先パスは空にできません",
                "Export path cannot be empty",
            )
            .to_string());
        }
        let dest = std::path::PathBuf::from(trimmed);
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        let data = client.vault_export()?;
        let json = serde_json::to_string_pretty(&data)
            .map_err(|e| format!("序列化备份 JSON 失败: {e}"))?;
        if let Some(parent) = dest.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建导出目录失败: {e}"))?;
        }
        let tmp = dest.with_extension(format!("json.tmp.{}", std::process::id()));
        std::fs::write(&tmp, json).map_err(|e| format!("写入备份临时文件失败: {e}"))?;
        if std::fs::rename(&tmp, &dest).is_err() {
            let _ = std::fs::remove_file(&dest);
            if let Err(e) = std::fs::rename(&tmp, &dest) {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("保存备份文件失败: {e}"));
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("导出备份失败: {e}"))?
}

#[tauri::command]
pub async fn vault_import_backup(src_path: String) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = src_path.trim();
        if trimmed.is_empty() {
            return Err(engine::i18n::pick(
                "导入路径不能为空",
                "インポート元パスは空にできません",
                "Import path cannot be empty",
            )
            .to_string());
        }
        let text =
            std::fs::read_to_string(trimmed).map_err(|e| format!("读取备份文件失败: {e}"))?;
        let data: serde_json::Value =
            serde_json::from_str(&text).map_err(|e| format!("解析备份 JSON 失败: {e}"))?;
        let mut client = engine::daemon::DaemonClient::connect_or_spawn()?;
        let (overrides, lists) = client.vault_import_backup(data)?;
        Ok(serde_json::json!({ "overrides": overrides, "lists": lists }))
    })
    .await
    .map_err(|e| format!("导入备份失败: {e}"))?
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemFileEntry {
    pub name: String,
    pub path: String,
    pub size: u64,
    pub modified_at: u64,
    pub ext: String,
    pub is_archive: bool,
    pub is_image: bool,
}

fn is_image_ext(ext: &str) -> bool {
    matches!(ext, "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp")
}

#[tauri::command]
pub async fn list_item_files(dir_path: String) -> Result<Vec<ItemFileEntry>, String> {
    let config = load_config();
    let root = resolve_root(&config, None)?.path;
    tauri::async_runtime::spawn_blocking(move || {
        let dir = std::path::PathBuf::from(dir_path.trim());
        if !crate::cover_proto::validate_path_in_root(&dir, &root) || !dir.is_dir() {
            return Err(engine::i18n::pick(
                "目录不存在或不在当前归档库内",
                "フォルダが存在しないか、現在のライブラリ外です",
                "Folder does not exist or is outside the active library",
            )
            .to_string());
        }
        let mut files = Vec::new();
        let rd = std::fs::read_dir(&dir).map_err(|e| format!("读取目录失败: {e}"))?;
        for entry in rd.filter_map(Result::ok) {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.')
                || name.eq_ignore_ascii_case("desktop.ini")
                || name.eq_ignore_ascii_case("thumbs.db")
            {
                continue;
            }
            let path = entry.path();
            if !crate::cover_proto::validate_path_in_root(&path, &root) {
                continue;
            }
            let Ok(meta) = std::fs::metadata(&path) else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase())
                .unwrap_or_default();
            let modified_at = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            files.push(ItemFileEntry {
                is_archive: engine::integrity::is_checkable(&path),
                is_image: is_image_ext(&ext),
                name,
                path: path.display().to_string(),
                size: meta.len(),
                modified_at,
                ext,
            });
        }
        files.sort_by(|a, b| {
            a.name
                .to_ascii_lowercase()
                .cmp(&b.name.to_ascii_lowercase())
                .then_with(|| a.name.cmp(&b.name))
        });
        Ok(files)
    })
    .await
    .map_err(|e| format!("读取商品文件列表失败: {e}"))?
}

#[tauri::command]
pub async fn preview_archive_tree(
    archive_path: String,
) -> Result<engine::integrity::ArchiveTreePreview, String> {
    let config = load_config();
    let root = resolve_root(&config, None)?.path;
    tauri::async_runtime::spawn_blocking(move || {
        let path = std::path::PathBuf::from(archive_path.trim());
        if !crate::cover_proto::validate_path_in_root(&path, &root) || !path.is_file() {
            return Err(engine::i18n::pick(
                "压缩包不存在或不在当前归档库内",
                "アーカイブが存在しないか、現在のライブラリ外です",
                "Archive does not exist or is outside the active library",
            )
            .to_string());
        }
        engine::integrity::preview_archive_tree(&path, None)
    })
    .await
    .map_err(|e| format!("预览压缩包目录树失败: {e}"))?
}

#[tauri::command]
pub async fn extract_archive_preview_image(
    archive_path: String,
    key: String,
) -> Result<String, String> {
    let config = load_config();
    let root = resolve_root(&config, None)?.path;
    tauri::async_runtime::spawn_blocking(move || {
        let path = std::path::PathBuf::from(archive_path.trim());
        if !crate::cover_proto::validate_path_in_root(&path, &root) || !path.is_file() {
            return Err(engine::i18n::pick(
                "压缩包不存在或不在当前归档库内",
                "アーカイブが存在しないか、現在のライブラリ外です",
                "Archive does not exist or is outside the active library",
            )
            .to_string());
        }
        let cached = engine::integrity::extract_archive_preview_image(
            &path,
            &key,
            engine::integrity::MAX_SINGLE_PREVIEW_BYTES,
            None,
        )?;
        let cache_root = engine::config::preview_cache_dir()
            .ok_or_else(|| "无法解析预览缓存目录".to_string())?;
        let rel = cached
            .strip_prefix(&cache_root)
            .map_err(|_| "预览缓存路径异常".to_string())?;
        let mut parts = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned());
        let (Some(fingerprint), Some(filename), None) = (parts.next(), parts.next(), parts.next())
        else {
            return Err("预览缓存相对路径格式异常".to_string());
        };
        if !crate::cover_proto::is_valid_preview_segment(&fingerprint)
            || !crate::cover_proto::is_valid_preview_segment(&filename)
        {
            return Err("预览缓存文件名非法".to_string());
        }
        Ok(format!("{fingerprint}/{filename}"))
    })
    .await
    .map_err(|e| format!("提取预览图失败: {e}"))?
}

#[tauri::command]
pub async fn preview_nested_archive_tree(
    archive_path: String,
    entry_path: String,
) -> Result<engine::integrity::ArchiveTreePreview, String> {
    let config = load_config();
    let root = resolve_root(&config, None)?.path;
    tauri::async_runtime::spawn_blocking(move || {
        let path = std::path::PathBuf::from(archive_path.trim());
        if !crate::cover_proto::validate_path_in_root(&path, &root) || !path.is_file() {
            return Err(engine::i18n::pick(
                "压缩包不存在或不在当前归档库内",
                "アーカイブが存在しないか、現在のライブラリ外です",
                "Archive does not exist or is outside the active library",
            )
            .to_string());
        }
        engine::integrity::preview_nested_archive_tree(&path, &entry_path, None)
    })
    .await
    .map_err(|e| format!("预览嵌套压缩包目录树失败: {e}"))?
}

#[tauri::command]
pub async fn extract_nested_archive_preview_image(
    archive_path: String,
    entry_path: String,
    key: String,
) -> Result<String, String> {
    let config = load_config();
    let root = resolve_root(&config, None)?.path;
    tauri::async_runtime::spawn_blocking(move || {
        let path = std::path::PathBuf::from(archive_path.trim());
        if !crate::cover_proto::validate_path_in_root(&path, &root) || !path.is_file() {
            return Err(engine::i18n::pick(
                "压缩包不存在或不在当前归档库内",
                "アーカイブが存在しないか、現在のライブラリ外です",
                "Archive does not exist or is outside the active library",
            )
            .to_string());
        }
        let cached = engine::integrity::extract_nested_archive_preview_image(
            &path,
            &entry_path,
            &key,
            engine::integrity::MAX_SINGLE_PREVIEW_BYTES,
            None,
        )?;
        let cache_root = engine::config::preview_cache_dir()
            .ok_or_else(|| "无法解析预览缓存目录".to_string())?;
        let rel = cached
            .strip_prefix(&cache_root)
            .map_err(|_| "预览缓存路径异常".to_string())?;
        let mut parts = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned());
        let (Some(fingerprint), Some(filename), None) = (parts.next(), parts.next(), parts.next())
        else {
            return Err("预览缓存相对路径格式异常".to_string());
        };
        if !crate::cover_proto::is_valid_preview_segment(&fingerprint)
            || !crate::cover_proto::is_valid_preview_segment(&filename)
        {
            return Err("预览缓存文件名非法".to_string());
        }
        Ok(format!("{fingerprint}/{filename}"))
    })
    .await
    .map_err(|e| format!("提取嵌套预览图失败: {e}"))?
}

#[derive(Serialize)]
pub struct ArchiveTextPreview {
    pub text: String,
    pub truncated: bool,
}

#[tauri::command]
pub async fn read_archive_text_preview(
    archive_path: String,
    entry_path: Option<String>,
    key: String,
) -> Result<ArchiveTextPreview, String> {
    let config = load_config();
    let root = resolve_root(&config, None)?.path;
    tauri::async_runtime::spawn_blocking(move || {
        let path = std::path::PathBuf::from(archive_path.trim());
        if !crate::cover_proto::validate_path_in_root(&path, &root) || !path.is_file() {
            return Err(engine::i18n::pick(
                "压缩包不存在或不在当前归档库内",
                "アーカイブが存在しないか、現在のライブラリ外です",
                "Archive does not exist or is outside the active library",
            )
            .to_string());
        }
        let (text, truncated) = match entry_path.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(nested) => engine::integrity::extract_nested_archive_text_entry(
                &path,
                nested,
                &key,
                engine::integrity::MAX_TEXT_PREVIEW_BYTES,
                None,
            )?,
            None => engine::integrity::extract_archive_text_entry(
                &path,
                &key,
                engine::integrity::MAX_TEXT_PREVIEW_BYTES,
            )?,
        };
        Ok(ArchiveTextPreview { text, truncated })
    })
    .await
    .map_err(|e| format!("读取压缩包文本预览失败: {e}"))?
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ItemFilePreview {
    Image { mime: String, bytes: Vec<u8> },
    Text { text: String, truncated: bool },
    Unsupported,
}

const MAX_TEXT_PREVIEW_BYTES: usize = 256 * 1024;

#[tauri::command]
pub async fn read_item_file_preview(file_path: String) -> Result<ItemFilePreview, String> {
    let config = load_config();
    let root = resolve_root(&config, None)?.path;
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Read;

        let path = std::path::PathBuf::from(file_path.trim());
        if !crate::cover_proto::validate_path_in_root(&path, &root) || !path.is_file() {
            return Err(engine::i18n::pick(
                "文件不存在或不在当前归档库内",
                "ファイルが存在しないか、現在のライブラリ外です",
                "File does not exist or is outside the active library",
            )
            .to_string());
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        if matches!(
            ext.as_str(),
            "jpg" | "jpeg" | "png" | "webp" | "gif" | "bmp" | "ico"
        ) {
            let meta = std::fs::metadata(&path).map_err(|e| {
                format!(
                    "{}: {e}",
                    engine::i18n::pick(
                        "读取文件信息失败",
                        "ファイル情報の取得に失敗しました",
                        "Failed to read file metadata",
                    )
                )
            })?;
            if meta.len() > engine::integrity::MAX_SINGLE_PREVIEW_BYTES as u64 {
                return Err(engine::i18n::pick(
                    "图片超过预览大小上限",
                    "画像がプレビュー上限サイズを超えています",
                    "Image exceeds preview size limit",
                )
                .to_string());
            }
            let bytes = std::fs::read(&path).map_err(|e| {
                format!(
                    "{}: {e}",
                    engine::i18n::pick(
                        "读取图片失败",
                        "画像の読み込みに失敗しました",
                        "Failed to read image file",
                    )
                )
            })?;
            let mime = crate::cover_proto::sniff_image_mime(&bytes).to_string();
            return Ok(ItemFilePreview::Image { mime, bytes });
        }
        if matches!(
            ext.as_str(),
            "txt" | "md" | "json" | "csv" | "yml" | "yaml" | "xml" | "ini" | "log" | "toml"
        ) {
            let file = std::fs::File::open(&path).map_err(|e| {
                format!(
                    "{}: {e}",
                    engine::i18n::pick(
                        "打开文本文件失败",
                        "テキストファイルを開けませんでした",
                        "Failed to open text file",
                    )
                )
            })?;
            let mut buf = Vec::with_capacity(MAX_TEXT_PREVIEW_BYTES.min(64 * 1024));
            file.take((MAX_TEXT_PREVIEW_BYTES + 1) as u64)
                .read_to_end(&mut buf)
                .map_err(|e| {
                    format!(
                        "{}: {e}",
                        engine::i18n::pick(
                            "读取文本文件失败",
                            "テキストファイルの読み込みに失敗しました",
                            "Failed to read text file",
                        )
                    )
                })?;
            let truncated = buf.len() > MAX_TEXT_PREVIEW_BYTES;
            if truncated {
                buf.truncate(MAX_TEXT_PREVIEW_BYTES);
            }
            let text = String::from_utf8_lossy(&buf).into_owned();
            return Ok(ItemFilePreview::Text { text, truncated });
        }
        Ok(ItemFilePreview::Unsupported)
    })
    .await
    .map_err(|e| {
        format!(
            "{}: {e}",
            engine::i18n::pick(
                "读取文件预览失败",
                "ファイルプレビューの取得に失敗しました",
                "Failed to load file preview",
            )
        )
    })?
}

#[tauri::command]
pub fn set_locale(
    app: AppHandle,
    prefs: State<'_, crate::tray::DesktopPrefsState>,
    locale: String,
) {
    let loc = engine::i18n::Locale::from_tag(&locale);
    engine::i18n::set_locale(loc);
    let _ = crate::tray::sync_tray(&app, &prefs);
    let tag = loc.as_tag();
    let _ = app.emit_to("main", "locale://changed", tag);
    let _ = app.emit_to("toast", "locale://changed", tag);
}

#[tauri::command]
pub fn set_desktop_prefs(
    app: AppHandle,
    prefs: State<'_, crate::tray::DesktopPrefsState>,
    tray_enabled: bool,
    close_to_tray: bool,
    clipboard_enabled: bool,
) -> Result<(), String> {
    let snap = prefs.update_prefs(tray_enabled, close_to_tray, clipboard_enabled);
    crate::tray::sync_tray(&app, &prefs)?;
    crate::clipboard_monitor::sync_monitor(&app, snap.clipboard_enabled && !snap.clipboard_paused);
    Ok(())
}

#[tauri::command]
pub fn mark_clipboard_self_copy(prefs: State<'_, crate::tray::DesktopPrefsState>, text: String) {
    prefs.mark_self_copy(text);
}

#[tauri::command]
pub fn get_clipboard_toast(
    prefs: State<'_, crate::tray::DesktopPrefsState>,
) -> Option<crate::clipboard_monitor::ClipboardToastPayload> {
    prefs.get_pending_toast()
}

#[tauri::command]
pub fn dismiss_clipboard_toast(app: AppHandle, prefs: State<'_, crate::tray::DesktopPrefsState>) {
    let _ = prefs.clear_pending_toast();
    crate::clipboard_monitor::hide_toast_window(&app);
}

#[tauri::command]
pub fn toast_open_in_app(
    app: AppHandle,
    prefs: State<'_, crate::tray::DesktopPrefsState>,
    item_id: String,
    url: String,
) {
    let _ = prefs.clear_pending_toast();
    crate::clipboard_monitor::hide_toast_window(&app);
    crate::deeplink::focus_main_window(&app);
    let _ = app.emit_to(
        "main",
        crate::clipboard_monitor::TOAST_OPEN_ITEM_EVENT,
        serde_json::json!({
            "itemId": item_id,
            "url": url,
        }),
    );
}

#[tauri::command]
pub fn toast_start_download(
    app: AppHandle,
    prefs: State<'_, crate::tray::DesktopPrefsState>,
    raw_input: String,
) {
    let deeplink_raw = prefs.clear_pending_toast();
    crate::clipboard_monitor::hide_toast_window(&app);
    if raw_input == crate::clipboard_monitor::DEEPLINK_RAW_SENTINEL
        && let Some(raw_url) = deeplink_raw
    {
        crate::deeplink::handle_incoming_urls(&app, [raw_url]);
        return;
    }
    let _ = app.emit_to(
        "main",
        crate::clipboard_monitor::TOAST_DOWNLOAD_EVENT,
        serde_json::json!({
            "rawInput": raw_input,
        }),
    );
}

#[cfg(test)]
mod tests {
    use super::{
        expand_directories, inspect_intake_paste_with, nearest_existing_dir, preflight_download,
        query_disk_free_bytes,
    };
    use std::path::Path;

    #[test]
    fn disk_free_space_walks_up_to_existing_ancestor() {
        let base = std::env::temp_dir();
        let nested = base.join("bvt_nonexistent_dir_a").join("child_b");
        let existing = nearest_existing_dir(&nested).expect("ancestor dir");
        assert!(existing.is_dir());
        let free = query_disk_free_bytes(&existing).expect("disk free bytes");
        assert!(free > 0);
    }

    const EMPTY_TARGET_ERR: &str = "提供店铺 URL/子域名，或用 items 提供商品链接/ID/deeplink";
    const VALID_DEEPLINK_URL: &str = "https://booth.pm/downloadables/12345678/deeplink?client=booth-library-manager&variation_id=7654321";
    const VALID_HANDOFF_URL: &str = "booth-library-manager://item-import?dlurl=https%3A%2F%2Fs6.booth.pm%2Fdownloadables%2F12345678%2Fsample.zip%3FX-Amz-Date%3D20261224T120000Z%26X-Amz-Expires%3D180%26X-Amz-Signature%3DREDACTED&downloadable_filename=7437723_sample.zip&item_id=7437723&order_id&variation_id=7654321";
    const VALID_TOOL_URL: &str = "booth-vault-toolhub://deeplink?url=https%3A%2F%2Fbooth.pm%2Fdownloadables%2F12345678%2Fdeeplink%3Fclient%3Dbooth-library-manager%26variation_id%3D7654321";
    const BAD_DEEPLINK_URL: &str = "https://booth.pm/downloadables/12345678/deeplink?variation_id=7654321&X-Amz-Signature=REDACTED#frag=REDACTED";
    const PAID_HANDOFF_URL: &str = "booth-library-manager://item-import?dlurl=https%3A%2F%2Fs6.booth.pm%2Fdownloadables%2F12345678%2Fsample.zip%3FX-Amz-Signature%3DREDACTED&downloadable_filename=7437723_sample.zip&item_id=7437723&order_id=ORDER123&variation_id=7654321";
    const BAD_HANDOFF_URL: &str = "booth-library-manager://item-import?dlurl=REDACTED&downloadable_filename=7437723_sample.zip&item_id=7437723&variation_id=7654321";

    #[test]
    fn preflight_keeps_items_and_filters_url_query() {
        let items = vec![
            "https://booth.pm/ja/items/7437723?variation_id=7654321&utm_source=x#reviews\n88888, 7437723"
                .to_string(),
        ];
        let req =
            preflight_download(&items, Some("https://muffin.booth.pm/")).expect("valid input");
        assert_eq!(
            req.item_ids,
            vec!["7437723".to_string(), "88888".to_string()]
        );
        assert!(req.deeplinks.is_empty());
        assert_eq!(req.shop.as_deref(), Some("muffin"));
        assert!(req.errors.is_empty());
    }

    #[test]
    fn preflight_accepts_valid_deeplink_handoff_and_tool_scheme() {
        let req = preflight_download(
            &[VALID_DEEPLINK_URL.to_string(), VALID_TOOL_URL.to_string()],
            Some(VALID_HANDOFF_URL),
        )
        .expect("valid deeplinks");
        assert!(req.item_ids.is_empty());
        assert_eq!(req.shop, None);
        assert_eq!(req.deeplinks.len(), 3);
        assert!(req.errors.is_empty());
    }

    #[test]
    fn preflight_recognizes_numeric_shop_subdomain() {
        let req = preflight_download(&[], Some("https://shop12345.booth.pm/items?page=1"))
            .expect("shop url");
        assert!(req.item_ids.is_empty());
        assert_eq!(req.shop.as_deref(), Some("shop12345"));
        assert!(req.errors.is_empty());
    }

    #[test]
    fn preflight_moves_item_link_in_shop_position_to_items() {
        let req = preflight_download(&[], Some("https://booth.pm/ja/items/7437723"))
            .expect("item link in shop position");
        assert_eq!(req.item_ids, vec!["7437723".to_string()]);
        assert_eq!(req.shop, None);
        assert!(req.errors.is_empty());
    }

    #[test]
    fn preflight_rejects_bad_deeplink_and_redacts_query() {
        let err = preflight_download(&[BAD_DEEPLINK_URL.to_string()], None).unwrap_err();
        assert!(err.contains("client"));
        assert!(err.contains("https://booth.pm/downloadables/12345678/deeplink"));
        assert!(!err.contains("REDACTED"));
        assert!(!err.contains("X-Amz-Signature"));
        assert!(!err.contains("variation_id"));
    }

    #[test]
    fn preflight_redacts_userinfo_in_error_token() {
        let url = "https://user:REDACTED@booth.pm/downloadables/12345678/deeplink?client=booth-library-manager&X-Amz-Signature=REDACTED";
        let err = preflight_download(&[url.to_string()], None).unwrap_err();
        assert!(err.contains("https://booth.pm/downloadables/12345678/deeplink"));
        assert!(!err.contains("REDACTED"));
        assert!(!err.contains("user"));
    }

    #[test]
    fn preflight_rejects_bad_or_paid_handoff_without_falling_back_to_crawl() {
        let err = preflight_download(&[], Some(BAD_HANDOFF_URL)).unwrap_err();
        assert!(err.contains("booth-library-manager://item-import"));
        assert!(!err.contains("dlurl"));
        assert!(!err.contains("REDACTED"));
        assert!(!err.contains("7437723"));
        assert!(!err.contains("variation_id"));

        let paid_err = preflight_download(&[], Some(PAID_HANDOFF_URL)).unwrap_err();
        assert!(paid_err.contains("付费或已购"));
        assert!(!paid_err.contains("ORDER123"));
        assert!(!paid_err.contains("REDACTED"));
        assert!(!paid_err.contains("7437723"));
    }

    #[test]
    fn preflight_rejects_invalid_item_url() {
        let err = preflight_download(&["https://booth.pm/ja/items/7437723abc".to_string()], None)
            .unwrap_err();
        assert_eq!(
            err,
            "BOOTH 商品链接缺少有效商品 ID，请使用 /items/<id> 形式：https://booth.pm/ja/items/7437723abc"
        );
    }

    #[test]
    fn preflight_rejects_non_deeplink_downloadables_url() {
        let err = preflight_download(&["https://booth.pm/downloadables/12345".to_string()], None)
            .unwrap_err();
        assert_eq!(
            err,
            "暂不支持该 BOOTH 下载链接，请改用商品页链接或裸 ID：https://booth.pm/downloadables/12345"
        );
    }

    #[test]
    fn preflight_rejects_mixed_valid_item_and_bad_deeplink() {
        let items = vec![
            "https://booth.pm/ja/items/7437723".to_string(),
            BAD_DEEPLINK_URL.to_string(),
        ];
        let err = preflight_download(&items, Some("https://muffin.booth.pm/")).unwrap_err();
        assert!(err.contains("client"));
        assert!(!err.contains("7437723"));
    }

    #[test]
    fn preflight_joins_multiple_errors() {
        let items = vec![BAD_DEEPLINK_URL.to_string(), PAID_HANDOFF_URL.to_string()];
        let err = preflight_download(&items, None).unwrap_err();
        assert!(err.contains("；"));
        assert!(err.contains("client"));
        assert!(err.contains("付费或已购"));
    }

    #[test]
    fn preflight_rejects_empty_target() {
        assert_eq!(
            preflight_download(&[], None),
            Err(EMPTY_TARGET_ERR.to_string())
        );
        assert_eq!(
            preflight_download(&["   ".to_string()], None),
            Err(EMPTY_TARGET_ERR.to_string())
        );
        assert_eq!(
            preflight_download(&["https://example.com/items/9999999".to_string()], None),
            Err(EMPTY_TARGET_ERR.to_string())
        );
    }

    #[test]
    fn file_passthrough_keeps_order() {
        let files = vec!["a.zip".to_string(), "b.zip".to_string()];
        assert_eq!(expand_directories(&files), files);
    }

    #[test]
    fn directory_expands_recursively_and_skips_system_files() {
        let tmp = std::env::temp_dir().join(format!("bvt-expand-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join("sub")).unwrap();
        std::fs::write(tmp.join("x.zip"), b"x").unwrap();
        std::fs::write(tmp.join("desktop.ini"), b"d").unwrap();
        std::fs::write(tmp.join("Thumbs.db"), b"t").unwrap();
        std::fs::write(tmp.join("sub").join("y.package"), b"y").unwrap();

        let out = expand_directories(&[tmp.to_string_lossy().into_owned()]);
        let mut rel: Vec<std::path::PathBuf> = out
            .iter()
            .map(|s| {
                let p = Path::new(s);
                p.strip_prefix(&tmp)
                    .map(Path::to_path_buf)
                    .unwrap_or_default()
            })
            .collect();
        rel.sort();
        let rel: Vec<String> = rel
            .iter()
            .map(|p| {
                p.components()
                    .map(|c| c.as_os_str().to_string_lossy())
                    .collect::<Vec<_>>()
                    .join("/")
            })
            .collect();
        assert_eq!(rel, vec!["sub/y.package".to_string(), "x.zip".to_string()]);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn directory_skips_symlinks() {
        let tmp = std::env::temp_dir().join(format!(
            "bvt-expand-link-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("real.zip"), b"r").unwrap();
        std::os::unix::fs::symlink(&tmp, tmp.join("loop")).unwrap();
        std::os::unix::fs::symlink(tmp.join("real.zip"), tmp.join("alias.zip")).unwrap();
        let out = expand_directories(&[tmp.to_string_lossy().into_owned()]);
        let names: Vec<_> = out
            .iter()
            .filter_map(|s| Path::new(s).file_name())
            .map(|n| n.to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["real.zip".to_string()]);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn inspect_intake_paste_rejects_plain_text() {
        for text in [
            "hello world",
            "今天天气不错",
            "foo",
            "https://example.com",
            "https://booth.pm",
        ] {
            let pending = crate::deeplink::PendingDeeplinks::default();
            let got = inspect_intake_paste_with(&pending, false, text.to_string()).unwrap();
            assert!(!got.recognized, "纯文本不应被识别：{text}");
            assert!(got.item_text.is_empty());
            assert_eq!(got.shop, None);
            assert!(got.deeplink_notices.is_empty());
            assert!(got.errors.is_empty());
        }
    }

    #[test]
    fn inspect_intake_paste_recognizes_item_shop_and_deeplink() {
        let pending = crate::deeplink::PendingDeeplinks::default();
        let item = inspect_intake_paste_with(
            &pending,
            false,
            "https://booth.pm/ja/items/7437723".to_string(),
        )
        .unwrap();
        assert!(item.recognized);
        assert_eq!(item.item_text, "https://booth.pm/ja/items/7437723");
        assert_eq!(item.shop, None);

        let pending = crate::deeplink::PendingDeeplinks::default();
        let shop =
            inspect_intake_paste_with(&pending, false, "https://myshop.booth.pm/items".to_string())
                .unwrap();
        assert!(shop.recognized);
        assert!(shop.item_text.is_empty());
        assert_eq!(shop.shop.as_deref(), Some("myshop"));

        let pending = crate::deeplink::PendingDeeplinks::default();
        let _ = pending.take_pending_notices();
        let dl = inspect_intake_paste_with(
            &pending,
            false,
            "https://booth.pm/downloadables/12345678/deeplink?client=booth-library-manager&variation_id=7654321".to_string(),
        )
        .unwrap();
        assert!(dl.recognized);
        assert!(dl.item_text.is_empty());
        assert_eq!(dl.shop, None);
        assert_eq!(dl.deeplink_notices.len(), 1);
    }
}
