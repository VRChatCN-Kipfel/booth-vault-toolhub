# AGENTS.md

> 本文件是唯一开发者指南：工程规范、行为契约、架构、技术选型、警告事项。
> 面向所有在本仓库工作的 agent 与开发者。任务目标与范围见 `README.md`。

## 工作区结构

```
booth-vault-toolhub/
├── README.md              ← 项目总览（功能/架构/使用/构建）
├── AGENTS.md              ← 本文件（规则 + 行为契约 + 警告）
├── .gitignore
├── engine/                ← 核心引擎 crate（三端共享单一事实源）
├── shell/                 ← 平台专属文件夹图标库
│   ├── win/               ← shell-win：Windows 图标三件套（仅 Windows）
│   └── mac/               ← shell-mac：macOS Finder 文件夹图标（仅 macOS）
├── booth-cli/             ← `booth` 二进制：全部子命令 + `booth mcp` stdio server
├── booth-shell/           ← 文件夹图标 CLI 通用入口（按平台分发 shell/win 或 shell/mac）
├── booth-mcp/             ← 零依赖兼容转发壳（转发到 `booth mcp`，纯 std）
├── booth-dict/            ← 空壳 crate：只把 lindera-ipadic 的 build.rs 编进来，产出外置 ipadic 词典
├── gui/                   ← Tauri v2 + React 19 桌面应用
└── skills/booth/          ← Agent 技能包（SKILL.md + MCP 配置）
```

## 语言与技术栈

- Rust（MSRV 1.90）+ React/TypeScript + Tauri v2。
- 三端（CLI/MCP/GUI）共享 `engine` crate，行为一致，避免双引擎漂移。
- GUI 的 `gui/src-tauri/src/commands.rs` 只做编排（async command + Channel 进度 + 协作式取消），不含业务逻辑。

## 架构铁律

- 引擎与界面分离：业务逻辑只进 `engine`，绝不埋进 GUI 进程。
- CLI 是 agent 能力的"官道"：只要 CLI 在，SKILL.md 技能、agent 调用方式原样保留。
- 平台门控：Windows 专属逻辑收敛在 `shell/win`（包 `shell-win`）；macOS Finder 图标在 `shell/mac`（包 `shell-mac`）；`booth-shell` 是跨平台通用入口，按平台分发；Linux 无文件夹图标。

```
┌──────────────────────────────────────────────────────────┐
│  GUI (Tauri+React)       CLI (clap)        MCP (rmcp)    │
│  └─────────────────────────┬───────────────────────────┘ │
│                            ▼                             │
│   ┌──────────────────────────────────────────────────┐   │
│   │                   engine crate                   │   │
│   │  fetch / query / vault / daemon / organize / …   │   │
│   └────────────────────────┬─────────────────────────┘   │
│                            ▼                             │
│   ┌──────────────────────────────────────────────────┐   │
│   │  booth vault-daemon（单 exe 隐藏子命令 · 常驻）    │   │
│   │  独占 vault.redb / http-cache.redb /              │   │
│   │  library-index.json（interprocess local socket）  │   │
│   └──────────────────────────────────────────────────┘   │
│                            ▼                             │
│   ┌──────────────────────────────────────────────────┐   │
│   │              booth-shell (CLI 入口)               │   │
│   └──────────────┬──────────────────┬────────────────┘   │
│                  ▼                  ▼                    │
│          ┌──────────────┐   ┌──────────────┐             │
│          │  shell/win   │   │  shell/mac   │             │
│          └──────────────┘   └──────────────┘             │
└──────────────────────────────────────────────────────────┘
```

## 常用命令

```bash
cargo build                 # 构建
cargo test                  # 单测（纯函数层必须先行）
cargo clippy --all-targets --all-features   # lint（提交前必须过）
cargo fmt --check           # 格式检查
cargo run --bin booth -- <download|organize|search|audit> --help
cd gui && npm run tauri dev # GUI 开发
```

- 提交前必须跑：`cargo fmt` + `cargo clippy` + `cargo test`。
- 若无法确定正确命令，先问用户，而不是猜。

## 协作与流程

- **勤派 subagent**：代码库探索、并行研究、可独立拆分的子任务，优先用 Task 工具派发，主 agent 专注主流程；完成后汇总精简结论。

## 编码规范

- **禁止添加注释**，除非是警告事项/行为契约说明（描述"为什么"而非"抄自哪"）。
- 模仿现有代码风格；新代码遵循 crate 内已有约定。
- 提交信息用**中文**，格式：`<type>: <中文描述>`（type: feat/fix/docs/refactor/test），一行简明。
- 硬编码用户路径（如 `G:\Lin_File\BOOTH`）一律参数化，不得写死。
- 不提交密钥、Cookie、token；`.gitignore` 覆盖 `cookie*`、`*.part`、`desktop.ini`、`manifest_*.json`。

## 行为契约（线上调优结果，改动须重新验证）

> 这些数字/规则是线上验证过的行为契约。改动会影响整理/搜索结果准确性，须重新验证后才能改。

### 评分与清洗

- 评分权重：名称归一化命中 `+100`、规范名命中 `+100`、词级部分匹配(≥3字符) `+20`、BOOTH 次序微权 `max(0, 10-idx*2)`、过长惩罚 `-10`。
- 歧义阈值：最优与次优分差 `<30` 判歧义；同名不同价必报歧义。
- 单结果也须名称命中，否则解 .unitypackage 资源名二次验真。
- 3 处环视正则（ID 边界×2、驼峰拆词）用 `fancy-regex`，不得改用标准 `regex` 改变行为。
- `sanitize_query` 7 层候选策略（下划线→空格/去括号/驼峰拆词/纯日文主体/去版本号/去尾部中文/最长 ASCII 段/去 VRChat 停用词），逐条实现不得"优化"。
- 评分不偏置免费（免费偏置会把付费商品错配到同名免费兄弟）——除非明确要求 prefer_free。
- `CATEGORY_MAP` 已去重固化（56 键），任何修改必须同步 GUI/CLI/MCP 三端。

### 限速与输出

- 限速 0.5~0.8s，GUI/CLI/MCP 三端统一，不得绕过（防 BOOTH 风控）。**BVT 2.0 补齐队列**在 `vault-daemon` 内单点调用 `download::sleep_rate_limit`；CLI / MCP 的下载与检索仍按现行契约各自 sleep，与 daemon 补齐队列叠加为已知边界（M1 不做跨进程限速令牌）。
- 统一 CLI 必须提供结构化输出（`--json`）与语义化退出码（0 成功/1 有失败/2 致命），MCP 依赖它判断成败。
- 网络代理为**配置项**，不得硬编码个人代理地址。优先级：配置文件 `proxy` > `HTTPS_PROXY`（无缺省回退）> reqwest 系统默认（Windows 读系统代理注册表）。
- 自更新检查（`update_check`）多通道契约：**Atom feed（`releases.atom`）为主**（无 API 配额限流，成熟库 feed-rs 解析），HTML 重定向 + API 作兜底。所有通道显式超时（20s），防单入口挂起；代理/直连 client 去重（`use_proxy=false` 时只发一次）。失败区分「网络不可达」与「仓库无 Release」两种 error 文案。内置 gh-proxy 类镜像（`MIRRORS`）**仅用于下载阶段**，查版本阶段不发起镜像请求（实测镜像对 feed 全 403）。
- **下载失败留痕**：任何失败（传输 / 假 HTML / 结构损坏 / rename）统一走 `download::fail` —— 默认清理 `{dest}.part` 并上报；仅当 `keep_failed_downloads` 开启（配置项 / CLI `--keep-failed` / MCP `keep_failed` / 设置页）才保留，错误串附绝对路径。**保留件不产生续传能力**（两条下载路径都是 `File::create` 从头写，重试即截断重来），价值仅在于取证；全仓无自动回收，长期开启会持续占用空间。
- **落盘前须过结构校验**：`rename` 前对 `.part` 跑 `integrity::package_health_of`（按目标扩展名分派，因为扩展名在目标名上、内容还在临时文件里），损坏即走 `fail()` 不落盘。否则坏包会静默落地，直到下一轮 `is_locally_valid` 才发现要重下——届时 `.part` 已不在，留痕开关够不着。
- **权威库与守护进程契约（BVT 2.0：`vault.redb` + `vault-daemon`）**：
    - **adb-server 单写者模型**：`vault.redb`（元数据/覆写/合集/排序）与 `http-cache.redb`（HTTP 内容缓存）及 `library-index.json` **均由 `booth vault-daemon`（隐藏入口子命令，不新增二进制）常驻独占**。GUI / CLI / `booth mcp` 启动后一律**先探测、连不上才拉起、握手校验、绝不直开**任何 `.redb` 文件。协议、客户端与 daemon 实现全部收敛在 `engine/src/daemon.rs` 与 `engine/src/vault.rs`，三端只做编排，不得各写 IPC。
    - **端点与安全**：统一用 `interprocess` 2.4 的 `GenericFilePath`（不用 `GenericNamespaced`）：Windows 为 `\\.\pipe\booth-vault-toolhub-<hex>`（SDDL 仅放当前用户）；Unix 为 `{config_dir}/daemon.sock`（父目录 `0700` + `mode(0o600)`；macOS 不支持 `mode()`，用 `umask(0o077)` 兜底；Linux 与 macOS 共用 `#[cfg(unix)]`）。必须显式 `.reclaim_name(false)` 与 `.try_overwrite(false)`，抢不到端点立即零副作用退出。帧格式为 `u32` 小端长度前缀 + JSON（上限 32 MiB），**严禁传输 Cookie / `dlurl` / token**。
    - **Windows stdio 兼容**：拉起 daemon 必须 detached 且 stdin/stdout/stderr 全 `Stdio::null()`（Windows 用 `CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_UNICODE_ENVIRONMENT`，Unix 用 `setsid`），诊断只写 `{config_dir}/daemon.log`（5 MiB 轮转），绝不污染 `booth mcp` 的 JSON-RPC stdout。
    - **HTTP 缓存归属**：`http-cache.redb` 搬入 daemon（`ExclusiveWriter`，全机一份缓存）；客户端不得再调用 `cache::shared()` / `Cache::open`。`http_v3` 表、`Scope`（只存登录态 SHA-256 前 16 位）、TTL（商品 6h / 页面 10min）与 `--no-cache`（`ttl == 0` 既不读也不写、不经 daemon）语义不变。`booth cache stats|clear` 经 daemon 执行。
    - **`vault.redb` 绝不自动销毁**：不同于 `cache.rs` 改名 `.corrupt` 重建的先例，`vault.redb` 打开失败必须报错并给可操作提示，**绝不自动删除、改名或重建**（会丢用户覆写与合集）；只有 `booth vault check` 显式诊断确证损坏后，才走「备份原文件 → 用户确认 → 新建空库 → 重新迁移」，并告知覆写与合集不可从磁盘恢复。
    - **生命周期与备份**：daemon 不设空闲超时，退出 GUI/CLI **不停止** daemon；显式查看/停止走 `booth vault daemon status|stop`。MSI / NSIS 模板通过 `StopVaultDaemon` 在卸载/升级前终止 daemon（**四可选组件契约不变**）。daemon 运行期勿直接拷贝或用同步盘同步 `vault.redb` / `http-cache.redb`；备份请用 `booth vault export` 或先 `daemon stop`。
    - **`collections.json` 与 `vault.redb` 合集边界**：`engine/src/collections.rs` 的 `collections.json`（个人 `watch` 关注 / `own` 已购清单）与 `vault.redb` 的 `VaultList`（手动/智能合集）是两套独立数据，**不迁移、不覆盖、不合并**。
    - **结构化查询与 `norm_query`**：`engine/src/query.rs` 三端共用（语法错误直接报错，不静默降级为纯文本子串）。查询归一化走 `norm::norm_query`（先 `unicode-normalization` NFC 再 `norm_wide`），**不改** `norm` / `norm_wide` 既有契约。
- **库存列表索引降级与遍历契约**：`vault.redb` 是 2.0 唯一权威；`library-index.json`（`audit::list_library_cached`）降级为**迁移源 + 首屏降级读源**，仍以分类目录 `mtime_ns` 为指纹、temp + rename（`write_index_atomic`）写盘，但**写者收敛为 daemon 唯一一个**（GUI 启动预热线程改为请求 daemon 刷新）。
    - **结果集必须与 `scan_library` 一致**（差分测试 `cached_matches_scan_library` 守着）。以下三处语义**不可为提速而省略**——省掉任何一处都是静默少列，且不报错：递归（丢了会让嵌套商品目录整条消失，而 `audit` / `version_audit` 仍列得出）、`path.is_dir()`（`DirEntry::file_type()` 不跟随重解析点，实测对 Windows junction 返回 `is_dir=false`，把另一块盘的库 junction 进来时该库显示 0 件）、`is_hidden`（否则带隐藏属性的商品目录会被列出）。`audit::{walk_library_dirs, root_key_of, is_hidden}` 为 `pub(crate)`，供 `vault.rs` 直接复用，避免双份遍历。
    - 提速来源是**不做与结果无关的工作**：三件套 `exists`（封面/图标/ini）与 `extract_version_tag`（已提进 `OnceLock`）。**不得反过来省掉 `is_dir` / 递归 / `is_hidden`**——那三样决定结果集。
    - 索引条目必须存**真实目录名**（`CachedItem.dir` / `ItemMeta.dir_rel`）：`ID_DIR_RE` 的分隔符类含全角空格、全角连字符、日文长音且可重复，按 `{id}_{name}` 拼出的路径会指向不存在的目录。缺该字段的旧索引会被判为不可解析而整体丢弃（退化成全扫），这是刻意的不兼容。
    - 索引与库文件一律落在**用户配置目录**（`config::library_cache_path()` / `vault.redb` / `http-cache.redb`），**不得写进 BOOTH 库**——库是只读资产。
    - **Junction 安全边界**：封面协议（`booth-vault-toolhub-cover://`）与预览图提取拒绝 `..`、NUL、控制字符与逃出库根的符号链接；把另一块盘的库 junction 进库根时视为库内，不得误拦。
    - 已知边界：分类目录**内部**的深层变化不改变该目录 mtime，不会被自动察觉；`force` / `--refresh` 为兜底。换库根时按缓存里的 `root` 字段判定不复用。

### GUI 与桌面交互契约（BVT 2.0）

- **四主题八配色**：`sumo`（素墨/霜白，默认，`mode: 'system'`）、`zhuyin`（朱印）、`liujin`（鎏金）、`guwen`（古纹）× 亮 / 暗；花纹资源在 `gui/public/motifs/{theme}-sidebar[-dark].jpg`。
- **毛玻璃与平台分流**：`html[data-platform]` 是唯一分流依据（`gui/src/lib/platform.ts` 单一 `platform()`）。Win/Linux 走 CSS `backdrop-filter`；**macOS 显式 `backdrop-filter: none !important`**（不依赖 `@supports`），材质走原生 `tauri-plugin-liquid-glass`。
- **减弱动画契约**：`prefers-reduced-motion: reduce` 下 `--bvt-anim` 保持 `1`，位移/缩放/模糊归零（`0.01ms`），`opacity` 固定 `80ms linear` 淡入。
- **拖拽与窗口**：`tauri.conf.json` 保留 `dragDropEnabled: true` 承接系统文件拖放；站内拖拽统一走 `@dnd-kit`（禁用 HTML5 DnD）；BOOTH 链接改走粘贴（`Ctrl+V`）。
- **可选托盘与本地剪贴板识别（默认全关）**：`tray_enabled` / `close_to_tray` / `clipboard_enabled` 默认均为 `false`。`lib.rs` 的 `CloseRequested` 仅在托盘与关闭到托盘同时开启时 `prevent_close()` + 隐藏主窗；彻底退出一律走 `tray::perform_clean_exit` → `app.exit(0)`（释放单实例锁）。剪贴板监听纯内存解析（Windows `AddClipboardFormatListener` / Unix 轮询），非 BOOTH 链接立刻丢弃、零落盘零联网、忽略应用内自复制（15s），绝不静默自动下载。第二窗口 `toast` 仅获 `capabilities/toast.json` 最小权限集。
- **扩展资源打包**：`gui/scripts/stage-cli.mjs` 打包 `extension` 至 `gui/src-tauri/binaries/extension`，经 `tauri.conf.json` 的 `bundle.resources` 映射为 `extension`；设置页通过本地回环服务 `extension_server.rs`（`127.0.0.1:0`）提供安装引导、油猴脚本分发与连通性 ping（浏览器扩展上报真实浏览器名与主版本，油猴上报管理器名与版本）。

### 版本注入契约（CI/发布线）

- 仓库默认版本 `0.0.0`（本地开发占位）；`update::local_version()` 对 `0.0.0` 显示为 `Nightly Build`。
- **CI 编译前注入**（`ci.yml`）：tag 触发用 tag 版本（去 `v`）；非 tag 用最近 tag + `-{shorthash}` 或分支名清洗（`/`→`-`、非 ASCII/连续 `-` 压缩） + `-{shorthash}`。非 tag 同时设 `BUILD_SOURCE=branch`（`engine/build.rs` 写 `BOOTH_BUILD_SOURCE`），`update::cmp_version()` 据此恒按 `0.0.0` 比较，分支构建恒提示正式版可更新（防分支数字误判已最新）。
- **release 打包前注入**（`release.yml`）：用 `version.txt`（CI tag 触发写入）或 `workflow_dispatch` 输入 tag 注入根 Cargo.toml，`BUILD_SOURCE=tag`（真实版本比较）。
- 版本号必须合法 semver（Cargo/Tauri 强校验，实测拒绝中文、`/`、反斜杠）；非 ASCII 分支名只保留 ASCII 清洗后片段。
- `tauri.conf.json` 不设 `version` 字段（fallback 到 Cargo.toml，一处注入全链生效）。
- **禁止**硬编码 `v0.1.0` 兜底 tag；无 tag 时不创建 Release。
- **Tauri 版本一致性门控**（`ci.yml` 的 `tauri-version` job，脚本 `.github/scripts/check-tauri-versions.sh`）：
  `gui/package-lock.json` 里 `@tauri-apps/{api,plugin-*}` 的解析版本，必须与 `Cargo.lock` 中
  `tauri` / `tauri-plugin-*` 的 crate **同 major.minor**——这正是 `tauri build` 自身的判据。
  本 CI 从不执行 `tauri build`（只跑 fmt/clippy/test/前端构建），所以漂移在 PR 阶段不可见，
  只能靠这道门控提前拦。`gui/package.json` 里这些包一律用 `~X.Y` 而非 `^`，避免 dependabot
  升了 npm 侧却没升 crate 侧（2026-11-18 即因此让 master 的 release 连续失败 4 次，5 对同时不符）。
  升 Tauri 全家桶时 **`Cargo.toml` 与 `package.json` 必须同一次改动**。

## 警告事项（血泪坑，防回归）

### Windows Shell / 图标

1. **装饰 Unicode 目录名 → Explorer 永久拒读 desktop.ini**：逐字符过滤 emoji（0x1F300-0x1F9FF、0x2000-0x27BF、0x2B0-0x2FF、0x2070-0x209F）及 Mn/Me/Cn 类，保留 ASCII/中日韩/全角，截断 80。
2. **宽幅封面非正方形 ICO**：先贴 `max(w,h)` 透明正方形画布居中再保存，6 尺寸 256/128/64/48/32/16。
3. **desktop.ini/ico 必须 H+S 同设**（HIDDEN 0x02 + SYSTEM 0x04），只设 H 会被 Explorer 拒读。
4. **写前清 0x80=NORMAL 属性**，否则只读/系统文件覆写失败；失败时清理残缺 ini 并回滚。
5. **完整性契约**：ico 存在且 >1KB、ini 含 `IconResource=.folder_icon.ico`、文件夹 READONLY 位，三件套自检不过即清理重写。
6. **PIDL 生命周期**：`SHParseDisplayName` → `SHChangeNotify(SHCNE_UPDATEITEM, SHCNF_IDLIST)` → `CoTaskMemFree`。
7. **desktop.ini 编码契约**：写为 UTF-8 无 BOM；audit 三编码读回兼容（utf-16→utf-8→gbk）。
8. **SHChangeNotify 事件码**：`SHCNE_UPDATEITEM(0x2000)` + `SHCNE_UPDATEDIR(0x1000)` 兜底；**Win11 刷新不可靠，优先 `SHGetSetFolderCustomSettings`**（FCS_FORCEWRITE|FCSM_ICONFILE）。

### 数据 / 命名

9. 版本号保留：`extract_version_tag` 输出 `Ver_x.y`，整理名不得丢版本（内部文件名保持原文件名）。
10. 单结果也须名称命中，否则解 .unitypackage 资源名验真（zip→gzip→tar→pathname）。
11. HTML 解析绑定 BOOTH DOM（`data-product-id`），booth 改版即崩；保留原样正则防行为漂移，JSON 接口作降级兜底。

### 幂等 / 归档

12. 无 manifest，纯文件系统推导状态：存在+非空+非 HTML 伪装+非确证损坏即有效，扫描幂等。可解析格式（zip/unitypackage）须真实结构校验通过——断下载残留的半截文件 size>0 且魔数正常，仅靠前三条会被判为已完成而永久跳过，换节点重跑也补不回来。两类判据不同：zip 看尾部中央目录（EOCD，能定位即证前缀完整），unitypackage 是 gzip+tar 流无尾置索引，须解压到流末尾。其余格式无内置解析器，判为无法判定（宁可漏报，不可误报）。
    - **中央目录一次解析三用**：zip 的 `zip_entries()` 同时服务完整性判定、条目预览与 `booth preview` 子命令，不得为预览再解析一遍。
    - **unitypackage 的预览与完整性共用同一次遍历**：`unitypackage_walk` 在遍历条目的同时把 gzip 内层流读干以触发 CRC32/ISIZE，故它的 `is_some()` **既是预览结果也是完整性结论**（与 zip 侧「中央目录一次解析三用」同构）。代价是**预览不是廉价操作**——大包预览会真的解压一遍，勿在热路径反复调用。
    - **版本判定与结构校验的分工**：`local_file_versions` / `LocalScan::versions` 只读文件名，是零成本筛选层；「已存在」的最终判决必须在 `LocalScan::missing_free_files` 的匹配分支对候选文件做结构校验后作出（截断包的廉价判据全过，不可在筛选层断言有效性）。
    - **同轮多处判定用 `LocalScan`**：一次 `read_dir` + 校验按需，避免巡检链上对每个 unitypackage 重复全量解压。
13. **假文件魔数校验**：头 256 字节 lstrip 后 `<!doctype`/`<html` 即判伪（未登录返回伪装 zip/png 的登录页 HTML）。
    - **Cookie 必须逐个注入**：`Jar::add_cookie_str` 解析的是**单个** `Set-Cookie`，整串一次性传入时只存进第一个，其余片段被当作该 cookie 的属性而**静默丢弃**。从浏览器复制的串首个常是 `_ga` 这类统计 cookie，会话 `_plaza_session_nktz7u` 与 `cf_clearance` 会一起丢失。上面那条魔数判据完全依赖 Cookie 送达，注入失效会被误报成「没填 Cookie」。实现见 `session::load_cookie_pairs` → `session::parse_cookie`（逐个 `k=v` 注入），回归测试在 `session::tests`（含「会话 cookie 不在首位」一例）。
    - **粘贴形态必须容错**：`session::sanitize_cookie` 统一归一**五种**形态——DevTools **表格整块复制**（Application → Cookies，制表符分隔）、`k=v; k=v` 串、`Cookie: …` 整行（含嵌在整块 Request Headers 里的那一行）、cURL 命令（`-H`/`--header`/`-b`）、多行文本。
        - **两套 TSV 索引不可混用**：DevTools 表格是 `Name · Value · Domain · Path · Expires …`（name 在**第 0 列**），Netscape cookies.txt 是 `domain · flag · path · secure · expires · name · value`（name 在**第 5 列**）。判据一旦混用，整块解析错位、**cookie 一条都进不去**——而错误表象是「未登录」，极易误判成用户没复制对。区分方式（**均 0 基**）：domain 在第 2 列 → DevTools；在第 0 列 → Netscape。
        - 剔除无关项：分析类 cookie（`ANALYTICS_PREFIXES`）与 HTTP 头名（`HTTP_HEADER_NAMES`，兜住「整块 Request Headers」粘贴）；`cf_clearance` / `__cf_bm` **刻意保留**（影响 Cloudflare 放行）。**保底**：全部命中黑名单时原样放行，绝不把用户的 cookie 清空。
        - **带 domain 列的表格行必须过域校验**：≥3 列的行一律按「domain 含 `booth`」收或丢，**不得**在校验失败后再落到「两列退化分支」——否则第三方域的行（以及首列是域名的 Netscape 行）会被当 cookie 收下并注入 BOOTH 请求（与"剔除无关项、让请求头更像浏览器"同一诉求）。只有**恰好两列**（用户只框选 Name + Value）才免校验。回归测试 `third_party_rows_are_rejected`。
        - **不得要求用户按特定方式复制**——容错在这里是功能，不是优化。用户会从各个面板复制，任何形态都必须能进。
    - **登录态探针**：`session::check_cookie` 打 `GET /downloadables/1`（**一个不存在的 ID**）并**不跟随重定向**。用不存在的 ID 是刻意的：零副作用、零带宽、不消耗下载额度。
        - 判定归类是**纯函数** `session::classify_probe(status, location, has_session)`，回归测试锁定各状态码：302 到 `/users/sign_in` → `invalid`；**`404` 或 `2xx` → `valid`（只有这两个是「已登录」的证据）**；403 / 429 / 5xx / 其它重定向 → `unreachable`。**绝不能把未知状态码判成 valid**——那是用未知冒充确认，症状是「检测说没问题、下载却失败」，比没有检测更糟。
        - 网络或代理不通返回 `unreachable`，**必须与「cookie 无效」分开报**，否则会把网络问题误报成凭证问题。
        - **探针必须有超时**（`PROBE_TIMEOUT` 20s / `PROBE_CONNECT_TIMEOUT` 10s）：reqwest 默认无总超时，网络黑洞时 `send()` 永不返回，于是 `unreachable` 永远不触发（GUI 停在「检测中…」、CLI/MCP 挂住）。**超时只加在探针链路**——`.timeout()` 是整个请求的总时限，加进下载链路会掐断正常的大文件下载。
        - 三端入口：CLI `booth cookie-check`、MCP `cookie_check`、GUI 设置页「检测 Cookie」。响应信封由 `session::CookieCheck::to_command_json()` 单点定义，三端不得各写一份。
        - cookie 一律注入 `https://booth.pm/`：早先 Netscape 分支按文件里的 domain 列拼成 `https://.booth.pm/`，存为 host-only cookie（host = `.booth.pm`），**永远匹配不到任何真实请求**——那条路径此前完全不工作。现统一到 `booth.pm`（代价：CDN 子域 `s6.booth.pm` 拿不到 cookie，与 master 行为一致且实测下载 200，非缺陷）。
14. **移动后属性丢失 → 图标失效**：copy 后重补属性；跨盘移动保留 mtime。
15. 空目录链清理：跳过隐藏文件（desktop.ini/Thumbs.db/.DS_Store），walk-up 清理 max 6 级，root 不删。
16. macOS NFD 归一化：查询比对路径落地在 `engine/src/norm.rs` 的 `norm::norm_query`（`unicode-normalization` NFC + `norm_wide`），不改变既有 `norm` / `norm_wide` 行为。
17. **强制重归档不清空目标**：既有内容就地留档为「旧版本_\<UTC 时间戳\>」子目录（`organize::quarantine_existing`）。`remove_dir_all` 不可逆，用户旧三件套一旦混入新目录即无法恢复；既往留档目录与 desktop.ini/Thumbs.db/.DS_Store 原地保留（防嵌套留档）。留档为**纯人工**回收，不自动清理。
18. **覆盖既有文件须「确证损坏」**：`package_health` 三态——`Valid` 跳过、`Corrupt`（可解析格式校验失败 / 空文件）才可覆盖、`Indeterminate`（rar/7z 等无解析器）保留并只报警。覆盖不可逆，宁可漏报。

### 安装器 vendor 模板 / PATH 契约

19. `gui/src-tauri/wix/main.wxs` 与 `gui/src-tauri/nsis/installer.nsi` **vendor 自 tauri-bundler v2.11.5**：
    升级 Tauri 大版本必须对照官方模板同步合并（文件头有警告注释），否则 MSI/NSIS 打包可能失效。
    模板一律 **ASCII**：Tauri 渲染输出无 BOM，makensis/candle 按 ANSI 读，中文会乱码。
20. 三个 booth 二进制**不**挂 `bundle.externalBin`（GUI 编译期强制 sidecar 文件存在，与 stage-cli 时序冲突），
    由 `beforeBundleCommand` 钩子 `gui/scripts/stage-cli.mjs` 生成：
    - MSI fragment `gui/src-tauri/wix/generated.wxs`（绝对路径），经 `featureRefs` 挂 `External` feature；
    - NSIS `{project_out}/nsis/generated.nsh` + 把 EnVar.dll 预置到 `{project_out}/nsis/plugins/`。
    **路径基准**：tauri-cli 打包前 `set_current_dir(dirs.tauri)`（切到 src-tauri），故
    `template`/`fragmentPaths`/`nsis.template` 均相对 src-tauri 解析。
21. **四可选组件契约**（booth CLI / booth MCP / booth Shell / Add to user PATH，默认全选）：
    PATH 写**用户级 HKCU**（perMachine 安装也写当前用户），卸载按原生机制清理
    （MSI `Environment` 表 `Action=set Part=last` / NSIS `EnVar::DeleteValue`），
    重装幂等不重复追加（NSIS 已实测）。改动须重新实测安装/卸载/重装。
22. **ipadic 词典外置（不嵌入二进制）**：`engine` 的 `lindera` 不开 `embed-ipadic`
    （每一进制省 ~45 MB）。运行期按 `BOOTH_IPADIC_DIR` → exe 同目录 `dict/ipadic`
    → macOS `../Resources/dict/ipadic` 查找，以 `metadata.json` 判有效；缺失/加载失败
    一律降级为原词检索，诊断只写 **stderr**（stdout 是 MCP 的 JSON-RPC 通道）。
    - 产出：`cargo build -p booth-dict` + `LINDERA_BUILD_DICTIONARY_CACHE_DIR=<dir>`
      让 `lindera-ipadic` 的 build.rs 把词典建到缓存目录而不嵌入；CI/本地用
      `.github/scripts/build-ipadic.mjs <输出根>` 一条命令完成并拷成 `<输出根>/ipadic`。
      用 Node 不用 bash：Windows 的 Git Bash 会把 `/usr/bin` 排到 MSVC 前面，里面的 `link.exe`
      遮蔽真链接器，cargo 第一次链接就失败。
    - 分发：`gui/scripts/stage-cli.mjs` 把它复制到 `gui/src-tauri/binaries/dict/ipadic`，
      由 `tauri.conf.json` 的 `bundle.resources`（`binaries/dict/ipadic` → `dict/ipadic`）进
      MSI/NSIS（vendor 模板自带 `{{resources}}` 处理）/dmg（Contents/Resources）；便携版由
      `release.yml` 拷进 `dist/*/dict`。
    - `gui/src-tauri/build.rs` 兜底建空 `binaries/dict/ipadic`：tauri-build 每次 cargo build
      都会遍历 `bundle.resources` 源目录，目录不存在直接编译失败（未打包的开发者会踩）。
    - kana 单测依赖词典：未找到时跳过并提示；`BOOTH_IPADIC_DIR` 已设却无效则**断言失败**
      （CI 靠它保证真跑）。

## 已修复的原实现缺陷（记录备查，不得回退）

| 缺陷 | 修复 |
|---|---|
| `prefer_free` 死参数（从未生效） | 实现语义：同分候选免费项 +5 加成 |
| Range 下载空 .part 死循环 | 用探针拿 total、total==0 建空文件、每块独立重试 |
| Range 下载 `max_retry` 死参数 | 每块真实重试 |
| Range 下载无探针反复重下 | 先发 `Range: bytes=0-0` 验证 Content-Range |
| 代理个人硬编码 `127.0.0.1:20122` | 改为配置三态（配置 > 环境变量 > 系统默认） |

## 依赖管理

- 大版本锁定：`rmcp = "3"`、`reqwest = "0.13"`、`tauri = "2"`、`image = "0.25"`、`windows = "0.62"`、`redb = "4.4"`（daemon 独占下无需多写者锁，暂不升）。
- BVT 2.0 新增依赖说明：`interprocess = "2.4"`（跨 Win/Linux/macOS 统一 local socket，**不开 `tokio`**，为 Linux 兼容预留；维护态 passive 且含 Anti-LLM 声明，0BSD/Apache-2.0 可正常依赖）；`unicode-normalization = "0.1"`（`norm::norm_query` NFC 归一化）；`chrono = "0.4"`（`published_at` RFC 3339 解析）。`engine` 不直接依赖 `windows` crate。
- `gui/src-tauri` 按需启用 `tauri` 的 `tray-icon` feature 与 `windows` 的 `Win32_System_DataExchange` / `Win32_Storage_FileSystem`。
- 升级依赖前先读官方迁移指南（如 rmcp 3.x 有 breaking 记录）。
- 新增依赖需说明理由，避免无谓膨胀。
- **优先用成熟库，不重复造轮子**；对不了解的库/生态/版本，先用 doko 查官方文档实证再决策，不得凭记忆或猜。

## 测试要求

- 纯函数层（分类/清洗/评分/解析）**单测先行**，与旧实现输出 diff 对拍（golden tests 在 `engine/tests/`）。
- Windows Shell 模块改动后必须实机验证（Explorer 大图标预览 + 图标缓存刷新）。
- GUI 视觉验收用离屏截图对比旧版，不依赖肉眼。

## 网络与资料

- 国内环境：网页检索默认用 **Bing**（`dokobot read --local 'https://www.bing.com/search?q=...'`），避免百度。
- 对不确定的技术点，先用 doko 打开官方文档页细读，不得凭记忆下结论。

## 安全

- 代码不得暴露或记录密钥/Cookie；隐私数据仅存本地用户目录。
- 未登录状态要防"假文件"：校验魔数（头 256 字节 HTML 前缀），不得信任响应体表面类型。

## 里程碑与验收

| 阶段 | 内容 | 状态 |
|---|---|---|
| M1 | 引擎纯函数层（分类/清洗/评分/解析） | ✅ |
| M2 | 网络层（会话/下载/搜索解析） | ✅ |
| M3 | Windows Shell 图标三件套 | ✅ |
| M4 | 统一 CLI + JSON + 退出码 | ✅ |
| M5 | MCP server | ✅ |
| M6 | Tauri + React GUI | ✅ |
| M7 | 收敛发布（技能/打包/回归） | 进行中 |

验收标准：
- [ ] engine 层在 Windows/macOS/Linux 三平台测试全绿。
- [ ] 同一输入，CLI/MCP/GUI 三端输出与行为一致（单一事实源）。
- [ ] 四主题八配色各自成立：素墨/霜白（默认）、朱印印泥、鎏金金缮、古纹青铜，亮暗可辨（截图对比）。
- [ ] 文件夹图标三件套 + Explorer 刷新实机验证通过。
- [ ] agent 技能切换入口后全流程可用（下载/整理/搜索/巡检）。
- [ ] 退出码 + JSON 输出可供 MCP 可靠判断成败。
