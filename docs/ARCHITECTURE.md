# booth-vault-toolhub 架构与开发指南

> 本文档面向希望理解、扩展或接手本仓库的开发者与 Agent。
> 与 README.md（总览）、AGENTS.md（规则与行为契约）互补，本文侧重「系统如何运转」。
> 更新日期：2026-08-17

## 一、系统总览

booth-vault-toolhub 是统一的 BOOTH 素材工具链：下载免费商品、按 ID 归档整理、按文件名搜索、巡检文件夹完整性。技术栈为 **Rust（Tauri v2 + React 19）**，由两个历史 Python 项目（booth-keeper 桌面端、booth-free-collector 下载器）合并重写而来。

核心设计是**三端共享单一引擎**：

```
┌────────────────────────────────────────────────┐
│  GUI (Tauri + React)    CLI (clap)    MCP (rmcp) │
│  └──────────────────────┬───────────────────────┘
│                         ▼
│            ┌────────────────────────┐
│            │      engine crate      │  业务逻辑唯一事实源
│            └───────────┬────────────┘
│                         ▼
│            ┌────────────────────────┐
│            │  booth-shell (CLI 入口) │  跨平台分发
│            └─────┬────────────┬─────┘
│                  ▼            ▼
│         ┌──────────────┐ ┌──────────────┐
│         │  shell/win   │ │  shell/mac   │  平台专属能力
│         └──────────────┘ └──────────────┘
└────────────────────────────────────────────────┘
```

- **engine**：全部业务逻辑（下载/整理/搜索/巡检/配置/网络），跨平台，是唯一事实源。
- **CLI / MCP / GUI**：仅做薄封装与交互适配，不承载业务逻辑。
- **booth-shell**：文件夹图标 CLI 通用入口，按平台分发到 `shell/win`（包 `shell-win`）或 `shell/mac`（包 `shell-mac`）。
- **shell/win**：Windows 专属的文件夹图标三件套（`#[cfg(windows)]`），其他平台不编译。
- **shell/mac**：macOS Finder 文件夹图标（`#[cfg(target_os = "macos")]`），osascript 调 AppKit。
- **平台门控**：Windows 逻辑收敛在 `shell/win`，macOS Finder 图标在 `shell/mac`；Linux 无文件夹图标，退化为无图标功能。

## 二、仓库布局

```
booth-vault-toolhub/
├── README.md          ← 项目总览（功能/构建/使用）
├── AGENTS.md          ← 唯一开发者指南（规范/契约/警告事项）
├── docs/              ← 本文档（架构与开发指南）
├── engine/            ← 核心引擎 crate
├── shell/             ← 平台专属文件夹图标库
│   ├── win/           ← shell-win：Windows 图标三件套（仅 Windows）
│   └── mac/           ← shell-mac：macOS Finder 文件夹图标（仅 macOS）
├── booth-cli/         ← `booth` 二进制：全部子命令 + `booth mcp` stdio server
├── booth-shell/       ← 文件夹图标 CLI 通用入口（按平台分发 shell/win 或 shell/mac）
├── booth-mcp/         ← 零依赖兼容转发壳（转发到 `booth mcp`，纯 std）
├── booth-dict/        ← 空壳 crate：只把 lindera-ipadic 的 build.rs 编进来，产出外置 ipadic 词典
├── gui/               ← Tauri v2 + React 19 桌面应用
│   ├── src/           ← React 前端
│   └── src-tauri/     ← Rust 后端（Tauri commands）
└── skills/booth/      ← Agent 技能包（SKILL.md + MCP 配置）
```

## 三、engine 模块指南

模块清单（`engine/src/lib.rs`），职责与关键入口：

| 模块 | 职责 | 关键接口 |
|------|------|----------|
| `config` | 应用配置：加载/字段级合并/代理三态解析 | `load_config` / `resolve_proxy` / `default_rate_limit_secs` |
| `session` | 构建 HTTP 会话（Cookie Jar、代理、UA） | `make_session` |
| `http` | HTTP 封装：403/429 指数退避、重试上限 | `get`（退避逻辑，封顶 `MAX_BACKOFF_SECS`） |
| `download` | 免费商品下载：断点续传、假文件校验、限速 | `download_one` |
| `deeplink` | BOOTH deeplink 单文件下载：模型 B Cookie 兑换（302 handoff/`dlurl`）、`*.booth.pm` 白名单、`301` 过期重取（最多 1 次）、付费守卫（元数据缺失默认拒绝）与单文件归档 | `parse_deeplink` / `validate_download_url` / `exchange_deeplink` / `download_deeplink` |
| `download_input` | 下载输入解析（CLI/MCP/GUI 共用）：`items`/`shop` → 商品 ID、合法 deeplink（https / `booth-vault-toolhub://` / handoff）与店铺；非法/越界/付费 `order_id` fail-closed | `parse_download_input` / `resolve_download_request` / `resolve_or_message` |
| `id` | 商品 ID 与店铺子域解析（文件名 7 位 ID / 文本散链）；`parse_discrete` 委托 `download_input`（URL 按 BOOTH path、裸 ID 只扫 URL span 外） | `parse_discrete` / `extract_id` / `shop_subdomain` |
| `organize` | 归档整理：压缩包 → 按 ID 分类目录 + 封面/图标 | `organize_archive` / `default_icon_fn` |
| `search` | 按名搜索 BOOTH + 店铺翻页抓取 ID | `search_booth` / `crawl_item_ids` |
| `clean` | 文件名清洗（查询候选策略） | `sanitize_query` |
| `norm` | 名称归一化（macOS NFD 兼容） | — |
| `classify` | 商品分类（`CATEGORY_MAP`，56 键固化） | — |
| `score` | 搜索结果评分与歧义判定 | — |
| `cover` | 封面文件识别（HTML 伪装判定） | `looks_html` |
| `audit` | 完整性巡检：三件套缺失检测与修复建议、版本巡检（联网比对官方版本）、macOS Finder 图标检查 | `audit_tree_with_fix` / `scan_library` / `version_audit_with_progress` |
| `fetch` | 抓取与响应解析（BOOTH DOM `data-product-id`） | — |
| `update` | 工具自更新检查 | `check_update` |

**扩展准则**：新业务逻辑一律进 engine 对应模块；若属新领域，新建模块并在 `lib.rs` 声明。GUI/MCP 不直接实现业务。

**ipadic 词典（外置）**：`kana` 模块运行期加载词典目录（`BOOTH_IPADIC_DIR` → exe 同目录 `dict/ipadic`
→ macOS `../Resources/dict/ipadic`），缺失时 `reading_variants` 返回空、退回原词检索。
词典目录由 `booth-dict` + `.github/scripts/build-ipadic.mjs` 构建期产出，随安装器/便携版分发
（见 AGENTS.md 警告 #22）。

## 四、三端接入点

### CLI（`booth-cli/src/commands.rs`）

- clap 子命令：`download` / `organize` / `search` / `audit` / `update` 等。
- 契约：统一提供 `--json` 结构化输出 + 语义化退出码（见第五节），供 MCP 与脚本可靠判断成败。

### MCP（`booth-cli/src/mcp/tools.rs`，入口 `booth mcp`）

- rmcp stdio server，工具与 CLI 命令一一对应，JSON 输入输出与 CLI 一致。
- 复用 `engine` 全部逻辑，限速策略在 engine 内部保证，MCP 层不绕过。
- `booth-mcp` 是零依赖转发壳（纯 std）：定位同目录 / PATH 的 `booth` 并转发 `mcp` 参数，stdout 不写任何字节。

### GUI（`gui/src-tauri/src/` + React 前端）

- Tauri command 仅做编排：入参校验 → 调用 engine → 通过 `Channel<ProgressEvent>` 流式回传进度。
- **长任务模式**：立即返回 `task_id`，工作放入后台线程；前端用 `TaskRegistry` + `AtomicBool` 协作式取消。
- **单实例与深链启动路由（`lib.rs` / `deeplink.rs` / `protocol_reg.rs`）**：
  - **插件注册顺序**：`tauri-plugin-single-instance`（启用 `deep-link` feature）必须是第一个插件，其次 `tauri-plugin-deep-link`，再挂其余插件；`register_location()` 移入主实例 `.setup()`，避免二次实例触发冗余副作用；关闭主窗仍走 `app.exit(0)` 以触发 `cleanup_before_exit` 释放单实例锁（严禁改 `std::process::exit`）。
  - **三路统一收口**：冷启动（`deep_link().get_current()` + Windows 补扫 `std::env::args()` 以承接 opt-in 动态协议）、运行中二次实例转发（`on_open_url` + `single-instance` 回调）、macOS `RunEvent::Opened`，统一进 `PendingDeeplinks` 做 3 秒指纹去重（仅存不可逆哈希，不留原 URL）与前端就绪前队列暂存。
  - **零密文过 IPC**：壳层 URL 校验完全委托 `engine::deeplink`（默认仅放行 `booth-vault-toolhub://`；`booth-library-manager://` 仅在配置 `allow_official_protocol_takeover = true` 时放行；其余 scheme、控制字符、CR/LF、NUL、私网/localhost 一律脱敏拒绝）。通过校验的 `DeeplinkInput`（含 `SecretUrl`）驻留 Rust 内存并分配单次短生命周期不透明令牌，前端仅收 `DeeplinkSummary` 脱敏摘要并在弹窗确认后调用 `confirm_deeplink_download` 复用 `ProgressEvent` 管线。
  - **debug 日志防泄漏提醒（SI-2）**：`tauri-plugin-deep-link` 在 debug 构建对未配置 scheme 会 `tracing::warn!` 原文 URL，GUI 侧禁止安装无过滤的 `tracing` 订阅器到 `tauri_plugin_deep_link` target。
  - **协议注册与清理**：`tauri.conf.json` 仅声明 `booth-vault-toolhub`；严禁调用插件 `unregister()`（会无条件删 HKLM+HKCU）。Windows 运行期 opt-in 接管（官方 `booth-library-manager://` 与便携版 `booth-vault-toolhub://`）由 `protocol_reg.rs` 仅写 `HKCU`，写前原子备份原键值到用户配置目录 `protocol-registry-backup.json`，关闭/反注册时精确恢复或仅在 command 指向本 exe 时清理。MSI `RegisterToolhubLocation` 置 `Permanent="yes"` 并由 `main.wxs` 的 `RemoveToolhubLocation` 按值比对清理 `BOOTHVAULT_TOOLHUB`，与 NSIS 对齐，防止卸载误删便携版路径。
  - **平台支持边界**：首期支持 Windows（安装版 + 便携版 opt-in）与 macOS（仅通过打包 `Info.plist` 注册自建协议，不支持运行期注册，且 `--no-sign` 未签名包需安装到 `/Applications` 并经系统放行）；Linux 暂不支持。
- 前端页面：下载（LinksPage）、整理（DragDropPage）、搜索（SearchPage）、库存（LibraryPage）、巡检（AuditPage）、设置（SettingsPage），全局弹窗含 `DialogHost` 与 `DeeplinkDialog`。

## 五、行为契约（节选自 AGENTS.md，改动须重新验证）

- **退出码**：`0` 成功 / `1` 有失败 / `2` 致命。
- **限速**：0.5~0.8s 间隔，三端统一，不得绕过（防 BOOTH 风控）。
- **代理三态**：配置文件 `proxy` > 环境变量 `HTTPS_PROXY`（无缺省回退）> reqwest 系统默认。禁止硬编码个人代理。
- **评分权重**：名称命中 +100 / 规范名命中 +100 / 词级部分匹配 +20 / 过长惩罚 −10；歧义阈值分差 <30。
- **完整性契约**：归档目录须 cover.jpg + .folder_icon.ico + desktop.ini 三件套齐全，巡检可自动修复。
- **假文件校验**：头 256 字节魔数判定 HTML 伪装（未登录返回登录页伪装文件）。
- **HTML 绑定**：解析依赖 BOOTH DOM `data-product-id`，BOOTH 改版即崩；JSON 接口作降级兜底。
- **文件编码**：desktop.ini 写 UTF-8 无 BOM；模板文件保持 ASCII（makensis/candle 按 ANSI 读取）。

## 六、关键决策记录（ADR）

| # | 决策 | 理由 |
|---|------|------|
| 1 | 三端共享 engine crate | 避免 CLI/MCP/GUI 行为漂移，单一事实源，一处修改三端生效 |
| 2 | 自更新用 HTML 重定向法（GET `/releases/latest` 解析 302） | 不消耗 GitHub API 配额，规避 60 次/小时限流；API 兜底 + 403/429 指数退避 |
| 3 | 403 退避仅限 GitHub 域 | BOOTH 域 403 为 Cloudflare 风控/登录页伪装，重试无益反增批量延迟 |
| 4 | 退避封顶 `MAX_BACKOFF_SECS=32` | 杜绝 Retry-After 极端值导致的无限 sleep |
| 5 | Windows 图标逻辑收敛 `shell/win`（shell-win）crate + cfg 门控；macOS 在 `shell/mac`（shell-mac）；booth-shell 统一 CLI 入口 | 平台差异隔离，engine 保持跨平台纯净 |
| 6 | 评分不偏置免费（除非 `prefer_free`） | 免费偏置会把付费商品错配到同名免费兄弟 |
| 7 | 三二进制不挂 `bundle.externalBin`，由 `stage-cli.mjs` 钩子生成安装器片段 | 规避编译期 sidecar 强制存在与 stage-cli 时序冲突 |
| 8 | 无 manifest，纯文件系统推导归档状态 | 存在+非空+非 HTML 伪装即有效，扫描幂等 |
| 9 | BOOTH deeplink 采用模型 B 主路径（离线扩展 + `booth-vault-toolhub://`）+ 官方 BLM 协议 opt-in 接管，MSRV 升至 `1.90`（[ADR-0001](./adr/0001-deeplink-credential-model.md)） | E4-3 实测最小权限 `fetch` 撞 `ERR_UNSAFE_REDIRECT` 排除模型 A；E1 实测 `302` 直出 handoff/`dlurl`、`301` 判过期、重取全通；v1.1 修订自建 scheme 为全名 `booth-vault-toolhub://`；唯一真源见 [docs/adr/README.md](./adr/README.md) |

## 七、开发工作流

### 常用命令

```bash
cargo build                        # 构建
cargo test                         # 测试（纯函数层单测先行）
cargo clippy --all-targets --all-features   # lint（提交前必须过，CI 用 -D warnings）
cargo fmt --check                  # 格式检查
cargo run --bin booth -- <download|organize|search|audit> --help
cd gui && npm run tauri dev        # GUI 开发
```

### 提交规范

- 提交信息用**中文**：`<type>: <中文描述>`（feat/fix/docs/refactor/test），一行简明。
- 提交前必须通过：`cargo fmt` + `cargo clippy` + `cargo test`。
- 不提交密钥、Cookie、token（`.gitignore` 已覆盖 `cookie*`、`*.part` 等）。
- 硬编码用户路径一律参数化，禁止写死。

### CI 门禁（`.github/workflows/ci.yml`）

- `encoding`：文件编码检查（BOM/非 UTF-8）。
- `windows`：x64 / x86 / arm64 三架构构建 + 测试。
- `portable`：Linux 与 macOS 的 engine 层测试（Linux 失败不阻塞，macOS 为正式门禁）。
- 合入 master 走 PR + review，不直推。

### 里程碑

M1–M6 已完成（引擎纯函数层 → 网络层 → Shell 图标 → CLI → MCP → GUI）；M7 收敛发布进行中（技能包/打包/回归）。
