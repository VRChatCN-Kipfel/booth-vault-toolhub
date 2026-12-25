# ADR-0001：BOOTH deeplink 的凭据模型、scheme / 桥接与扩展边界

> 对应 issue：[#119](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/119)（主）、父 epic [#116](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/116)；依赖证据单 [#118](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118)；下游实现单 [#120](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/120) / [#121](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/121) / [#122](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/122)。
>
> **状态：Amended（v1.1，2026-12-25；基于 2026-12-24 `Accepted` v1.0 修订自建 scheme 为 `booth-vault-toolhub`）** —— **确立模型 B（离线 `.crx`/`.xpi` 扩展 + `booth-vault-toolhub://` 应用侧 Cookie 兑换）为主路径，官方 `booth-library-manager://` opt-in 接管为免 Cookie 辅助路径**；最小权限模型 A 已由 E4-3 实测排除；D/E/F（#120/#121/#122）免费路径正式解锁，已购路径待补采 E1-6 后开放（核验前 fail-closed）。
> 日期：2026-12-25（终签 2026-12-24，初稿 2026-12-18）。落点：`docs/adr/0001-deeplink-credential-model.md`；索引：`docs/adr/README.md`。
> 决策人：`XChen446`（仓库维护者，2026-12-18 / 2026-12-24 逐项拍板并终签 `Accepted`）。评审：kipfel-bot 审查、维护者确认。起草：#119 ADR 框架（2026-12-18）。
> 证据标记：`[已核实]` = 当前可直接由仓库源码、官方公开页面或官方文档复核；`[推断]` = 由已核实事实推出的工程判断，尚无直接实测；`[未验证]` = 来自 issue 观察、截图、第三方文章或 #118 尚未完成的实验，**不能作为定论依据**。
> 代码/文档引用基准：仓库 master 分支提交 `420e486`；#117 的改动以 [PR #123](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/pull/123) 为准（CI 12/12 全绿待合入，本文不引用其行号）。文中相对链接以本文件所在 `docs/adr/` 为基准解析；公开证据见 #118 评论（E0 含 12/19 补录；E1/E4 见 [2026-12-24 报告](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118#issuecomment-8037117835)）。

---

## 0. 一页速览（TL;DR）

- **最终决策（2026-12-24 `Accepted`，决策人 `XChen446`）**：
  - **模型 A（浏览器内容脚本最小权限 `fetch` 换 `dlurl`）已判 No-go**：E4-3 实测在 Edge/Chrome 160 上对 `/downloadables/<id>/deeplink` 发同源 `fetch(..., { credentials: 'include', redirect: 'manual' })`，因服务端直接 `302` 跳转到自定义协议 `booth-library-manager://...`，浏览器直接抛出 **`net::ERR_UNSAFE_REDIRECT`（`TypeError`）**，最小权限无法读取 `Location`。
  - **主路径采用模型 B（扩展只读 DOM 传 https deeplink → 应用侧用 Cookie no-redirect GET 兑换）**：E4-2 证实已登录 DOM 可读（98 B）；E1-2 证实带 Cookie 请求直接返回 `302 Found`（0 B，无 HTML/JS 解析、无 Cloudflare 挑战）→ `Location: booth-library-manager://item-import?...`（内嵌 `https://s6.booth.pm/...` 预签名 `dlurl`，`X-Amz-Expires=180`）；E1-4 证实有效期内 `Range: bytes=0-0` 返回 `206`，过期后返回 **`301` → `https://booth.pm/downloadables/<id>`**；E1-5 证实过期后两条带 Cookie 重取路径均可行（且发现 CDN 域还含 `cdn-s6.booth.pm`）；E1-7 证实缺少 `client` 返回 `400`（必传不可删）。
  - **辅助路径提供官方协议 `booth-library-manager://` opt-in 接管（免应用 Cookie）**：默认关闭，仅在安装期或设置页经用户显式开启与二次确认后写入，关闭或卸载必须恢复原值，禁止静默写入；开启后直收浏览器 `302` 产出的完整 handoff + `dlurl`，与模型 B **共用 `engine/src/deeplink.rs` 的 handoff 解析、`*.booth.pm` 白名单与 `301` 过期判定**。
- **已拍板配套边界（2026-12-18 / 2026-12-24，`XChen446`）**：
  - **入口与协议（D1 / D4 / D5 / SI-1）**：离线 `.crx`/`.xpi` MV3 扩展 + 自建 scheme `booth-vault-toolhub`（模型 B）；官方协议接管为默认关闭 opt-in；手动粘贴永久保底。
  - **扩展分发（D6）**：不考虑商店上架，直接分发离线 `.crx` / `.xpi` 包；油猴脚本后置。
  - **下载范围（D3）**：目标覆盖**免费 + 用户已购**（All in）；未购付费永不绕过，已购路径须经 #118 E1-6 已购样本核验通过后开放，核验前保持 fail-closed。
  - **平台与 MSRV（D8 / D8b）**：MSRV 升至 **Rust 1.90**（对齐已锁定的 `tauri 2.12.6` 栈）；首期支持 **Windows + macOS**（Linux 暂不支持；macOS `--no-sign` 限制须如实记录与实测）；便携版**默认不写协议注册表**（保持 opt-in）。
- **已显式接受的已知缺口（不阻塞免费路径开工）**：① **E1-6**（已购付费样本与 `order_id` 非空形态，未核验前已购路径保持 fail-closed）；② **E4-5**（离线 `.crx`/`.xpi` 安装体验与自定义 scheme 弹窗，转入 #121/#122 真机验收）。
- **刚性安全不变量**：默认不注册、不接管、不冒充 `booth-library-manager://`（仅允许显式 opt-in 且可恢复原值）；自建 scheme 为 `booth-vault-toolhub`；`client=booth-library-manager` 不得删改；未购付费绝不绕过、未知情形 fail-closed；安全不变量 SI-1..SI-15 进入 D/E/F 验收；`dlurl` 不落盘、不进日志。

---

## 1. 背景与问题陈述

### 1.1 用户场景

BOOTH 商品页的「BOOTH Library ManagerでDL」入口会把已登录浏览器会话换取的预签名下载地址交给客户端。本工具 `booth-vault-toolhub` 希望接住这类 deeplink，复用既有下载、归档、结构校验、幂等与三端（CLI / MCP / GUI）统一能力，而不是让用户再手动下载、再整理。

### 1.2 当前仓库基线（已核实）

- **本仓（master 420e486）当前没有 deeplink / handoff 的生产支持**：A 单（#117，[PR #123](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/pull/123)，OPEN）拟引入 `engine/src/download_input.rs`，把 `deeplink` 与 `booth-library-manager://` 输入改为 **fail-closed 且脱敏**（对 `/downloadables/<id>/deeplink` 返回 `DeeplinkUnsupported`、对 `booth-library-manager` 返回 `HandoffUnsupported`，错误文案只带脱敏 token）。该 PR 尚未合入 master，故不引用其行号。`[已核实：PR #123 分支；master 待合入]`
- **应用下载的登录态目前来自应用自身 Cookie**：`engine/src/config.rs:33-35` 定义 `pub cookie: Option<String>`（注释标注仅用户目录配置项）；`:94-104` 的 `resolve_cookie` 优先 CLI/MCP 传参、否则读配置；[README.md:151](../../README.md#L151) 写明「免费文件下载也需登录；仅用户目录。CLI --cookie / MCP 参数优先」。`[已核实]`
- **已有可复用的 no-redirect 会话设施**：`engine/src/session.rs:120` 的 `make_session_no_redirect`、`:36-37` 的 `PROBE_TIMEOUT=20s` / `PROBE_CONNECT_TIMEOUT=10s`、`:440` 的 `check_cookie`、`:501` 的 `classify_probe`、`:527` 的 `is_login_redirect`、`:557` 的 `load_cookie_pairs`；三端共享 `engine`。`[已核实]`
- **没有扩展、没有协议注册、没有 deep-link/single-instance 插件**：`gui/src-tauri/tauri.conf.json` 无 `plugins` 段；`gui/src-tauri/Cargo.toml:20-29` 依赖无 `tauri-plugin-deep-link` / `tauri-plugin-single-instance`；vendor 的 NSIS/WiX 模板只在 `gui/src-tauri/nsis/installer.nsi:699`、`:872` 与 `gui/src-tauri/wix/main.wxs:152` 保留 `{{#each deep_link_protocols ...}}` 占位。`[已核实]`
- **仓库尚无独立 ADR 目录**：截至 master `420e486`，`docs/` 仅有 `ARCHITECTURE.md`，没有 `docs/adr/`；但 `docs/ARCHITECTURE.md:111-122` 已有「六、关键决策记录（ADR）」表 8 条。本 ADR 一并新建 `docs/adr/`（含索引），并与该表建立链接关系，避免第二真源（见 §10）。`[已核实]`

### 1.3 需要决策的矛盾

- deeplink 的兑换依赖登录态；应用当前以 Cookie 持有登录态（B 的基础），而「应用免登录」只能把兑换移到用户已登录的浏览器/扩展侧（A 的基础）。
- 本仓复用现有归档能力，需要拿到可下载的 `dlurl` 或能触发下载的入口；但 `dlurl` 是预签名、短时效 URL，属于敏感凭据，且可能经自定义 scheme/argv 暴露。
- 官方协议 `booth-library-manager://` 不得占用/冒充；本工具需要独立 scheme、独立扩展身份与兼容边界。
- 付费/已购/未购、`client` 参数、扩展上架与维护责任涉及产品、安全、合规与维护成本，不能由采样单或实现单自行决定。

### 1.4 公开可观察的入口链路（**DOM 侧已由 E0 核实；登录态细节待 E1/E4 复验**）

据 #116 / #118 / #119 的观察与 #118 的 E0 匿名公开采样（2026-12-18，两个免费商品页），并与一篇第三方公开设计文章（Zenn，非官方）的描述一致：

1. 商品页「その他のDL方法」提供官方「BOOTH Library ManagerでDL」入口。E0 已核实（两免费样本）：入口位于 `div.js-download-free-button`（`data-label="その他のDL方法"`、`data-test="other-downloads-button"`），其 `data-dropdown-items` 属性是 JSON 字符串（HTML 转义：引号 `&quot;`、query 中的 `&` 为字面 `\u0026`；需 DOM `getAttribute` 或先 HTML 解码再 `JSON.parse`），每项含 `deeplinkDownloadableUrl`，形如 `https://booth.pm/downloadables/<downloadable_id>/deeplink?client=booth-library-manager&variation_id=<variation_id>`；同一容器还含 `client=vroid` 项。可读选择器组合：`[data-test="other-downloads-button"]`、`[data-dropdown-items]`、`.js-download-free-button`；按 query 的 `client=booth-library-manager` 过滤、不按文案，原样保留 `client`/`variation_id`。`[已核实：E0-1/E0-2（两免费样本、单时间窗）；付费页面 DOM、更多样本、地区/A-B 差异未验证]`
2. 已登录浏览器请求该 deeplink 后取得预签名 `dlurl`（S3；`X-Amz-Expires=180` 仅为 issue 观察）；页面流程把 `booth-library-manager://item-import?dlurl=...&downloadable_filename=...&item_id=...&order_id&variation_id=...` 交给客户端（**谁构造/触发：服务端 302、页面 JS 还是隐藏 iframe，待 E4**）。E0 仅核实到公开侧：公开页、入口 bundle 与 chunk 均未出现 `booth-library-manager://`、`item-import`、`dlurl`、`order_id`；官方点击为顶层 `window.location.href = deeplinkDownloadableUrl`（`data-is-external=false`，非 `window.open`、无 `noreferrer`、无表单/fetch/隐藏 iframe），并在 `deeplinkDownloadableUrl`/`fallbackUrl`/`fallbackMessage` 三项齐全时注册 1500ms 定时器 `confirm(fallbackMessage) ? window.location.href = fallbackUrl : n()`、由 `blur`/`pagehide` 取消。`[未验证：登录态 HTTP/DOM 细节、dlurl、handoff、order_id 语义待 E1/E4；order_id 为空=免费仅为推测]`
3. 官方公告与 4Gamer 报道只确认 **BOOTH Library Manager 桌面应用**（Windows、2025-12-24 起早期体验，官方 Discord 分发；功能为导入、筛选/排序、列表、预览等）；**未提浏览器扩展，也未公布协议名、URL 格式或 JSON API**。`[已核实：官方公告 + 4Gamer；公告未写的内容不得补写为官方规范]`

> **准确措辞**：官方入口是「BOOTH 商品页按钮 + 官方桌面应用 BLM（`booth-library-manager://`）」；这条链路的 DOM 侧已由 E0 匿名公开采样核实（两免费样本），登录态 HTTP/handoff 行为仍来自 issue 观察和第三方公开文章，**不是官方 API 文档**。公开检索未发现官方浏览器扩展；E0 样本 7858580 已核实为第三方 Chrome 扩展商品（emq-shop），不能作为官方扩展/官方 API 证据。本工具扩展是自建的独立入口，不是复刻官方扩展，也不依赖官方扩展存在。

---

## 2. 证据现状与边界

### 2.1 已核实（当前可直接复核）

| # | 事实 | 证据/来源 | 标记 |
|---|---|---|---|
| 1 | BOOTH Library Manager 是官方 Windows 桌面应用，2025-12-24 起早期体验；公告只述导入/筛选/列表/预览等功能，未提浏览器扩展、协议名或 URL 格式；4Gamer 同日报道同样未提扩展 | [BOOTH 公告](https://booth.pm/announcements/893)、[4Gamer](https://www.4gamer.net/games/991/G999106/20251225010/)（2026-12-18 取） | `[已核实]` |
| 2 | 公开检索**未发现** BOOTH/pixiv 官方浏览器扩展；存在第三方扩展（见 §12.3）；E0 已核实 7858580 是第三方 Chrome 扩展商品（emq-shop），不得当作官方扩展 | 官方公告 + 公开检索（仅摘要，未安装/未读源码）+ E0 | `[已核实]`（未发现；7858580 为第三方）；第三方扩展行为/权限 `[未验证]` |
| 3 | 本仓无扩展目录、无协议注册、无 `tauri-plugin-deep-link` / `tauri-plugin-single-instance`；`tauri.conf.json` 无 `plugins` 段；vendor 模板仅有 `deep_link_protocols` 占位 | master `gui/src-tauri/Cargo.toml:20-29`、`gui/src-tauri/tauri.conf.json`、`gui/src-tauri/nsis/installer.nsi:699,872`、`gui/src-tauri/wix/main.wxs:152` | `[已核实]` |
| 4 | 应用 Cookie 保存在用户目录 `config.toml` 的 `cookie` 字段（非系统凭据库）；CLI/MCP 传参优先；README 明示「免费文件下载也需登录」 | `engine/src/config.rs:33-35,94-104`；`README.md:142-155`（尤其 :151） | `[已核实]` |
| 5 | 现有 no-redirect 会话/探针设施可复用；三端共享 engine | `engine/src/session.rs:36-37,120,440,501,527,557`；`README.md` / `docs/ARCHITECTURE.md:60-78` | `[已核实]` |
| 6 | A 单（#117，[PR #123](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/pull/123)）把 deeplink / handoff 统一 fail-closed 且脱敏；测试覆盖不泄漏签名/数字 query | 拟由 #117 引入的 `engine/src/download_input.rs`、`engine/tests/cli_download_input.rs`，以及 PR #123 中 `booth-mcp/src/tools.rs` 的输入预检与测试（**均未合入 master 420e486，不引用行号**）；见 [PR #123](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/pull/123) | `[已核实：PR #123 分支]`；master 待合入 |
| 7 | 仓库无 `docs/adr/`；`docs/ARCHITECTURE.md:111-122` 已有 ADR 表 8 条 | `docs/ARCHITECTURE.md` | `[已核实]` |
| 8 | Tauri deep-link / single-instance 接入约束：`desktop.schemes` 配置由 Tauri CLI `2.12.4` 自动注入 `deep_link_protocols`（现有 vendor MSI/NSIS 模板与 macOS `Info.plist` 均可消费，无需改模板）；Windows/Linux 冷启动靠 `get_current()`、运行中靠 `on_open_url`，macOS 靠 `RunEvent::Opened`；`single-instance` 须最先注册并启用 `deep-link` feature，`deep-link` 第二；`lib.rs:135` 的 `exit(0)` 走 `cleanup_before_exit` 释放单实例锁（不可改 `std::process::exit`）；`main.rs:168-175` 启动副作用早于单实例拦截；插件 debug 构建对不匹配 argv 会 `tracing::warn!` 原文 URL，且 `unregister` 会无条件删除 HKLM+HKCU 整棵 scheme 树（生产禁直接调用） | [Deep Linking 文档](https://v2.tauri.app/plugin/deep-linking/)、[#121 预检评论](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/121)（2026-12-18 静态核实） | `[已核实：源码/文档]`；真机安装/运行 `[未验证]` |
| 9 | **MSRV 已是 1.90（既存失配）**：当前锁定的 `tauri 2.12.6`、`tauri-build 2.7.5`、`tauri-plugin 2.7.3` 本身已要求 Rust `1.90`；`tauri-plugin-deep-link 2.6.3` 与 `single-instance 2.5.5` 同样要求 `1.90`。项目标称 `rust-version = 1.88`（`Cargo.toml:15`、`AGENTS.md:25`、`README.md:5`）已与锁定栈失配；插件 `2.4.10`/`2.4.5` 仅适配 Tauri ≤2.11.x，故「只降插件保 1.88」不成立；文档站显示的 `1.94` 来自未发布 HEAD | [#121 预检评论](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/121)（crates.io 元数据与 `Cargo.lock` 核实，2026-12-18）；本仓 `Cargo.toml:15` | `[已核实：锁定栈元数据]`；Rust 1.90 实际构建待 #121 实测 |
| 10 | 安装器注册范围与 `BOOTHVAULT_TOOLHUB` 现状：MSI 固定 `perMachine` → `HKLM`（`wix/main.wxs:37,152-163`，协议键挂 `MainProgram`，取消四可选组件不影响协议注册）；NSIS 默认 `currentUser` → `HKCU`（`installer.nsi:65,698-704`；Windows 上 `HKCU\Software\Classes` 覆盖 `HKLM` 同名协议）；MSI `Environment` 表会**整值删除** `BOOTHVAULT_TOOLHUB`（不校验当前值，可能误删便携版写入值）；NSIS 仅选中 `AddToPath` 时写、卸载按值删；`main.rs:60-166,178-227` 每次启动均写 HKCU 环境变量（便携版同样生效），macOS 另写 `launchctl`/`LaunchAgent`；`release.yml:250-251` 显式 `--no-sign`，macOS 需装到 `/Applications` 且运行期不能注册协议；本机 `HKCR` 未发现四候选协议类（仅本机） | [#121 预检评论](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/121) + 本仓源码 + 本机 `HKCR` 检查（2026-12-18） | `[已核实：源码/本机]`；混装/卸载/macOS 深链 `[未验证]` |
| 11 | E0 匿名公开采样（2026-12-18 两免费商品页 7437723 / 7858580；2026-12-19 补录 V1–V4）：免费页 DOM 可读 `data-dropdown-items`（原始属性长 706 / 349 B）→ `deeplinkDownloadableUrl`；两页 `data-is-external="false"`，官方点击为顶层 `window.location.href` + 1.5s `confirm` fallback（非 `window.open`、无 `noreferrer`）；匿名请求 deeplink 5 变体均 302 到 `/users/sign_in`；响应头 `set-cookie` 名称出现 `recent_items`、`_plaza_session_nktz7u`、`__cf_bm`（未记值与属性）；公开页/公开 JS 未见 `booth-library-manager://`、`item-import`、`dlurl`、`order_id`；7858580 为第三方 Chrome 扩展商品 | [#118 E0 报告评论（含 2026-12-19 补录）](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118#issuecomment-7822017075) | `[已核实：E0 采样范围]` |
| 12 | **E1 / E4 登录态实测（2026-12-24，免费样本 `7437723` / `7626680`，Edge/Chrome 160）**：① 带 Cookie no-redirect GET 返回 **`302 Found`**（0 B）→ `Location: booth-library-manager://item-import?...`（540 B），内嵌 `https://s6.booth.pm/...` 预签名 `dlurl`（360 B，**`X-Amz-Expires=180`**）；② 有效期内 `Range: bytes=0-0` 返回 `206`（无需 Cookie）；③ 等待 192s 过期后返回 **`301 Moved Permanently` → `https://booth.pm/downloadables/<id>`**（非 S3 403 XML）；④ E1-5a/E1-5b 两条重取路径均成功（确认 CDN 域含 `s6.booth.pm` 与 `cdn-s6.booth.pm`）；⑤ 缺 `client` 返回 `400`；⑥ 浏览器内同源 `fetch(..., { redirect: 'manual' })` 触发 `302 → net::ERR_UNSAFE_REDIRECT (TypeError)`，最小权限模型 A 判 No-go | [#118 E1/E4 报告评论](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118#issuecomment-8037117835) | `[已核实：免费样本]`；已购样本（E1-6）与离线扩展安装（E4-5）`[未验证]` |

### 2.2 待 #118 复验（E0 已回填部分；其余仍按未验证处理）

| 假设 | 来源/现状 | 验证实验 | 标记 |
|---|---|---|---|
| 商品页 DOM（`data-dropdown-items`）含 `deeplinkDownloadableUrl`、可稳定选择；随 variation 变化、多入口、登录/地区差异 | #116/#118/#119 观察；E0 已核实两免费样本：`div.js-download-free-button` + `data-dropdown-items`（HTML 转义 JSON）可读、选择器候选与 `client=booth-library-manager` 过滤；两页各 1 个下拉容器（1–2 项）。未核实付费页 DOM、同商品多 variation 对照、多入口/登录/地区差异 | E0（已回填部分）；余项待补充采样 | `[部分已核实：E0]`；缺项 `[未验证]` |
| deeplink 兑换链路：官方按钮 → `/downloadables/<id>/deeplink?...` → `dlurl`（S3）→ `booth-library-manager://item-import?...`；谁构造/触发 handoff | #118 背景「尚待独立验证」；Zenn 有相同机制描述；E0 已核实公开侧：入口为顶层 `window.location.href = deeplinkDownloadableUrl`（非表单/fetch/隐藏 iframe）、匿名请求 302 到 `/users/sign_in`、公开页/公开 JS 未见 `dlurl` 与 `booth-library-manager://`；登录态响应与 handoff 构造/触发仍未见 | E1（登录后响应）+ E4-1（网络序列） | `[部分已核实：E0 公开侧]`；登录态与 handoff `[未验证]`（第三方公开佐证） |
| 无 Cookie 请求 deeplink 的行为（预期 302 到 `/users/sign_in` 或拒绝） | E0 已核实：两免费样本的 5 变体（baseline、`client=vroid&type=zip`、删 `client`、删 `variation_id`）均 `302 Found` → `Location: https://booth.pm/users/sign_in`、空 body；匿名阶段登录拦截先于 `client`/`variation_id` 校验，不能据此断言 `client` 可省/可改 | E1-1（登录态下复核） | `[已核实：E0 匿名 5 变体]` |
| 带应用 Cookie 的 no-redirect GET 响应：302 + `Location`？200 HTML/JS？200 JSON？字段/键名/白名单；`Location` 是否 https/S3 | 决定 B 是否可行；D 的兑换实现 | E1-2（+ E1-3） | `[未验证]` |
| 若为 200 HTML：跳转机制（meta / JS location / 隐藏表单 / 内嵌 JSON）与是否含官方 handoff | 决定 B 的解析器与安全（不执行脚本） | E1-3 | `[未验证]` |
| `dlurl` 的 `X-Amz-Expires` 真值（是否 180s）、`X-Amz-Date`、有效期内/外响应 | #119 仅 issue 观察；#118 E1-4 | E1-4 | `[未验证]` |
| 过期后重取：重 GET 同一 deeplink，或 GET `https://booth.pm/downloadables/<downloadable_id>?variation_id=<variation_id>` | 决定 D7 自动重取/提示重按 | E1-5 | `[未验证]` |
| 付费/已购/未购的 deeplink 响应、`order_id` 是否非空及格式差异、是否需额外凭证 | 决定 D3；未购付费不得尝试绕过 | E1-6（需用户提供已购样本） | `[未验证]` |
| `client=booth-library-manager` 是否必需/可省/可替换 | 仅观察；#120/#122 当前约束不改 client；本项不阻塞 C | E1-7 | `[未验证]` |
| 浏览器侧：内容脚本/扩展能否在最小权限下取得（i）https deeplink、（ii）`dlurl`/最终下载 URL、（iii）仅触发页面自身下载 | 决定 A 与 F；禁止改官方按钮/读 Cookie/接管官方协议 | E4-2 / E4-3 / E4-4 | `[未验证]`；相关限制为 `[推断]` |
| 浏览器限制假设：会话 Cookie `SameSite=Lax` 对跨站/SW fetch 的影响；SW 跨站 fetch 不带 Cookie；内容脚本 `redirect: manual` 只得 `opaqueredirect`；读 `Location` 需 `webRequest.onBeforeRedirect`；Chrome MV3 不能阻塞请求；`webRequest` 可见请求头/需要 host 权限 | 工程推断；需实测确认具体浏览器/上下文行为。E0 仅见匿名 302 响应 `vary: Origin`、无 `Access-Control-Allow-Origin`，set-cookie 只记名称 `_plaza_session_nktz7u`/`__cf_bm`（属性未记录，`SameSite`/`HttpOnly` 等仍未知） | E4-2 / E4-3 / E4-5 | `[推断]/[未验证]` |
| `deeplinkDownloadableUrl` 真实长度/字符集、URL 编码后长度；是否超过自定义 scheme/argv 安全上限 | 影响 D4/D5/E 参数与上限；E0 两样本的 BLM deeplink 为常规 ASCII query、可解析（`data-dropdown-items` 属性长度 706/349 B，含转义与全部下拉项，非 URL 长度上限）；无全局上限、长文件名/多参数/付费样本证据 | E0-3（部分）+ E4-1 / D4 定稿前补测 | `[部分已核实：E0-3]`；全局上限/编码后长度 `[未验证]` |
| 自定义 scheme 在 Chrome/Edge/Firefox 内容脚本中跳转是否被允许、是否弹确认、是否受用户手势限制；商店审核对页面注入/自定义协议/权限的要求 | 影响 F/D5/D6 | E4-5 + 商店政策调研 | `[未验证]` |
| 自建 scheme 的**跨平台/全局**占用（本机四项均未发现） | 影响 D4 | 发布前占用检查 | `[未验证]`（本机 `[已核实]`） |
| 合规/ToS：自动兑换、`client` 参数语义、扩展注入页面、商店审核、非官方身份；付费商品可及范围 | 不能由 #118 单独裁定 | 维护者/法务评审（并行） | `[未验证]` |
| 第三方扩展的行为/权限（emq-shop、tai-cha、RIBE） | 仅公开检索摘要；未安装/未读源码 | 如需依赖/对照另评估 | `[未验证]` |

### 2.3 必须修正的无证据说法 / 禁止推断

1. **不得说「BOOTH 官方浏览器扩展存在」**，也不得说本工具扩展是「复刻官方扩展」。官方公开入口是商品页按钮 + 官方桌面应用/协议；公开检索**未发现**官方浏览器扩展；E0 已核实 7858580 为第三方 Chrome 扩展商品（emq-shop），存在第三方扩展不等于官方扩展；本工具扩展是**自建**，不依赖官方扩展。
2. **BLM 0.7.0 的界面/架构细节来自 #116 评论中的截图对照**（kipfel-bot 评论），未独立验证；不得作为已验证事实，不得据此推断官方内部实现或 API。
3. **不虚构官方 API**：不假设存在未公开的 deeplink 兑换 JSON API；`E1-2` 若观察到看似 API 的端点，只记录现象并标「未验证/不作为依赖」。
4. **不把 `client=booth-library-manager` 当作官方授权或兼容承诺**；#120/#122 当前均不改 client；其必要性与合规性均未验证。
5. **不把 `X-Amz-Expires=180` 当作已验证事实**；它只是 #116/#119 的观察，待 E1-4 在登录态下复验。
6. **不把 `order_id` 为空当作免费的唯一/已证实判据**；`order_id` 语义待 E1-6。
7. **不把「应用免登录」说成整个应用免登录**：即使 A 通过，浏览器仍需登录；普通商品下载当前仍依赖应用 Cookie（README:151）；A 只可能让 deeplink 兑换环节不依赖应用 Cookie。
8. **不得把 B 当作已批准**：本文中 B 与 A 是对等候选；任何未经 D1 裁决的 B 实现/文案/默认行为都不合规。
9. **不得把第三方 Zenn 文章或第三方扩展当官方规范**；只能作为「公开可观察」的佐证/对照，且标非官方。

---

## 3. 候选模型

### 3.1 模型 A：浏览器内兑换（应用免 Cookie）

**定义**：扩展在用户已登录的浏览器内取得预签名 `dlurl`（及元数据），经桥接交给应用；应用无需 BOOTH Cookie 即可下载该文件。前提是 E4 证明在最小权限、用户显式点击、不读 `document.cookie`、不接管官方协议/不自动点击官方按钮的前提下可拿到 `dlurl` + 元数据。

**流程（目标形态，待验证）**：

1. 用户打开 `*.booth.pm` 商品页并登录；点击**本工具自己的**显式按钮（非官方按钮）。
2. 扩展在浏览器会话内读取页面已给出的 deeplink（E0/E4-2），并在用户会话下请求该 deeplink 以取得 `dlurl` + `item_id`/`variation_id`/`downloadable_filename`（E4-3）。
3. 扩展经自建 scheme（或经批准的本地回环/一次性 token、剪贴板等，见 D5）把 `dlurl` + 元数据交给应用。
4. 应用严格校验（https + E1 实测的 S3/BOOTH 白名单；ID/文件名/长度；不跟随非白名单重定向），单文件下载并复用归档/校验/幂等；此路径不读取/不需要应用 Cookie。

**为什么 A 是唯一能兑现「应用免登录」的候选**：deeplink 兑换必须携带有效登录态；若由应用发起兑换（B），应用就必须持有 Cookie；只有让已登录浏览器/扩展完成兑换并把短时效 `dlurl` 交给应用，应用在该环节才不需要 Cookie。**边界**：这不等于整套应用免登录，也不免除用户浏览器登录；普通下载/其他功能是否仍需 Cookie 依现有设计。`[推断]`

**A 的关键未验证点（均为 E4 的 go/no-go 输入）**：

- **A-1 读得到 deeplink**：E0 已核实两免费样本的 `data-dropdown-items` 在 DOM 属性中可读（`getAttribute`/HTML 解码后 `JSON.parse` 即可，无需页面 JS 闭包）；内容脚本（isolated world）在真实扩展环境能否读到、是否需要 MAIN world 仍待 E4-2。
- **A-2 换得到 `dlurl` + 元数据**：
  - 若 E1/E4 观察为 200 JSON/HTML 且同源可读：内容脚本 fetch 可能解析响应体；但需确认同源/CORS、redirect、响应结构是否稳定；若响应中含跳转/脚本，不得执行。
  - 若为 302：内容脚本 `redirect: manual` 通常只能得到 `opaqueredirect`（不可读 `Location`，`[推断]` 待 E4 确认）；读 `Location` 可能需 `webRequest.onBeforeRedirect`（`webRequest` 权限 + host 权限；Chrome MV3 不能阻塞请求；`[推断]` 待 E4）；这可能直接冲击「最小权限」承诺。
  - 后台 Service Worker 对 `booth.pm` 的 fetch 属于扩展源跨站请求，可能不携带 `SameSite=Lax` 的会话 Cookie（`[推断]` 待 E4）；内容脚本发起的同站请求行为需实测，不能假设。
  - 元数据来源：若只能拿到 `Location` 中的 `dlurl`，`item_id`/`variation_id`/`downloadable_filename`/`order_id` 需从 DOM/handoff 构造处获得；若拿不到，需 D7 的元数据降级决策。
- **A-3 最小权限**：不得默认申请 `cookies`/`webRequest`/`<all_urls>`/`downloads`，不得读 `document.cookie`，不得自动点击/隐藏/替换官方按钮。若某路径必须额外权限，则 A 的「最小权限」不成立；只能由维护者按 SI-14 明确批准例外并记录商店审核影响，否则 A 应判 no-go。
- **A-4 桥接暴露**：`dlurl` 若进入自定义 scheme URL/argv，会出现在浏览器历史/地址栏/系统日志/进程列表（#121 风险）；TTL 只有约 180s（待 E1-4），应用未运行/启动慢会过期。需评估 loopback + 一次性 token、剪贴板、或明确接受风险（D4/D5）。
- **A-5 `client` 合规**：A 仍请求页面原始 deeplink（含 `client=booth-library-manager`，F 不改 client），并未自动消除上游语义/合规问题；合规需单独评估。

**条件性判断**：仅当 E4 证明 A-1..A-3 成立且 A-4/A-5 有可接受方案、并且「应用免登录」确为硬需求（或维护者愿意为 A 额外投入）时，A 才作为主模型成立；否则应转 B / 混合降级 / 手动粘贴 / 不实现。

### 3.2 模型 B：应用侧兑换（扩展只交 https deeplink）

**定义**：扩展或用户只把页面给出的 **https deeplink** 交给应用；应用用现有 Cookie（`config.toml` / CLI / MCP / GUI 设置页）做 no-redirect GET，取得 `Location`（`dlurl`）或解析 200 响应，再交给现有下载/归档链路。

**流程（目标形态，待 E1 验证）**：

1. 用户点击本工具扩展按钮（或手动粘贴 deeplink；无扩展降级见 §3.3）；扩展只读 DOM 中的 `deeplinkDownloadableUrl`，不读 Cookie、不申请 `cookies`/`webRequest`/`<all_urls>`/`downloads`。
2. 扩展经自建 scheme（`booth-vault-toolhub://...`，见 D4）把编码后的 https deeplink（+ 必要元数据）交给应用；F 不改 `client`。
3. 应用恢复 Cookie（`resolve_cookie`），用 `make_session_no_redirect` 对 deeplink 做 no-redirect GET：
   - 302 且 `Location` 为白名单 https S3/BOOTH 域（E1-2 实测）→ 校验后下载；
   - 200 JSON/HTML：按 E1-2/E1-3 实测的确定性结构解析（不执行脚本、不 eval）→ 取 `dlurl`/字段；
   - 302 到 `/users/sign_in` 或会话失效 → 明确提示修复 Cookie，并与 `classify_probe`/`is_login_redirect` 语义保持一致；
   - 403 / 429 / Cloudflare / 验证码 → 停止并按 SI-15 报错；404-HTML / 假 HTML / 未知形态 → fail-closed；
   - TTL 过期：按 E1-5/D7 重取（若证据支持，最多 1 次）否则提示回浏览器重按；`dlurl` 不落盘/不进日志。
4. 付费/已购边界按 D3：未购/未知 fail-closed，不发起兑换或下载；`order_id` 默认不持久化/不展示。

**B 的优势（条件性，需 E1 通过）**：扩展只做「读 DOM + 打开自建 scheme」，权限最小、实现最简；应用侧复用现有 `make_session_no_redirect`、登录探针语义、Cookie 配置、下载/归档/校验链路；不依赖浏览器内响应可读性，因此不受 `redirect: manual`/`opaqueredirect`、SW 跨站 Cookie、内容脚本 CORS 等限制；最坏情况也可保留「手动粘贴 deeplink」降级。

**B 的代价/未验证点**：
- **B-1 应用仍需 Cookie**：不满足「应用免登录」；会话失效时用户需在应用设置页更新 Cookie（需在 GUI/错误文案引导）；当前 Cookie 以 TOML 字段存于用户目录（既有风险面，不新增存储但增加 deeplink 使用场景）。
- **B-2 兑换响应必须可确定性分类/解析**：若 E1-2 显示 Cloudflare/挑战/不稳定响应，或 E1-3 显示 200 HTML 只能用 JS 跳转解析，B 不可靠或不可行；不得执行脚本。
- **B-3 `client` 合规**：应用以 `client=booth-library-manager` 向 BOOTH 请求 deeplink，可能被视作非官方客户端使用官方参数；该风险与 A 同样存在（A 也在浏览器内请求同一 URL），且 `client` 不应擅自改动（E1-7 仅观察；#120/#122 当前约束不改）。
- **B-4 TTL/过期重取**：需 E1-4/E1-5 才能决定自动重取还是让用户重按；`dlurl` 不能落盘。
- **B-5 付费/已购**：需 E1-6 才能决定是否支持已购；未购付费不绕过；元数据缺失策略需 C 明确（默认保守）。
- **B-6 扩展仍存在**：B 只是把浏览器侧复杂度降下来，仍需要扩展入口（读 DOM + 打开 scheme）与商店/维护责任；无扩展时只能手动粘贴。

**条件性判断**：B 仅在 E1-1/E1-2（及 200 情形的 E1-3）通过、E4-2 证明内容脚本在真实扩展环境可读 deeplink 的前提下成立（E0 已证实两免费样本的属性在 DOM 中可读）；且需要维护者接受「应用仍保留 Cookie 依赖」。B 不是「已批准」，只是与 A 对等的候选。

### 3.3 其他候选（一并评估，不遗漏）

| 候选 | 说明 | 可行性/前置 | 改动面 | 主要风险/缺点 | 结论（条件性） |
|---|---|---|---|---|---|
| **混合/分阶段** | (a) A 主 + B 降级：能兑换时用 A（应用免 Cookie），否则把 deeplink 交应用（仍需 Cookie）；(b) B 先上线，后续视 E4 再加 A | 需 A 与 B 同时成立（或分阶段各自成立）；E1 + E4 证据都要 | D 同时支持两种载荷/分支；F 需实现交换与降级；E 的 scheme 需容纳两种形态 | 双路径/双错误矩阵/双测试面，凭据路径更复杂；A 的权限/合规问题仍在；维护成本最高；若 A 失败则退化成 B | 暂不作首选；若「免登录」为硬需求且 A 通过、同时希望无扩展/失败时有降级，再由 D1 明确混合策略与优先级；不要以「混合」为名回避 A/B 抉择 |
| **仅浏览器内下载 + 应用导入** | 扩展/用户在浏览器内完成下载，文件落 Downloads；应用只扫描/导入 | 不依赖应用 Cookie/scheme；但拿不到应用可用的 `dlurl`/元数据时只能人工导入 | F 或用户手工；D 仅导入/扫描（不属于本 ADR 的 deeplink 兑换）；不满足「复用现有归档/校验」目标 | 落点/命名/版本/variation 不可控；与官方 BLM 行为可能重叠；仍需用户整理；若扩展只能触发页面自身下载，按 SI-6 不得自动点击官方按钮，只能用户手动触发（见 E4-4） | 作为 A/B 均不可行或合规不可接受时的降级候选；不满足主目标，不建议作为主方案 |
| **仅手动粘贴** | 用户从浏览器复制 https deeplink（B 逻辑，应用仍需 Cookie）或复制 handoff/`dlurl`（若 D4 允许只读解析 handoff，则应用可不用 Cookie）粘贴给应用；无扩展、无 scheme | 无扩展/商店/协议前提；纯函数校验即可先行；对用户取 URL 的操作要求高 | D 支持粘贴解析/校验；无 E/F；文档说明获取方式 | UX 差、易错、用户未必能从页面拿到 URL；粘贴的 handoff/`dlurl` 仍是敏感 URL（不落盘/不回显）；`booth-library-manager://` 仅只读解析，不注册；未验证 `dlurl` 粘贴后是否仍有效/是否允许 | 必须保留的**保底/降级形态**（D8）；是否支持 handoff 粘贴由 D4/D10 明确；若 A/B 均不成立，可仅保留「手动粘贴 + 现有下载」或退回不实现 |
| **不实现** | 保持 A 单的 fail-closed：明确「暂不支持 deeplink」，只保留误抓修复 | 无需新证据；最低风险/维护成本 | 仅 #117 + 文档 | 不满足用户需求；但仍可避免错误承诺/权限/合规风险 | 若 E0/E1/E4 关键项 no-go、合规不可接受、或无维护者承担扩展/商店责任，则明确选择此项，并在 README/错误文案中写清 |
| **官方协议 opt-in 接管** | 将 `booth-library-manager://` 注册表指向本工具，作为**默认关闭**的可选项，在安装时或应用设置页允许用户主动启用 | 须满足更新后的 SI-1：默认保留系统原注册表项、绝不静默写入；开启前明确提示「官方 BOOTH Library Manager 的按钮将改由本工具打开」并需二次确认；关闭选项或卸载时恢复原值；且需对 `booth-library-manager://` handoff 载荷做完整安全校验 | 安装器可选组件 + 设置页开关 + 注册表备份/恢复逻辑 + `engine` handoff 解析校验 | 与官方 BLM 协议键存在互斥切换；安装/卸载或备份损坏可能导致恢复失败；跨用户 HKCU/HKLM 覆盖需实测 | **保留为 opt-in 辅助项（默认关闭）**（2026-12-18 / 2026-12-24 维护者定调）：主路径仍优先浏览器内注入扩展 + 自建 `booth-vault-toolhub://`，官方协议接管供用户按需开关，不冒充官方身份 |

---

## 4. 模型 A / B 对比表

| 维度 | 模型 A（浏览器内兑换，应用免 Cookie） | 模型 B（应用侧兑换，扩展只交 https deeplink） |
|---|---|---|
| **凭据处理** | 兑换在用户已登录浏览器内完成；扩展使用浏览器会话（不读 `document.cookie`，但请求需携带会话——是否被 SameSite/SW 限制待 E4）；应用**不读/不存** Cookie 用于此路径。浏览器登录仍是前提；其他功能是否仍需应用 Cookie 不变（README:151）。 | 应用继续读 `config.toml` Cookie（或 CLI/MCP 传参）并用 `make_session_no_redirect` 兑换；扩展不接触 Cookie。不新增 Cookie 存储，但扩大 Cookie 的用途与暴露面；会话失效时依赖应用设置页更新。 |
| **重定向可观测性** | 取决于 E4 实测：302 时内容脚本 `redirect: manual` 可能只得 `opaqueredirect`、读 `Location` 可能需 `webRequest.onBeforeRedirect`（额外权限；MV3 不能阻塞）；200 时需同源可读且响应结构稳定；SW 跨站 fetch 可能不带会话 Cookie。**未验证**，A 可行性直接取决于此。 | 应用侧 reqwest no-redirect 可直接读 3xx `Location`（现有设施 `make_session_no_redirect` 已具备）；200 时按 E1-3 确定性解析、不执行脚本；分类需 E1-1/E1-2/E1-3 实测。整体可观测性**较 A 确定**，但依赖 E1 结果。 |
| **安全与权限** | 扩展可能需 `webRequest`/host 权限/MAIN world（待 E4），与「最小权限」冲突风险高；`dlurl` 进入桥接，可能暴露于地址栏/历史/系统日志/进程列表（若走 scheme）；需 loopback + 一次性 token 或显式风险登记；应用免 Cookie 降低应用侧凭据集中，但扩展侧信任面更大。 | 扩展仅读 DOM + 打开自建 scheme，可保持最小权限（不 `cookies`/`webRequest`/`<all_urls>`/`downloads`、不读 `document.cookie`）；应用收到 https deeplink（仍按敏感 URL 处理），经 E 的 argv/URL 校验 + D 的白名单兜底，防伪造/SSRF/任意 URL；应用仍持有 Cookie（既有风险面）。 |
| **实现量** | 扩展侧：交换逻辑 + 响应/跳转解析 + 权限/浏览器兼容；应用侧：接收 `dlurl`/元数据 + 白名单/校验 + TTL/错误分类；D/E 部分可复用；F 复杂度高。若混合则再加 B 路径。 | 扩展侧：读 DOM + 构造/打开 scheme（+ 手动粘贴）；应用侧：复用 `make_session_no_redirect`/登录探针/下载归档，新增 deeplink 解析、兑换、响应分类、TTL/重取与错误矩阵；F 较简单。整体改动**较小**（在 E1 通过前提下）。 |
| **跨平台/安装** | 需要扩展（Chrome/Edge/Firefox 变体，商店或侧载）且需要应用协议/桥接；Windows 必须；macOS 未签名/未公证深链受限；Linux 未验证；无扩展时不可用。 | 同样需要扩展才能自动取 URL，但无扩展可手动粘贴降级；协议/安装限制与 A 相同（E）；扩展权限更少、跨浏览器更容易；B 下应用仍需 Cookie 引导。 |
| **维护与商店审核** | 扩展复杂、权限多 → 审核/隐私披露更重；BOOTH 响应/重定向/反爬变化可能直接破坏 A；MV3 浏览器差异；需要持续维护兑换逻辑；若 `webRequest` 被拒/审核失败则需降级。 | 扩展简单 → 审核风险相对较低（仍有页面注入 + 自定义 scheme 审核不确定性）；应用兑换依赖响应分类，BOOTH 改版需修 D；浏览器侧只依赖 DOM URL，改动面较小；维护责任仍需明确。 |
| **合规** | 浏览器内以用户会话请求含 `client=booth-library-manager` 的 deeplink；仍需评估上游语义/ToS、扩展是否被视为模拟官方客户端、浏览器侧读取响应的合规性；非官方披露；付费可及范围待 D3。**未验证**。 | 应用直接以 `client=booth-library-manager` 发请求，非官方应用使用官方 client 参数的表象更直接；可能被视为冒充官方客户端；但本质仍是用户自身会话的 HTTP 请求；不得擅自改 `client`；付费/风控边界待 D3。**未验证**。 |
| **体验 / 免登录** | 若可行，deeplink 下载无需在应用配 Cookie；但浏览器必须已登录；扩展失效/权限/审核/浏览器限制时功能不可用；`dlurl` 桥接窗口短。 | 应用必须保持有效 Cookie；过期需更新；浏览器仍需登录；复用现有设置页/错误引导；**不承诺免登录**。 |
| **证据依赖** | 核心：E4（A-1..A-5）；E0 已部分回填（免费 DOM/公开点击，两样本）；另需 E1-4（TTL）、E1-6（D3）、E1-7（client）、D4/D5/D6；E1-2/E1-3 可作为浏览器响应结构的旁证。 | 核心：E1-1/E1-2/E1-3；E0（免费样本已部分回填：DOM 属性可读、匿名 302）与 E4-2（内容脚本可读）；E1-4/E1-5（TTL/重取）、E1-6（D3）、E1-7（client）、E4-5（scheme 行为）。 |
| **失败/降级** | 失败 → B 降级（若保留，仍需 Cookie）/ 手动粘贴 / 不实现；扩展不可用或应用未运行时无法使用；TTL 过期需重按/重换。 | 失败 → 手动粘贴（应用仍有 Cookie）/ A（若可行）/ 不实现；会话失效给出 Cookie 引导；响应/未知形态 fail-closed。 |

> 表内「更稳/更小/更低风险」均是**在对应证据成立为前提**的条件比较，不构成选型结论。E4 的权限结果与 E1 的响应分类是决定表格哪一列成立的关键。

---

## 5. 安全不变量（对 D/E/F 的硬约束）

下列不变量是**验收判据**，不是建议。SI-1..SI-10 逐条承接 [#116](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/116) 的全局不变量；SI-11..SI-15 是本 ADR 针对 deeplink 凭据、handoff 与单点扩展补充的约束，已在表格中标注来源。

| 编号 | 不变量 | 在本 ADR / 下游的落点 | 验证方式 |
|---|---|---|---|
| SI-1 | **默认不注册、不接管、不冒充官方协议；接管仅作显式 opt-in**：默认状态保留系统原有 `booth-library-manager://` 注册表项，本工具不注册该协议；**仅当用户在安装时或设置页主动启用并确认「官方 BOOTH Library Manager 的按钮将改由本工具打开」后**，才允许把官方协议键指向本工具；关闭选项或卸载时必须恢复原值；**禁止静默写入**，禁止冒充官方身份；自建 scheme 使用 `booth-vault-toolhub`，冲突时换名不覆盖既有注册。 | D4/D5、E（#121）、F（#122）；E 默认只注册自建 `booth-vault-toolhub`；官方协议接管须提供备份与恢复原值机制；F 不触碰官方按钮。 | E：安装/卸载/开关切换后注册表恢复原值实测 + 代码审查；D：协议名常量与解析白名单测试。 |
| SI-2 | **无凭证泄漏**（#116）：Cookie、`dlurl`、`X-Amz-Signature`、`order_id`、账号不得进入 git、issue/PR、日志、错误、事件、`booth.txt`、目录名、夹具、截图、CLI/MCP 输出；测试只用占位；原始抓包只放仓库外系统临时目录并删除，不得放仓库内。 | 本 ADR 及 #118 报告、D/E/F 全部；D 用 `SecretUrl`（**拟新增**，master 与 PR #123 当前均未引入）脱敏；F 不把 `dlurl`/Cookie 写入页面/存储/日志；E 不记录 argv 到日志（注意关闭/规避插件 debug 构建 `tracing::warn!` 原文 URL）。 | D/E/F 单测、grep、评审；#118 提交前 grep 真签名/`_plaza_session`/Cookie 值；本 ADR 亦不得含真值。 |
| SI-3 | **不绕过登录/付费/风控**：未购不尝试；付费/已购不确定 fail-closed（除 D1/D3 明确降级并记录）；遇 403/429/Cloudflare/验证码停止；不自动化官方按钮、不批量/整店、不重放、不后台采集。 | §6 付费边界、D（#120）、F（#122）、E4 只读规范；限速沿用 0.5~0.8s（#116）。 | D 测试（付费/未购/元数据缺失）、F 行为验收、E4 采样记录；SI-15。 |
| SI-4 | **不信任外部输入**：校验 scheme/host/path/ID/长度/编码/白名单；`dlurl` 仅 https + B 实测的 S3/BOOTH 白名单；拒绝任意域、回环地址/私网、非 https、奇怪 scheme；不递归/不跟随非白名单重定向；URL 不当路径/命令/shell；不打开任意文件/程序；`booth-vault-toolhub://` 参数只当数据；冷启动/运行中/二实例统一过 engine 校验（不依赖 JS 侧）。 | D4/D5、D（#120）、E（#121）；E 把 argv URL 交给 engine；F 只构造本工具合法形态。 | D/E/F 纯函数单测 + 手工伪造 argv/scheme 验收（#116 测试要求）。 |
| SI-5 | **最小权限与不读敏感数据**（#116）：扩展不读 `document.cookie`、不申请 `cookies`/`webRequest`/`<all_urls>`/`downloads`（确需须按 SI-14 批准并记录）；不向第三方请求、不遥测、不远程代码、不 eval、不 innerHTML 注入；不改页面请求/`client`；应用只取功能所需最小数据；不抄 GPL/AGPL。 | F（#122）manifest/内容脚本；A 的 E4-2/E4-3 判据；D 的 Cookie 使用仅限既有 `resolve_cookie`；许可证 Apache-2.0。 | manifest 与代码审查、F 验收、商店材料；E4-2/E4-3 实测。 |
| SI-6 | **非侵入共存**（#116；v1.2 Amended）：不隐藏/替换/拦截/自动点击官方入口；不接管按钮/请求/官方协议；扩展默认允许对官方免费下载按钮做**无损双半胶囊并排包裹**（`.bvt-split-pill`，不改官方节点任何属性、保留原 `href` 与点击事件，载荷失效时无损解包还原；找不到官方按钮或多条 deeplink 时回落独立同级按钮栏）；卸载后页面/注册表恢复原样；官方 BLM 独立可用。 | D5/D6、F（#122）；页面入口与 E4-4 判据；E 卸载清理。 | E4-6 手工验证、F 验收（含无损解包与零属性修改单测）、E 安装/卸载实测。 |
| SI-7 | **单文件/显式操作**（#116）：一次点击一个 downloadable / 一个 variation；不批量、不整店、不遍历、不重放、不后台采集；幂等/去抖/不覆盖（重复点击、多 variation 不覆盖既有；沿用 engine 幂等/留档契约）。 | D（#120）幂等/去重、F（#122）一次点击、D7；保持 `quarantine_existing`/`is_locally_valid` 等既有契约。 | D/F 测试 + 验收；重复点击/多 variation 样例。 |
| SI-8 | **不破坏既有行为契约**（#116）：失败留痕（`download::fail`）、`integrity::package_health_of`、假 HTML、Cookie 逐个注入、`is_locally_valid`、`quarantine_existing`、限速、三端 JSON/退出码；超时只加探针，下载链路不加全局 timeout；Tauri vendor 模板 ASCII/同步合并/实测；`check-tauri-versions.sh` 通过；CI 不跑 `tauri build`/浏览器 → 本地实测并如实记录，不把未跑说成通过。 | D/E/F 回归与门控；E 改 `Cargo.toml`/`package.json` 同次过版本一致性门控；F 不动 CLI/MCP 契约。 | `cargo fmt/clippy/test`、`check-tauri-versions.sh`、D/E/F 验收记录；如实标注未跑项。 |
| SI-9 | **fail-closed**（#116）：未知响应/非白名单/无法分类/付费/已购/元数据缺失/签名失效/未登录/协议或浏览器失败一律默认拒绝并给可操作错误，不猜测、不降级到不安全路径；降级必须由 ADR 显式定义且不破坏 SI-1..8。 | §6、D7、D（#120）错误分类、E 启动参数、F 失败提示。 | D 测试全类别；E/F 失败路径验收。 |
| SI-10 | **无证据不宣称**（#116）：官方入口=网页按钮 + `booth-library-manager://`；未查到官方扩展（措辞「未发现」）；BLM 0.7.0 截图未验证；不虚构官方 API；文案只描述已验证事实与承诺边界；A/B 未 Accepted 前文档/UI/错误文案不得宣称支持 deeplink 或免登录。 | §2.3、D2、D6、D/E/F 文案与 README；#118 报告作为证据来源。 | 文档审查 + grep；F 商店/页面文案评审；决策记录。 |
| SI-11 | **凭据最小暴露与短时效**（本 ADR 补充）：`dlurl` 只在内存/请求中使用；不落盘、不进日志/历史/`booth.txt`/事件/GUI 错误/CLI/MCP 输出；默认不展示完整 URL；`dlurl` 入 argv 是已知暴露面（进程列表/日志/历史/地址栏；#121 风险），A 若必须传须评估 loopback + 一次性 token 或由维护者显式接受并记录；B 的 deeplink 同样按敏感 URL 处理；约 180s TTL（待 E1-4）内尽快使用，过期按 D7 处理。 | D4/D5、D7、E（#121）不记录 argv、F（#122）不在页面/历史暴露 `dlurl`；D 用 `SecretUrl`（**拟新增**）。 | D/E/F 脱敏测试、日志/历史/进程检查、验收；ADR 风险登记。 |
| SI-12 | **handoff 严格校验（默认只读解析，接管仅 opt-in）**（本 ADR 补充）：未开启官方协议 opt-in 接管时，`booth-library-manager://` 只作为粘贴输入的只读解析对象；仅当用户按 SI-1 显式启用 opt-in 接管后，本工具方可从 OS 协议事件接收该 handoff 载荷；无论粘贴或协议唤起，均须严格执行字段/长度/编码/域名白名单校验，不转发调用官方客户端、不落盘、解析失败即拒绝；不把 handoff 当官方 API/承诺。 | D4/D10、D（#120）解析器、E（#121）默认不注册官方协议、仅 opt-in 切换并可恢复。 | D 单测（order_id 空/非空、超长、非法字段、路径穿越）；E 安装/卸载/开关恢复实测。 |
| SI-13 | **非官方身份与许可**（本 ADR 补充）：扩展/应用不得宣称官方、合作或背书；名称/图标/品牌避免与官方混淆；README/商店/页面按钮披露非官方工具；遵循本仓 Apache-2.0，不抄 GPL/AGPL 代码；第三方扩展/文章仅作公开观察参考，不复制其代码。 | D6、D2、F 文案/品牌、文档；许可证红线见本仓 AGENTS.md。 | 文档/商店审查、许可复核。 |
| SI-14 | **权限例外审批**（本 ADR 补充；v1.3 Amended 已批准）：若 E4 证明免应用 Cookie 路径必须额外权限（如 `webRequest`）或例外行为，ADR 必须记录：用途、最小范围、替代方案及失败原因、隐私披露影响、维护者书面批准。**2026-12-25 v1.3 批准记录**：经 Edge 160 实测 `onHeadersReceived` 184ms 捕获 `302 Location` 且 `userActivation=true`，维护者 `XChen446` 批准最小例外 `permissions: ["webRequest"]`、`host_permissions: ["https://booth.pm/*"]`、纯内存事件脚本 `src/bg.js`（仅监听 `https://booth.pm/downloadables/*/deeplink*`，严禁 `cookies` / `downloads` / `<all_urls>` / 持久化 / 遥测），保留模型 B 自动回落及官方 `booth-library-manager://` opt-in 可选接管。 | A-3、D6、F manifest、D1 裁决；E4-2/E4-3 与 v1.3 实测结论。 | E4 证据、`pack.mjs` `validateManifestSecurity` 单测、ADR 决策记录。 |
| SI-15 | **停止条件与证据纪律**（本 ADR 补充）：遇 Cloudflare/403/429/验证码/登录失效/可疑风控立即停止，不重试绕过；E0/E1/E4 遵守 #118 脱敏、时间盒（≤1 人日）、不批量；证据不足时标「未验证」并暂缓，不把推断当事实；#118 失败/中止不阻塞 #117，但 C 据此决定暂缓/降级/不实现，不得强行 Accepted。 | §2、§8、#118 执行、ADR 状态；#119 非目标（不采样真 Cookie/签名）。 | #118 报告与中止记录；ADR 证据矩阵的「未验证」显式标注。 |

> 说明：SI-11..SI-15 为本 ADR 新增编号，请维护者确认是否保留为 ADR 正式编号；它们不扩大 #116 的承诺，只把 deeplink 特有的凭据暴露面、handoff 只读性、非官方身份与证据纪律显式化。

---

## 6. 付费 / 已购 / `order_id` 边界（可执行默认）

**目标范围与未验证前保守原则**：维护者（2026-12-24，D3）明确目标覆盖**免费 + 用户已购**（All in）；同时在 #118 E1-6 已购样本核验完成前保持安全红线——未购付费**绝不**发起兑换或下载、不尝试绕过；已购路径须在 E1-6 证实响应与 `order_id`/凭证语义后才开放实现，未证实前保持 fail-closed；`order_id` 语义未证实前**不作为唯一判据**；不保存、不展示、不记录订单信息；任何无法判断的情形一律 fail-closed（SI-9）。

| 场景 | 判据（待 E1-6 验证） | 默认动作（D3 未决前） | 开放/变更条件 |
|---|---|---|---|
| 确定性免费 | E1-6 证实免费样本的 `order_id` 为空/无付费信号/`price == 0`，且 E1-2/E1-3 响应可确定性分类 | 可兑换/下载；元数据若缺失按 D7 处理，不得错归档/覆盖既有；仍受全部 SI 约束 | E1-2/E1-3 通过 + E1-6 确认免费信号 + D1 选定 A/B |
| 已购（有付费信号 / `order_id` 非空，且 E1-6 证实为已购标志） | E1-6 已购样本（需用户提供）；响应/凭证可用 | **默认不开放，不发起**；拒绝并给明确文案（避免误判/越权） | E1-6 已购样本 + D3 明确「支持已购」+ 合规确认；写入 ADR 后才实现 |
| 未购付费（`price != 0` 且未购/无凭证） | `price != 0`；订单/已购凭证缺失 | **拒绝**：不发起兑换、不下载、不探测绕过；提示在 BOOTH 购买或使用官方渠道 | **永不开放**（SI-3）；已购仅指用户自己的已购 |
| 元数据缺失但无付费信号（只有 `dlurl`，缺 `order_id`/`price`/`item_id`） | 无法确认免费/已购/未购 | **默认拒绝**（fail-closed）；不得默认当作免费。若 D3 明确批准受限降级，须记录风险、确定性目录/待补全、不覆盖、不展示订单（D7 细化） | D3 显式决策 + 风险记录 + 测试；建议默认拒绝直到证据充分 |
| 元数据缺失/存在但无法判断付费属性 | 无 `price` 且 `order_id` 语义不明 | 拒绝；提示回浏览器/BLM 或走手动流程 | 需 E1-6 后才能分类 |
| 响应无法分类 / 未知形态 / 假 HTML / Cloudflare / 403 / 429 | E1/E4 观察 | 拒绝并停止（SI-9/SI-15）；错误文案区分 S3 过期、会话失效、网络、风控（D7） | 待 E1 补充证据或页面改版修复 |
| 订单信息展示 / 保存 | 任何 `order_id`、购买记录、账号信息 | 默认**不保存、不展示、不写日志/文件名/`booth.txt`/事件/夹具**；`dlurl` 亦不落盘 | 任何变更需 ADR Amendment + 隐私评审；本文不建议 |

**补充约束**：
- 付费/已购未验证前，对外**不承诺**支持付费或已购；文案不得暗示「已购也能用」或「免费都能用」超出证据边界。
- 测试只用占位脱敏样本；不得在 issue/PR/夹具中出现真实订单号、账号、Cookie、签名；#118 报告不得记录账号/订单真值。
- 若 E1-6 发现 `order_id` 语义与直觉相反，或付费响应与免费响应不可区分，则默认策略改为「仅在有确定性免费信号时开放」，其余拒绝；不得以「先试一下」方式探测付费 deeplink。

---

## 7. 维护者决策问题（D1–D10）

> 本表用途：把 #119 的 D1–D9 与 #121 发现的 MSRV 问题、手动粘贴/handoff 边界、付费/已购细化，整理为**可逐项拍板**的问题。每项建议均为**条件性建议**，不是定论；未拍板的项不得由 D/E/F 自行默认。

| 编号 | 决策问题 | 选项 | 本文条件性建议（非定论） | 未决影响 / 解锁 |
|---|---|---|---|---|
| **D1** | 凭据模型与入口策略；A 还是 B；扩展与官方协议接管的关系 | A；B；混合/分阶段；仅浏览器内下载+导入；仅手动粘贴；不实现 | **入口已定调（2026-12-24）**：优先浏览器内注入扩展，官方 BLM 协议接管作为安装时或运行时可调整的 opt-in（默认关闭）。**凭据模型 A vs B 仍暂缓选型**，待 #118 E1/E4 报告后按 §8.5 分支表最终裁决；不预选、不把 B 当已批准。 | 冻结 D/E/F 模型相关实现与对外承诺；ADR 核心决策；决定 #122 扩展是否含浏览器内兑换与 #120 是否保留 Cookie 兑换 |
| **D2** | 对外承诺与边界：是否宣称支持 deeplink / 免登录；免费/已购/未购分别承诺与报错；与 BLM 共存/页面改版兼容；TTL 自动重取还是提示重按 | 承诺范围矩阵；文案口径；是否提供自动重取 | Accepted 前**不对外宣称**支持 deeplink/免登录。文案只写已验证事实；若 B：明确「应用仍需 Cookie，不承诺免登录」；若 A：仅承诺「deeplink 兑换环节不依赖应用 Cookie」，浏览器仍需登录、其他下载仍可能需 Cookie（README:151）；免费/已购/未购分别报错；明确官方 BLM 接管为默认关闭的 opt-in 且卸载可恢复；TTL 按 E1-4/E1-5 与 D7。 | 解锁 README/UI/错误文案/发布说明；影响用户预期与客服/issue 口径 |
| **D3** | 付费/已购范围；`order_id` 语义采用；已购缺凭证；元数据缺失但无付费信号是否降级 | 仅免费；免费+已购；已购缺凭证拒；元数据缺失降级/拒绝 | **已拍板目标（2026-12-24）**：免费 + 用户已购（All in）；未购付费永不绕过；元数据缺失默认拒绝；已购路径须等 #118 E1-6 已购样本核验通过后解锁，核验前保持 fail-closed；`order_id` 未证实前不作唯一判据；默认不保存/展示订单（§6）。 | 解锁 D 的付费/已购判定与错误文案、F 是否提取 `order_id`、E 参数 |
| **D4** | 自建 scheme 命名、URL 形态/host/path/参数/编码/长度上限；是否把 `dlurl` 放入命令行；官方协议 opt-in 接管边界 | `booth-vault-toolhub`（v1.1 修订）；备选名；参数契约 | **已拍板（2026-12-25 v1.1 修订）**：自建 scheme 定为全名 `booth-vault-toolhub`（避免全局冲突，与产品名及官方 `booth-library-manager://` 对称；原 v1.0 暂定 `boothvault` 已由 v1.1 修订），URL 形态为 `booth-vault-toolhub://deeplink?url=<percent-encoded https deeplink>`（上限 2048 字符，禁止多层嵌套）；官方 `booth-library-manager://` 按 SI-1 保留为默认关闭的 opt-in 接管项（关闭/卸载恢复原值）。 | 解锁 E 的 `schemes`/注册表/校验、D 的解析、F 的 URL 构造 |
| **D5** | 桥接方式：自定义 scheme / 本地回环 HTTP / 剪贴板+粘贴 / 页面内下载+导入 / 官方协议 opt-in 接管 | 主桥接 + 辅助 + 保底 | **已定调（2026-12-24；v1.1 同步 scheme）**：浏览器扩展 + `booth-vault-toolhub://` 自定义 scheme 为主路径；官方 `booth-library-manager://` 接管作为安装期/运行期 opt-in 选项（默认关闭，遵守 SI-1）；**手动粘贴永久保底**；loopback 仅在 A 的 `dlurl` 暴露不可接受时再评估。 | 解锁 E/F 的桥接实现与安全评审 |
| **D6** | 扩展产品/合规/维护：上架或离线分发；浏览器与版本矩阵；权限清单；非官方身份；油猴位置 | 商店上架；离线 `.crx`/`.xpi` 分发；油猴原型 | **已拍板（2026-12-24）**：**不考虑官方商店上架，直接分发离线 `.crx` / `.xpi` 包，油猴脚本后置**。仅作用于 `*.booth.pm` 商品页、显式本工具按钮、只读所需 DOM；不读 Cookie、不遥测、不改 `client`；发布文档须如实说明非官方身份以及 Chrome 正式版对离线 `.crx` 侧载的策略限制（需在 E4/F 实测开发者模式解压加载 / Edge / Firefox 自签名 `.xpi` 安装路径）。 | 解锁 F 的打包与分发口径；避开商店审核阻塞，同时明确离线侧载约束 |
| **D7** | 运行时/TTL/重试/失败文案/元数据缺失降级/幂等 | 180s 预算；自动重取或提示；最大次数；错误分类；降级规则 | 180s 预算待 E1-4 实测；自动重取仅当 E1-5 证明可行且维护者批准：B 最多 1 次，A 不自动重取（只能请用户回浏览器重按）；S3 过期/会话失效/网络/Cloudflare/404-HTML/未知分别文案；失败留痕沿用既有契约；下载链路不加全局 timeout；幂等/去抖/多 variation 不覆盖；`dlurl` 不落盘/日志/历史/`booth.txt`/事件；元数据缺失默认拒绝；A 路径不因缺应用 Cookie 失败。 | 解锁 D 的错误矩阵/重试、E 启动延迟处理、F 提示 |
| **D8** | 平台与安装范围：Windows/macOS/Linux；便携版；`BOOTHVAULT_TOOLHUB` 清理口径 | Windows+macOS 首期；Linux 不支持；便携版默认不写协议注册表 | **已拍板（2026-12-24）**：**Windows + macOS 均纳入首期目标**，Linux 暂不支持（无发布工件、CI 不跑 `tauri build`）；便携版**默认不写协议注册表**（保持设置页 opt-in 且可清理）。备注：`main.rs` 当前每次启动写 HKCU `BOOTHVAULT_TOOLHUB` 环境变量（便携版同样生效），且 MSI `Environment` 表会整值删除该变量可能误删便携版写入值——两项差异与修复归属纳入 #121 处理；macOS 当前 release 走 `--no-sign`，需装到 `/Applications` 且运行期不可注册协议，须真机实测并如实说明。 | 解锁 E 的安装器/注册表/平台声明、F 的平台矩阵、README 支持范围 |
| **D8b** | MSRV 与 deep-link/single-instance 插件版本 | 升至 Rust 1.90（已拍板） | **已拍板（2026-12-24）**：**MSRV 升至 `1.90`**（同步更新 `Cargo.toml`、`AGENTS.md`、`README.md`）。依据 #121 静态预检：当前已锁定的 `tauri 2.12.6` / `tauri-build 2.7.5` / `tauri-plugin 2.7.3` 本身已要求 Rust 1.90，`1.88` 为既存失配；`deep-link 2.6.3` 与 `single-instance 2.5.5` 同为 1.90；原「锁旧版保 1.88」与「1.94」两项已删除（前者不兼容 2.12.x，后者来自未发布 HEAD）。 | 解锁 E 的依赖引入与 CI 工具链基线 |
| **D9** | ADR 落点、状态、决策人、回滚与评审确认 | `docs/adr/0001-deeplink-credential-model.md`；`docs/adr/README.md` | 按 §10：落 `docs/adr/0001-deeplink-credential-model.md` + 索引；本 ADR 为唯一真源，`docs/ARCHITECTURE.md:111-122` 的 ADR 表在本 ADR Accepted 后补一行链接（此前不改动该文件）；状态 `Proposed → Accepted → Superseded/Amended`；C 未 Accepted 前冻结 D/E/F 依赖部分。 | 解锁 ADR 接受与下游；决定审计与变更流程 |
| **D10** | 手动粘贴 / handoff 解析 / 不实现 / 官方协议 opt-in 的边界 | 手动粘贴永久保留；handoff 按 SI-12 校验；官方协议仅 opt-in | 手动粘贴**永久保留**；`booth-library-manager://` 未开启 opt-in 时仅只读粘贴解析，开启 opt-in 后可接收 OS 协议唤起并遵守 SI-1/SI-12；若 E1/E4 证据或合规不可行，保留退回「手动粘贴 / 不实现」的降级出口。 | 解锁 D 的输入面、E/F 范围与用户降级路径 |

### 7.1 决策记录表（2026-12-24 终签 `Accepted`）

| 编号 | 结论 | 决策人 | 日期 | 依据（#118 报告链接/评审记录） | 被否选项与理由 | 回滚触发/动作 |
|---|---|---|---|---|---|---|
| D1 | **确立模型 B 为主路径**（离线扩展 + `booth-vault-toolhub://` 应用侧 Cookie 兑换），**官方 BLM 协议接管作安装期/运行期 opt-in（默认关闭，免应用 Cookie 辅助路径）** | `XChen446` | 2026-12-24 | [#118 E1/E4 报告](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118#issuecomment-8037117835) + 12/18 & 12/24 终签 | 排除最小权限模型 A（Chromium `ERR_UNSAFE_REDIRECT` 不可读 `Location`）；否决默认静默接管官方协议 | 若 BOOTH 改版导致应用侧兑换触发风控或结构失效，关闭自动兑换退回手动粘贴 / opt-in |
| D2 | 文档与 UI 明确区分两条路径：扩展 + `booth-vault-toolhub://`（模型 B）需应用 Cookie，不承诺「全应用免登录」；仅在用户主动开启官方 BLM 协议 opt-in 接管时免应用 Cookie；明确非官方身份，且免费/已购/未购分别报错 | `XChen446` | 2026-12-24 | D1/D3/D6 终签结论 | 否决笼统宣称「应用免登录」或「官方兼容」 | 文案超界即撤回并恢复保守表述 |
| D3 | 目标覆盖**免费 + 用户已购**（All in）；未购永不绕过；已购须经 E1-6 样本核验后解锁，核验前 fail-closed | `XChen446` | 2026-12-24 | 12/24 维护者拍板；显式接受 E1-6 暂缺不阻塞免费路径 | 否决「首期永久排除已购」；保留「核验前 fail-closed」防误判 | 若 E1-6 无法稳定区分已购/未购或触发风控，收缩回仅确定性免费 |
| D4 | 自建 scheme 修订确认为全名 `booth-vault-toolhub`（`booth-vault-toolhub://deeplink?url=<encoded https deeplink>`，原 v1.0 为 `boothvault`）；官方 `booth-library-manager://` 按 SI-1 仅作 opt-in（默认关闭）；参数契约由 D/E/F 共享（98 B deeplink / 540 B handoff 均远低于 argv 上限） | `XChen446` | 2026-12-25 | 12/25 维护者修订拍板 + E1-2/E4-2 实测长度 | 否决默认占用官方协议；v1.1 弃用短名 `boothvault` 以避免全局冲突并与官方 `booth-library-manager://` 对称 | 发现全局冲突则换备选 scheme 名并清理旧键 |
| D5 | 主路径为浏览器扩展 + `booth-vault-toolhub://` 自定义 scheme，辅以安装/运行期 opt-in 官方协议接管，手动粘贴永久保底 | `XChen446` | 2026-12-24 | 12/18 & 12/24 拍板（v1.1 同步 scheme） | 不引入本地回环 HTTP（模型 B 不经 scheme 传 `dlurl`） | 桥接被浏览器/OS 拦截时降级手动粘贴 |
| D6 | **不考虑商店上架，直接分发离线 `.crx` / `.xpi` 包；油猴脚本后置** | `XChen446` | 2026-12-24 | 12/24 拍板；降低商店审核与账号维护耦合 | 否决「首期必上 Chrome/Edge/Firefox 商店」与「必须先油猴再 MV3」 | 若浏览器策略收紧导致离线包不可安装，启用后置油猴脚本或仅手动粘贴/opt-in |
| D7 | 实测 `X-Amz-Expires=180`、过期响应为 `301 → https://booth.pm/downloadables/<id>`、E1-5a/b 重取全通；**定案**：`dlurl` 下载器把 `301/302 → booth.pm/downloadables/*` 归类为签名过期（不跟随重定向），模型 B 最多自动重取 1 次，opt-in 无 Cookie 路径过期提示回浏览器重按 | `XChen446` | 2026-12-24 | [#118 E1/E4 报告（E1-4 / E1-5）](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118#issuecomment-8037117835) | 否决仅凭 S3 `403` 判过期（实测为 `301`）与无限自动重取 | 过期行为异常则关闭自动重取，一律提示回浏览器重按 |
| D8 | **Windows + macOS 均纳入首期**，Linux 暂不支持；便携版默认不写协议注册表（opt-in）；`BOOTHVAULT_TOOLHUB` MSI 整值删修复归属 #121 | `XChen446` | 2026-12-24 | 12/24 拍板 + #121 静态预检 | 否决「macOS 首期排除」与「便携版静默写协议注册表」 | macOS 未签名深链实测不可靠时降级标注为实验性 |
| D8b | **MSRV 升至 Rust `1.90`**（同步更新 `Cargo.toml`、`AGENTS.md`、`README.md`） | `XChen446` | 2026-12-24 | #121 静态预检（锁定 `tauri 2.12.6` 栈已要求 1.90） | 否决「锁旧插件保 1.88」（与 2.12.x 不兼容）及「升至 1.94」（未发布 HEAD） | 若 CI/目标平台发现 1.90 构建阻塞，另行评估工具链版本 |
| D9 | 落点 `docs/adr/0001-deeplink-credential-model.md` + `docs/adr/README.md`，并在 `docs/ARCHITECTURE.md` 补一行索引链接；状态正式转为 `Accepted` | `XChen446` | 2026-12-24 | 维护者终签确认 | —— | 后续变更走 `Amended` / `Superseded` |
| D10 | 手动粘贴永久保底；handoff 按 SI-12 校验（未开 opt-in 仅只读解析）；保留异常时退回手动粘贴的降级出口 | `XChen446` | 2026-12-24 | 12/18 & 12/24 拍板 | 否决转发调用官方客户端 | 任一自动路径异常时切回手动粘贴 |

### 7.2 需要维护者 / 用户提供的输入

1. **对 D1–D10 的逐项答复**：尤其 D1（A/B 与「应用免登录」是否硬需求）、D2（对外承诺）、D3（付费/已购/`order_id` 边界）、D6（是否正式发布扩展、商店账号与维护责任人）、D8（平台范围）、D8b（MSRV 决策）、D9（ADR 落点/命名）。
2. **#118 采样条件**：可用的已登录 BOOTH 会话与环境（免费样本必选；付费/已购样本**有则提供**且获用户授权）；允许的浏览器/版本与时间盒（≤1 人日）；触发风控即停的约定。
3. **合规/ToS 评审**：`client=booth-library-manager` 的语义与合规性、自动兑换/浏览器内请求、扩展页面注入、商店审核责任、非官方身份、付费商品可及范围、是否需法务/维护者书面结论。
4. **E4 原型条件**：演示浏览器（Chrome/Edge/Firefox）与油猴/临时扩展环境；是否允许只读原型（不改页面、不触发下载）。
5. **维护与发布**：扩展由谁长期维护、商店账号归属、页面改版修复与弃用下线流程；是否接受侧载/油猴降级。
6. **已购样本的授权与脱敏规则**：不记录账号/订单真值、不把签名/Cookie 写入报告；样本仅用于 E1-6 结构观察。
7. **确认命名与落点**：`boothvault`（及备选）是否可用；`docs/adr/0001-deeplink-credential-model.md` 与 `docs/adr/README.md` 是否接受（若维护者另有 ADR 约定则遵从）。

---

## 8. 证据矩阵与 go / no-go

> 下列实验编号对应 [#118](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118) 的 E0 / E1 / E4；X-* 为不依赖 #118 的前置/并行输入。**当前状态：E0 已发布并回填（2026-12-18 匿名公开采样，2 个免费样本；见 [E0 报告评论](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118#issuecomment-7822017075)）；E1 / E4 仍无报告、全部「未验证」**。下表的 Go/No-go 是**判据**；E0 已按判据给出有限结论（仅公开、免费、单时间窗），不得外推为付费或登录态结论。E1/E4 报告发布后同样回填日期、链接与结论。

### 8.1 E0：商品页 DOM（免费必选；付费/已购有则采）

> **E0 回填结论的覆盖范围**：2026-12-18（+08）匿名公开采样，仅 2 个免费商品页（7437723、7858580）与 1 个时间窗；不登录、不带 Cookie、不跟随重定向；付费 DOM、登录态响应、浏览器内行为、Cookie 属性均未覆盖。`[已核实：E0 采样范围]` 其余保持未验证；不改变 E1/E4 任何行的状态。

| 编号 | 验证假设 / 内容 | Go 判据（支持 A/B 自动入口） | No-go / 不足判据 | E0 结论 / 证据（2026-12-18） | 结果影响与下一步 |
|---|---|---|---|---|---|
| E0-1 | 免费样本 DOM 含 `deeplinkDownloadableUrl`（或等价物），位置/字段/是否在 DOM 属性中可稳定选择；给 F 选择器候选 | ≥1 免费样本给出可复核 DOM 证据与稳定选择器；URL 可由内容脚本只读获取 | 只在页面 JS 闭包/需 MAIN world/无法稳定读取/字段不存在 | **Go（限两免费样本；内容脚本可读性归 E4-2）**：`div.js-download-free-button` 的 `data-dropdown-items` 可读（HTML 转义 JSON），含 `deeplinkDownloadableUrl`；选择器候选 `[data-test="other-downloads-button"]`、`[data-dropdown-items]`、`.js-download-free-button`；按 `client=booth-library-manager` 过滤；两页均命中。仍缺：付费页 DOM、更多样本/长期稳定、真实内容脚本环境 | Go：F 可实现按钮取 URL，B 可构造 scheme 参数（待 E4-2 确认内容脚本可读）；No-go：A/B 自动入口均不可行，退化手动粘贴/页面触发；D1 重评；**当前仅部分成立** |
| E0-2 | 随 variation 变化、多入口、登录/地区差异、官方点击机制（链接/表单/JS） | 差异可文档化；F 能按 variation 取对应 URL、多入口去抖；不改官方按钮即可共存 | 差异不可预测/依赖登录态动态注入/需拦截或替换官方入口 | **部分已验证**：deeplink query 携带 `variation_id`（7437723→12451400、7858580→13162134）；两页各 1 个下拉容器（7437723 含 BLM + VRoid 两项，7858580 仅 BLM 一项）；官方点击=顶层 `window.location.href = deeplinkDownloadableUrl` + 1.5s `confirm` fallback（`blur`/`pagehide` 取消）；`data-is-external=false`。仍缺：同商品多 variation 对照、多入口/多容器、登录/地区差异、长期稳定 | Go：F 设计多 variation/去抖/幂等（按 `client=booth-library-manager` 过滤）；No-go：限定单 variation/文案或退化手动；影响 D5/D6/F；**当前部分成立** |
| E0-3 | `deeplinkDownloadableUrl` 与元数据字段长度/字符集/编码后长度；是否含特殊字符 | 长度在 D4 上限内；可标准 URL 编码/解码往返（D/F 共用契约） | 超长/编码不稳定/含不可控字符 | **部分已验证**：两样本 BLM deeplink 为常规 ASCII query，可解析/可经标准 URL 传递；`data-dropdown-items` 属性长度 706/349 B（含转义与全部下拉项，**不是** URL 上限）；未测编码后长度、全局上限、特殊字符/超长文件名、付费样本 | Go：D4 定上限与编码（仍需补测后定稿）；No-go：评估 loopback/剪贴板/缩短（D5）；影响 E/F 参数设计；**当前部分成立** |
| E0-4 | 官方入口结构与只读共存可行性（不隐藏/替换/自动点击官方按钮） | 本工具按钮可独立放置于「その他のDL方法」旁并共存；官方按钮行为不受影响 | 必须改官方按钮/拦截/自动点击才能取 URL | **部分已验证**：入口为独立的 `div.js-download-free-button` 与下拉项（`data-test="other-downloads-button"`），可只读提取；无需改/隐藏/替换/自动点击官方按钮；两页 `data-is-external=false`。仍缺：真实扩展/油猴环境、与官方按钮同页交互实测（E4-2/E4-4） | Go：SI-6 可满足；No-go：自动入口 no-go，退化手动粘贴/仅 B 手工复制；影响 F/D1；**当前部分成立** |

### 8.2 E1：应用侧/HTTP 兑换矩阵（2026-12-24 已回填 E1-1..E1-5、E1-7）

| 编号 | 验证假设 / 内容 | Go 判据 | 2026-12-24 实测结论（[#118 报告](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118#issuecomment-8037117835)） | 结果影响与下一步 |
|---|---|---|---|---|
| E1-1 | 无 Cookie 的 no-redirect GET 基线（同一 deeplink） | 观察到未登录拒绝/302 到登录；证明会话是兑换必要条件 | **Go（已验证）**：`302 Found` → `https://booth.pm/users/sign_in`（0 B） | 证实会话为兑换必要条件 |
| E1-2 | 带 Cookie 的 no-redirect GET：状态码、`Location`、`Content-Type`、响应体形态、3xx 目标 | 可确定性取得 `dlurl` 且域可入白名单，无挑战/脚本依赖 | **Go（已验证，模型 B 成立）**：`302 Found`（0 B）→ `Location: booth-library-manager://item-import?...`（540 B），内嵌 `https://s6.booth.pm/...` `dlurl`（360 B，`X-Amz-Expires=180`） | #120 直接复用 `make_session_no_redirect` 解析 `302 Location`；白名单必须覆盖 `*.booth.pm` |
| E1-3 | 若 200 HTML：跳转机制检查 | 无需执行脚本即可确定性提取 | **Go（不适用，响应为 `302` 0 B）**：无 HTML/JS 跳转 | 模型 B 零脚本风险 |
| E1-4 | TTL：`X-Amz-Expires` 真值、有效期内与过期后响应 | 观察到明确 TTL 与过期特征 | **Go（已验证，重大修正）**：`X-Amz-Expires=180`；有效期内 `Range: bytes=0-0` → `206`（`application/zip`）；等 192s 过期后 → **`301` → `https://booth.pm/downloadables/<id>`**（非 S3 403 XML） | #120 必须把 `301/302 → booth.pm/downloadables/*` 识别为签名过期且禁止跟随 |
| E1-5 | 过期后重取：a 重 GET 同 deeplink；b GET `/downloadables/<id>?variation_id=<vid>` | 至少一条路径可重取且不触发风控 | **Go（已验证，两条全通）**：E1-5a 返回新 `302 → booth-library-manager://...`（`s6.booth.pm`）；E1-5b 返回 `302 → https://cdn-s6.booth.pm/...`（`X-Amz-Expires=180`） | 支持模型 B 最多自动重取 1 次；CDN 白名单确认含 `s6.booth.pm` / `cdn-s6.booth.pm`（`*.booth.pm`） |
| E1-6 | 付费/已购样本：`order_id` 非空形态与响应差异 | 免费与已购响应可区分 | **未验证**（本轮仅免费样本） | 维持 D3 目标，但已购路径在补测前保持 fail-closed |
| E1-7 | `client=booth-library-manager` 是否必需 | 观察缺失时的响应差异 | **已验证（必传）**：删 `client` 后返回 `400 Bad Request`（0 B） | 生产严禁删改 `client=booth-library-manager` |

### 8.3 E4：浏览器侧（2026-12-24 已回填 E4-2、E4-3）

| 编号 | 验证假设 / 内容 | Go 判据 | 2026-12-24 实测结论（[#118 报告](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118#issuecomment-8037117835)） | 结果影响与下一步 |
|---|---|---|---|---|
| E4-1 | 已登录浏览器正常点击链路 | 复现公开链路 | **已由 E1-2 + E0 互证**：点击后顶层导航到 `/downloadables/<id>/deeplink`，服务端直接 `302` 到 `booth-library-manager://item-import?...` | 官方协议 opt-in 接管天然可直收服务端 `302` 产出的 `dlurl` |
| E4-2 | 内容脚本（最小权限）只读 DOM 取 https deeplink | 隔离世界可读 `deeplinkDownloadableUrl`，不读 Cookie | **Go（已验证）**：已登录页 `[data-dropdown-items]`（662 B）可直接读取，取到 98 B 的 `deeplinkDownloadableUrl` | 确认模型 B 的最小权限扩展入口可行 |
| E4-3 | **A 的核心**：最小权限 `fetch(..., { redirect: 'manual' })` 拿 `dlurl` | 稳定拿到 `dlurl` 且不申请 `webRequest` 等高危权限 | **No-go（已验证）**：Edge/Chrome 160 直接报错 `net::ERR_UNSAFE_REDIRECT 302 (Found)` 并抛 `TypeError`，JS 无法读取 `Location` | **排除最小权限模型 A**；主路径确立为模型 B（+ 官方协议 opt-in 免 Cookie 辅助） |
| E4-4 | 仅触发页面自身下载降级 | 显式手势触发 | 不作为主路径（模型 B 已 Go） | 无需采用 |
| E4-5 | 离线 `.crx`/`.xpi` 侧载与自定义 scheme 唤起弹窗 | 目标浏览器可在用户手势下打开 `booth-vault-toolhub://` | **未验证**（转入 #121 / #122 真机验收） | #121 / #122 实测并记录支持矩阵 |
| E4-6 | 只读无副作用可复现 | 无风控、不改官方按钮 | **Go（已验证）**：本轮 E4 只读采样零副作用、未触发风控 | 符合 SI-6 / SI-15 |

### 8.4 X-*：不依赖 #118 的前置/并行输入

| 编号 | 验证/决策项 | Go 判据 | No-go / 不足判据 | 结果影响与下一步 |
|---|---|---|---|---|
| X-1 | 维护者对 D1–D10 的答复（含「应用免登录」是否硬需求、付费/`order_id` 边界、扩展发布与维护责任人、平台/MSRV） | 逐项有结论/决策人/日期；已知缺口被显式接受或降级 | 关键项（D1/D3/D6/D8b）未答 | 阻塞 ADR Accepted 与 D/E/F；可先推进 D/E/F 的模型无关先行项；见 §7.1/§7.2 |
| X-2 | 合规/ToS 评审：`client` 参数语义、自动兑换、浏览器内请求、扩展注入、商店审核、非官方身份、付费可及范围 | 合规可接受，或给出明确限制/降级要求并写入 ADR | 合规不可接受或无法评估 | 并行；No-go → 不实现/仅手动粘贴（不以技术可行绕过）；影响 D1/D2/D6 |
| X-3 | Tauri 插件/MSRV/安装器 spike（#121 可先行）：锁版本能否在 `rust-version = 1.88` 编译；single-instance 最先注册 + `deep-link` feature；冷启动/运行中/二实例统一入口；vendor 模板 ASCII/同步合并；注册表/卸载清理（含 WiX 模板 deep-link 键硬编码 HKLM、便携版 `BOOTHVAULT_TOOLHUB` 不自动清理）；便携版默认不写注册表；`check-tauri-versions.sh` | 在选定的 MSRV 策略下可编译且安装/卸载/升级可清理；不绑定最终协议名的骨架可行 | 插件要求升 MSRV 且维护者不批；1.88 无兼容版本；模板/清理不可控 | 并行；结果回填 D8b/D8；不阻塞 #118，但阻塞 E 的锁版本/最终验收；CI 不跑 tauri build → 本地实测记录 |
| X-4 | 自建 scheme 的**全局**占用检查（本机四项未发现，仅本机）与浏览器跳转/商店审核兼容（部分与 E4-5 重叠） | 选定名在目标范围可用；跳转/审核可行 | 冲突/被浏览器或商店限制 | 并行；冲突则按备选名（D4）或改桥接（D5）；影响 E/F |
| X-5 | 外部变化：BOOTH 官方公告/API/扩展、BLM 版本、商品页面改版（持续监测） | 持续记录；若官方提供正式 API/扩展/协议规范，评估替代或 Amendment | 官方变化使方案失效/出现正式支持 | 持续；触发 ADR `Amended`/`Superseded` 重评；不把当前无官方 API 当永久事实 |

### 8.5 并行 vs 必须等证据；条件分支

**可并行（不依赖 #118 结果；仍不得越过 §9.3 冻结边界）**：
- D/F 的**纯函数**：URL/ID/文件名校验、`deeplink` 识别、`SecretUrl` 脱敏、URL 构造/编码/字段提取、TTL 计算、脱敏夹具与单测（独立分支/原型，**不假定 A/B**；不得引入兑换网络调用或对外承诺）。
- #121 的插件版本/MSRV 可行性 spike、single-instance 注册顺序与窗口聚焦骨架（**不绑定 scheme 名/最终模板**）、vendor 模板/WiX/NSIS 清理与便携版核对（改协议名前只做只读/骨架）。
- E4 的**只读**油猴/扩展 DOM 验证（不改页面、不触发下载、不接管官方按钮）：在真实内容脚本环境复核 E0 已给的选择器/HTML 转义/`client` 过滤；E0 仅覆盖匿名公开 DOM。
- 商店政策/MV3 限制/合规调研、第三方公开资料观察（不作为官方规范）。
- 维护者/用户输入：D1–D10 答复、付费/已购样本授权、合规评审、维护责任人/商店账号、MSRV 取向。

**必须等证据（未出前不得拍板/实现）**：
- D1（A/B/混合/硬需求）：等 E1/E4 关键项 + 维护者答复（E0 已部分回填：免费 DOM 与公开点击机制可读；付费/登录态/浏览器行为仍未验证）；无证据不得选型。
- D2（承诺）、D3（付费/已购/`order_id`）、D4（scheme/参数/上限/handoff）、D5（桥接）、D6（权限/发布/维护）、D7（TTL/重取/元数据降级）、D8（平台/便携版）、D8b（MSRV 实测）：各自依赖对应 E0/E1/E4/X-* 与维护者结论（见上表）。
- **任何生产兑换/响应解析、协议注册/最终 scheme 名、扩展发布/商店提交、GUI 调用链切换、对外承诺文档**：必须等 ADR Accepted（§9.3）。
- 若 #118 中止/样本不足：C 只能按现有证据决定**暂缓/降级/不实现**；不得把未验证项写成已验证或强行 Accepted；A 单（#117）不受阻塞。

**条件分支表（证据齐全后使用；当前「证据不足」行生效）**：

| 条件组合 | E4（A） | E1（B） | 免登录=硬需求？ | 条件性结论（仍须维护者 D1 确认） |
|---|---|---|---|---|
| 1 | Go（最小权限可拿 `dlurl`+元数据） | Go | 是 | A（若需额外权限，必须 SI-14 批准，否则视为 A No-go）；B 可作降级（需维护者同意混合）；不得声称整个应用免登录 |
| 2 | Go | Go | 否 | B 更小权限/实现量、更稳，作为条件性基线；若维护者更重视免登录且愿承担扩展复杂度/权限风险，可 A；由 D1 决定，不自动选 |
| 3 | Go | No-go | 是/否 | A（若硬需求则唯一可行候选；若否则也可 A 或退化解）；扩展/权限/合规仍是前置 |
| 4 | No-go | Go | 否 | B（应用仍需 Cookie；明确不承诺免登录） |
| 5 | No-go | Go | 是 | 硬需求无法满足：要么放宽硬需求选 B，要么仅手动粘贴/不实现；**不得假装 A 可行** |
| 6 | No-go | No-go | 是/否 | 手动粘贴 / 浏览器内下载+导入 / 不实现（按 D10/D2）；不承诺 deeplink/免登录 |
| 7 | 证据不足（任一关键项缺） | 任意 | 任意 | **暂缓选型**（本文当前状态）；ADR 保持 Proposed；仅可由维护者确认降级为「不实现/手动粘贴」的 Accepted |
| 8 | 合规 No-go | 任意 | 任意 | 不实现或仅手动粘贴（按合规结论）；技术可行不得绕过合规 |

> **当前建议（2026-12-24 更新；2026-12-25 v1.1 同步 scheme）**：**落入第 4 行**（E4 模型 A = No-go；E1 模型 B = Go）。证据已足以确立：**主路径采用模型 B**（浏览器扩展只读 DOM 取 https deeplink → 经 `booth-vault-toolhub://` 交应用侧用 Cookie no-redirect GET 兑换 `302 Location`），**辅助路径提供官方 `booth-library-manager://` opt-in 接管**（默认关闭，用户开启后可直收浏览器 `302` 产出的 `dlurl` 而免应用 Cookie）；两条路径共用 `engine/src/deeplink.rs` 的 handoff 解析、`*.booth.pm` 域白名单与 `301` 过期判定。待维护者终签后本 ADR 即可转为 `Accepted`（已购路径 E1-6 仍标未验证，补测前 fail-closed）。

---

## 9. 解锁清单与验收记录（先读本文件，再动 D / E / F）

> 本节回答「#120、#121、#122 各自能不能开工、开到哪一步」。原则：**证据与决策未落定前，下游任务只允许做模型无关的先行项**；不得以「先实现再补证据」倒逼 ADR Accepted。

### 9.1 ADR 从 Proposed 到 Accepted 的最低条件（2026-12-24 全部满足）

- [x] **#118 报告已发布且可链接**：E0（[12/18+12/19 报告](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118#issuecomment-7822017075)）与 E1/E4（[12/24 报告](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118#issuecomment-8037117835)）均已发布并回填；维护者显式接受两处已知缺口（`E1-6` 已购样本核验前 fail-closed、`E4-5` 离线安装与弹窗转 #121/#122 真机验收）不阻塞免费路径开工。
- [x] **关键假设映射完成**：§8 的 E0 / E1 / E4 已全部回填日期、报告链接与 Go/No-go 结论，未验证项已标明降级与边界。
- [x] **D1–D10 有明确结论**：§7.1 已逐项填全决策人（`XChen446`）、日期（2026-12-24）、依据、被否选项与回滚动作。
- [x] **合规 / ToS 边界有结论**：保留 `client=booth-library-manager` 原样不改、不绕过付费/登录/风控、离线分发不上架商店、明确非官方身份、官方协议接管默认关闭 opt-in 且可恢复原值。
- [x] **安全不变量（§5 SI-1..SI-15）已评审成文**：模型 B + opt-in 接管逐条满足，不申请额外高危权限。
- [x] **付费/已购边界（§6）已定稿**：目标覆盖免费 + 用户已购，未购永不绕过，已购在 E1-6 样本核验前保持 fail-closed。
- [x] **D/E/F 解锁清单（§9.2）已确认**：免费路径正式解锁，已购路径待 E1-6 补测解锁。
- [x] **对外承诺与文案（§10 / D2）已确认**：区分模型 B（需应用 Cookie）与 opt-in 接管（免应用 Cookie），不夸大「全应用免登录」。
- [x] **评审确认**：维护者 `XChen446` 于 2026-12-24 正式确认终签 `Accepted`（无未决分歧，记录于 #119 与本 ADR）。

### 9.2 D / E / F 解锁清单（已解锁状态）

| 任务 | 当前状态（2026-12-24） | 放行条件（已满足） | 仍须遵守的约束 | 选定架构落点（模型 B + opt-in） |
|---|---|---|---|---|
| **D · #120** deeplink 输入与兑换核心 | **已解锁（免费路径可开工；已购待 E1-6 补测）** | ADR Accepted + #118 E1 实测完成（PR #123 合入后接管 `download_input`） | 未购永不绕过；E1-6 核验前已购保持 fail-closed；`dlurl` 不落盘/不进日志 | `make_session_no_redirect` 兑换 `302 Location: booth-library-manager://item-import?...`；解析器与粘贴/opt-in handoff 共用；白名单覆盖 `*.booth.pm`（实测 `s6.booth.pm`/`cdn-s6.booth.pm`）；`301/302 → booth.pm/downloadables/*` 判过期且禁跟随；模型 B 最多自动重取 1 次 |
| **E · #121** 协议注册与启动路由 | **已解锁（可开工）** | ADR Accepted + D4(`booth-vault-toolhub`) / D8(Win+macOS) / D8b(MSRV 1.90) 已拍板 | 严禁静默写入 `booth-library-manager://`；便携版默认不写协议注册表；修 `BOOTHVAULT_TOOLHUB` MSI 整值删风险；规避插件 debug `tracing::warn!` 原文 URL 与无条件 `unregister` | MSRV 升至 `1.90`；`single-instance`（`deep-link` feature）最先注册；默认注册自建 `booth-vault-toolhub://`；官方 `booth-library-manager://` 接管作安装期/运行期 opt-in（备份并恢复原值）；Windows + macOS 实机验收 |
| **F · #122** 扩展 / 浏览器内入口 | **已解锁（可开工）** | ADR Accepted + E0/E4-2/E4-3 实测完成 + D6 离线 `.crx`/`.xpi` 已拍板 | 最小权限（不申请 `cookies`/`webRequest`/`<all_urls>`/`downloads`，不读 `document.cookie`）；不改官方按钮、不改 `client` | 纯 content-script MV3 扩展，只读 `[data-dropdown-items]`（按 `client=booth-library-manager` 过滤）唤起 `booth-vault-toolhub://`；打包离线 `.crx`/`.xpi` 并实测 E4-5 侧载与跳转弹窗；油猴脚本后置 |
| **A 单 · #117** 引擎侧可下载文件解析 | **PR #123 CI 12/12 全绿待合入** | 独立于本 ADR | — | 合入后作为 #120 入口基线 |
| **B 单 · #118** 证据采集 | **核心已完成（E0 + E1/E4 均已发布）** | 验收 12/12 全满 | 仅保留 E1-6 已购样本作后续补测 | 报告链接已回填本 ADR |

### 9.3 统一冻结边界与验收记录

**Accepted 前允许**（不依赖 A/B 选择、不对外）：纯函数与类型（校验/脱敏/URL 构造/TTL/错误枚举）、主结构/骨架、只读 DOM 验证、spike/调研、脱敏夹具与单测、设计草案。

**Accepted 前禁止**：
- 对外承诺（README/发布说明/商店描述/issue 回复）支持 deeplink、免登录、BLM 兼容或具体平台；
- 注册协议 / 确定最终 scheme 名 / 改安装器 `schemes`（#121 在 D4 与 spike 前不得写死）；
- 生产中实现 A 或 B 的兑换调用、Cookie 或响应解析；
- 扩展发布 / 商店提交 / 公开分发；
- 切换 GUI 调用链、替换现有下载路径或删除手动下载入口；
- 任何绕过付费/未登录/风控或扩大权限（`cookies`/`webRequest`/`<all_urls>`）的实现。

**例外**：确需提前做，须**维护者书面确认**（记录在 ADR §7.1 或对应 issue），并写清范围、时限与回滚；例外不等于 Accepted。

**验收记录要求**（避免「做了但没证据」）：
- **#118**：记录日期、环境（浏览器/扩展或油猴版本/平台）、样本类型（免费/付费/已购，脱敏）、实际结果与 Go/No-go；触发风控即停并记录；**不写**真实 Cookie、签名 URL、`order_id`、账号。
- **ADR（C）**：记录 Accepted 日期、决策人、链接、D1–D10 结论、被否选项、已知缺口与重评触发条件。
- **#120 / #121 / #122**：各自验收必须引用本 ADR 对应决策与 SI；实现差异（A/B）在 PR 中注明；平台/安装/浏览器实测记录环境与结果。
- **CI 边界**：`ci.yml` 的静态门控**不跑 `tauri build`、不跑真实浏览器**（见 `AGENTS.md` / `.github/workflows/ci.yml`）。本地未跑的实测项必须写「未跑」，不得写「通过」或冒充 CI 已覆盖；`.github/scripts/check-tauri-versions.sh` 只覆盖 Tauri crate 与 npm 版本一致性，不覆盖协议注册/浏览器行为。

---

## 10. ADR 落点、结构、状态与流程

### 10.1 落点与索引

- **落点**：`docs/adr/0001-deeplink-credential-model.md`（与 #119 标题对应：deeplink 凭据模型、scheme/桥接、扩展边界）。
- **新建索引**：`docs/adr/README.md`，列出 ADR 编号、标题、状态、日期、一句话结论与链接；后续 ADR 追加即可，避免 ADR 散落。
- **与既有文档的关系**：`docs/ARCHITECTURE.md:111-122` 已有「关键决策记录（ADR）」表。本 ADR Accepted 后在该表补一行链接，并把本 ADR 作为**唯一真源**；`ARCHITECTURE.md` 只留一句话与链接，**不复制**决策正文（避免第二份真源，见仓库 `AGENTS.md` 的唯一副本原则）；在此之前不改动 `ARCHITECTURE.md`。

### 10.2 建议的 ADR 正文结构（13 节）

| 节 | 标题 | 内容要点 |
|---|---|---|
| 1 | 标题与元信息 | 状态、日期、决策人、相关 issue（#116–#122）、被替代/替代关系；**当前：Proposed，待 #118 证据** |
| 2 | 背景与问题 | deeplink 兑换链路、应用 Cookie 现状、为何要 A/B/C 选型、约束（MSRV、无官方 API、合规） |
| 3 | 证据与验证状态 | 已核实 / 待验证 / 无证据说法（§2 的三分法），每条带出处与日期；回填 #118 报告链接 |
| 4 | 候选模型 | A / B / 其他；每个候选的机制、前提、最小权限、数据流（§3） |
| 5 | 决策（D1–D10） | 逐项结论、被否选项与理由、决策人/日期；**Accepted 前为 `待定`** |
| 6 | 安全不变量 | SI-1..SI-15 及例外记录（§5） |
| 7 | 付费 / 已购边界 | 免费、已购、未购、元数据缺失、`order_id` 的处理与文案（§6） |
| 8 | 对外承诺与文案边界 | 能说什么、不能说什么、错误提示与降级路径（D2） |
| 9 | 后果、风险与回滚 | 选型后果、已知风险表、回滚开关/降级路径/触发条件（§11） |
| 10 | 对 D / E / F 的解锁清单 | 放行、禁止、可先行、选 A/选 B 差异（§9） |
| 11 | 未决问题 / 开放项 | 待补证据、需维护者输入、重评触发条件 |
| 12 | 参考 | issue、代码路径与行号、公开资料、验证日志（§12） |
| 13 | 变更记录 | 版本、日期、修改摘要、状态变更依据 |

> 本文的 §0–§13 与上表映射：§0 = 速览；§1–§2 = 第 2–3 节；§3–§4 = 第 4 节；§5–§6 = 第 6–7 节；§7 = 第 5 节；§8 = 第 10 节（证据矩阵）；§9 = 第 10 节；§10–§12 = 第 8/9/11/12 节；§13 = 第 13 节。第 11 节「未决问题/开放项」由 §7.2、§8.5、§11.1 与 §12.4 合并承载。结构可后续重排为 13 节，但**不得丢失证据三态标注与未决项**。

### 10.3 状态机

`Proposed` → `Accepted` →（后续变化时）`Superseded` 或 `Amended`：

- **Proposed**（当前）：框架稿，待 #118 证据与维护者 D1–D10；允许修改结构与候选，不对外承诺。
- **Accepted**：满足 §9.1 最低条件后，由**维护者**确认；必须写清结论、被否选项、已知缺口、回滚路径与重评触发条件。**A/B 未定或证据不足时，只能 Accepted 为「暂缓/降级/不实现」**，不得伪装为 Accepted。
- **Superseded / Amended**：官方新增 API/扩展/协议、BOOTH 改版、合规要求变化、E4/E1 结论被新证据推翻时触发；`Amended` 记增量与生效日期，`Superseded` 指向新 ADR。
- **回滚**不是改状态：功能开关/默认禁用/撤文案/移除注册按 §11 执行，并在变更记录登记。

### 10.4 决策记录与分歧模板

**决策记录**（对应 §7.1；Accepted 时逐项填全）：编号、结论、决策人、日期、依据（#118 报告链接/评审记录/合规意见）、被否选项与理由、后果、回滚触发与动作。

**分歧记录**（用于评审中未达成一致但需继续推进的项）：

| 分歧点 | 立场 A（支持者） | 立场 B（支持者） | 各自证据 | 待验证项 / 期限 | 决策人 | 下一步 |
|---|---|---|---|---|---|---|
| 待填 | 待填 | 待填 | 待填 | 待填 | 待填 | 待填 |

> 规则：**未解决的分歧不得写成「已达成一致」**；ADR 可带着已记录的分歧进入 Accepted，但须写明决策人、裁决依据与复审期限。若分歧触及「应用免登录是否硬需求」「是否上架扩展」「是否接受额外权限」等 D1/D6 核心项，应暂停对应实现而不是默认放行。

### 10.5 接受后的联动更新

- 按 D2 更新 README 的 deeplink/免登录/平台支持表述与错误文案；`README.md:142-155` 现状描述需同步。
- 按 D4/D8 更新 `docs/ARCHITECTURE.md`、安装器/打包文档与支持矩阵。
- 在 #120 / #121 / #122 各自 issue 评论/PR 中引用本 ADR 与对应决策编号；实现差异（A 或 B）在 PR 说明。
- 若结论为「不实现/暂缓」：在 README/issue 明确当前边界与手动粘贴降级路径，避免用户按旧假设提交问题。

---

## 11. 风险、回滚与分歧

### 11.1 风险登记

| 风险 | 影响 | 触发/概率线索 | 缓解 / 应对 | 责任/决策点 |
|---|---|---|---|---|
| A 需额外权限或 MAIN world 才能拿 `dlurl`（`webRequest`/`<all_urls>`/注入） | 权限膨胀、商店审核风险、与最小权限目标冲突、信任下降 | E4-3 直接观测；若 E4-2 也需额外权限则更早暴露 | 先验证最小权限路径；不成立则 A 判 No-go；确需额外权限须 SI-14 维护者书面批准并写清代价；否则选 B/降级 | D1/D6；E4-3 |
| MV3 限制：SW 生命周期、`redirect: manual` 只得 `opaqueredirect`、SW 跨站 fetch 可能不带会话 Cookie、CORS/响应不可读 | A 在浏览器内兑换不可行或不可靠 | E4-3 实测；Chrome/Edge 与 Firefox 差异 | E4 优先验证；不可行则 A No-go；不以「换浏览器」绕过权限/合规；B 不依赖此路径 | D1/D5；E4-3 |
| E1 遇到 Cloudflare/挑战/登录循环/风控 | B 兑换不稳定或失败；自动重试被拒 | E1-2/E1-5 实测；响应为挑战页/非预期 3xx | 触发风控即停并记录；不绕过挑战；失败给明确文案；评估是否降级手动粘贴；必要时暂缓 | D1/D7；E1-2/E1-5 |
| 302/200 仅靠 JS 跳转或响应不可解析 | B 无脚本提取不可行；A 仍取决于 E4-3 | E1-2/E1-3 实测 | B 不做脚本执行/页面渲染；不可行则 B No-go；A 仅走浏览器自然执行且须最小权限；否则降级 | D1/D5；E1-3 |
| `client=booth-library-manager` 的语义/合规风险 | 被上游视为滥用/非预期客户端；合规或 ToS 风险 | X-2 合规评审；E1-7 观察；官方后续表态 | 不擅自改 `client`（E1-7 仅记录）；合规不过则不实现/降级；记录不确定性，不把「目前可请求」当授权 | D1/D6；X-2 |
| `dlurl` 经 scheme/argv/剪贴板暴露（进程列表、历史、日志、崩溃报告） | 敏感签名 URL 短期泄露；被他人重放 | A 必须传 `dlurl`；B 传 deeplink 同样敏感；手动粘贴会入剪贴板 | 不落盘/不记日志/不进历史与 `booth.txt`/不写事件；脱敏；TTL 短；A 评估 loopback + 一次性 token 或显式接受；剪贴板可覆写且提示 | D4/D5/D7；SI-1..SI-5 |
| TTL 180s 假设不成立或启动耗时超预算 | 用户点击后应用启动慢导致链接过期，误判为「扩展/协议坏了」 | E1-4 实测；E1-5 重取结果；冷启动观测 | 不写死 180s；按实测设预算；过期文案明确提示重按；B 自动重取最多 1 次（D7 批）；A 不自动重取；E 侧延迟/聚焦链路测量 | D7；E1-4/E1-5 |
| `order_id` 语义误判 / 已购缺凭证 / 元数据缺失 | 误把未购当已购（或反之），引发付费绕过或错误拒绝 | E1-6 样本不足；字段为空/多值/格式差异 | 默认仅确定性免费；未购永不绕过；元数据缺失默认拒绝；`order_id` 未证实前不作唯一判据；已购须样本+维护者+合规 | D3；E1-6 |
| BOOTH 页面改版 / 官方调整入口 | 扩展选择器/按钮失效；「官方入口」假设过时 | X-5 监测；用户反馈 | 选择器降级 + 失败文案；扩展版本更新流程与弃用下线；不以改版为绕过权限的理由；官方若提供正式能力则 Amendment | D6；X-5 |
| 扩展下架 / 离线 `.crx` / `.xpi` 侧载受阻 | Chrome 正式版对非商店 `.crx` 施加政策限制，Firefox 正式版要求 Mozilla 签名 `.xpi`，可能导致用户安装门槛高或失效 | D6 选定离线分发、不上架商店 | 在 E4/F 实测各浏览器离线安装路径（开发者模式解压加载、Edge 侧载、Firefox 签名 `.xpi`），文档写明支持矩阵；受阻时启用后置油猴脚本或官方协议 opt-in / 手动粘贴 | D6；E4-5 |
| 协议注册残留 / MSI-NSIS 混装覆盖 / `BOOTHVAULT_TOOLHUB` 误删 / macOS 未签名受限 / debug 日志泄漏 argv | MSI 写 HKLM、NSIS 写 HKCU（HKCU 覆盖 HKLM 导致混装残留）；MSI `Environment` 表整值删 `BOOTHVAULT_TOOLHUB` 可能误删便携版值（`main.rs` 每次启动写 HKCU 环境变量，并非「不写注册表」）；`release.yml` 走 `--no-sign`，macOS 需装 `/Applications` 且运行期不可注册；插件 debug 构建 `tracing::warn!` 原文 URL、`unregister` 整树删除 HKLM+HKCU | #121 静态预检已核实源码/模板；真机安装/卸载待实测 | 便携版默认不写**协议**注册表（opt-in），并区分环境变量 `BOOTHVAULT_TOOLHUB` 清理策略（纳入 #121 修复）；官方协议 opt-in 接管必须备份并精确恢复原值，禁用插件无条件 `unregister`；禁用/规避 debug argv 敏感日志；Windows 混装与 macOS 未签名深链均须真机实测并如实记录 | D8/D8b；X-3 |
| MSRV 1.88 与已锁定 Tauri 2.12.6 栈失配 | 标称 1.88 与实际锁定栈（1.90）不符，引入 deep-link/single-instance 时会暴露工具链门槛 | #121 静态预检已核实 | D8b 已拍板升 MSRV 至 1.90（同步 `Cargo.toml`/`AGENTS.md`/`README.md`），在 #121 做 1.90 实际构建与 CI 回归 | D8b；X-3 |
| B 保留应用 Cookie：用户以为「装了扩展就不用登录」 | 预期落差；设置页/错误提示误导；支持成本 | B 未在文案中说明；README:151 仍要求应用 Cookie | D2 文案明确「仍需 Cookie，不承诺免登录」；GUI 设置页/错误引导；cookie-check 可先验证；不把扩展当作 Cookie 替代 | D2/D8；X-1 |
| 手动粘贴/handoff 接受敏感 URL | 用户复制粘贴到日志/聊天；误把 URL 当普通链接分享 | D10 未定；调试/提 issue 场景 | 手动粘贴永久保底但提示敏感；不记录/不回显完整 URL；handoff 只读解析不转发；文档教用户脱敏 | D4/D10；SI-1 |
| 官方未来提供 API/扩展/协议，或 BLM 协议变更 | 本方案过时/重复；使用非官方路径的合规性下降 | X-5 持续观察；官方公告 | 出现正式能力时评估替代或 `Amended`/`Superseded`；不把「当前无官方 API」当永久事实；不与官方能力竞争式绕过 | D1/D9；X-5 |
| CI 不跑 `tauri build` / 真实浏览器，缺陷到发布才暴露 | 协议注册、启动参数、安装/卸载在 PR 阶段不可见 | 仓库现状（静态门控范围）；Tauri 版本漂移先例 | 本地/手工实测并记录环境；`check-tauri-versions.sh` 保持绿；发布前按 §9.3 验收记录逐项确认；不把「CI 绿」当 GUI/协议已验证 | D8/D9；X-3 |

### 11.2 回滚与降级

| 触发 | 回滚 / 降级动作 | 影响面 | 记录 |
|---|---|---|---|
| ADR 后期被证据推翻（E4-3 判 A No-go / E1 判 B No-go） | 按 §8.5 条件分支重选；未发布前直接改方案；已发布则功能开关默认禁用，切回手动粘贴 | 扩展/GUI/协议 | ADR `Amended`；#118/#119 评论；回填决策 |
| A 上线后发现权限/审核/稳定性问题 | 关闭 A 路径，降级 B（若双方实现且 D1 允许）或退出手动粘贴；撤回「免登录」相关文案 | 扩展/协议/GUI | ADR `Amended`；发布说明；用户通知 |
| B 遇到 Cloudflare/响应变化/合规问题 | 关闭自动兑换，退回手动粘贴/浏览器内下载+导入；不绕过挑战 | 应用/GUI | ADR `Amended`；错误文案与支持说明 |
| 协议注册/安装器出问题（残留/便携版写入/卸载未清理） | 提供显式反注册/清理；暂停注册功能；修复安装器清理并提示便携版残留处理（`BOOTHVAULT_TOOLHUB` / 协议键）后重发 | 安装器/系统注册表 | 安装器变更记录；回归实测 |
| 官方提供正式 API/扩展，或 BLM 协议变更 | 评估切换到官方路径；`Superseded`/`Amended`；停止非官方桥接 | 全链路 | 新 ADR 或变更记录；公告 |
| 扩展下架/无人维护 | 停止分发/更新；文档说明降级路径；保留手动粘贴 | 扩展/用户 | 发布说明；README |
| 发现付费/未登录/权限边界被突破 | **立即关闭相关路径**（默认拒绝），修复前不发布；安全评审 | 全链路 | 事故记录；ADR/SI 更新；必要时回滚版本 |

**回滚原则**：默认安全、默认拒绝、可手动粘贴；任何自动路径都必须有明确的关闭开关与用户可操作降级；回滚动作与触发条件写入 ADR 变更记录，不静默变更。

---

## 12. 参考（已核实 / 推断 / 未验证）

> 证据分级沿用 §2.1–§2.3：**已核实**＝当前直接读取/检索到；**推断**＝由已核实事实推出但未直接验证；**未验证**＝仅见转述/观察或尚未做实验。代码链接以 master 分支提交 `420e486` 为基准；#117 相关文件见 [PR #123](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/pull/123)（未合入 master，不引行号）。相对链接以 `docs/adr/` 为基准解析；行号若因后续提交漂移，以当前文件内容为准。

### 12.1 Issue

| Issue | 作用 | 状态（2026-12-18 核对） |
|---|---|---|
| [#116](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/116) | 总体任务/讨论：deeplink 与扩展边界 | OPEN；含 A-1 / C 框架等子任务描述 |
| [#117](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/117) | A 单：引擎侧可下载文件解析（不依赖本 ADR 选型） | OPEN；[PR #123](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/pull/123)（分支 `fix/116-parse-download-input`）待合入 |
| [#118](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118) | 证据采集（E0/E1/E4）——本 ADR 的关键输入 | OPEN；**E0 报告已发布**（[评论](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118#issuecomment-7822017075)，2026-12-18）；E1/E4 尚未发布 |
| [#119](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/119) | 本 ADR：deeplink 凭据模型、scheme/桥接、扩展边界 | OPEN；本 ADR 为其 Proposed 框架 |
| [#120](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/120) | D：deeplink 输入与兑换核心 | OPEN；被本 ADR 阻塞 |
| [#121](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/121) | E：协议注册与启动路由 | OPEN；被本 ADR 阻塞（MSRV/单一实例问题见 §12.4） |
| [#122](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/122) | F：扩展/浏览器内入口 | OPEN；被本 ADR 阻塞 |

### 12.2 仓库代码与文档（基线 master 420e486）

| 引用 | 位置 | 说明 | 用途 |
|---|---|---|---|
| `README.md:142-155`（:151） | [README.md](../../README.md#L142-L155) | 配置说明：`cookie` 字段标注「免费文件下载也需登录；仅用户目录。CLI --cookie / MCP 参数优先」（未涉及 deeplink） | 背景/边界：说明现有下载默认依赖应用 Cookie |
| `engine/src/config.rs:33-35,94-104` | [config.rs](../../engine/src/config.rs#L33-L35) | 应用 Cookie 存于 `config.toml`（`Cookie 存在 config.toml`） | 背景/安全：现有凭据存储面 |
| `engine/src/session.rs:36-37,120,440,501,527,557` | [session.rs](../../engine/src/session.rs#L36-L37) | Cookie 注入、`check_cookie` 探针与 `classify_probe`、no-redirect 逻辑、`PROBE_TIMEOUT` | B 模型、SI/错误分类、D-先行纯函数 |
| PR #123（#117，未合入 master） | [PR #123](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/pull/123) | 拟引入 `engine/src/download_input.rs`、`engine/tests/cli_download_input.rs` 与三端输入解析（含 `booth-mcp/src/tools.rs` 的 deeplink 预检与测试）；`deeplink` / `booth-library-manager://` 输入 fail-closed 且脱敏 | D 的输入面与安全校验参考；master 420e486 尚无上述两文件，合入后再补行号 |
| `gui/src-tauri/tauri.conf.json` | [tauri.conf.json](../../gui/src-tauri/tauri.conf.json) | Tauri 配置：当前无 deep-link/协议注册配置 | 已核实「本仓当前无协议注册」 |
| `gui/src-tauri/Cargo.toml:20-29` | [Cargo.toml](../../gui/src-tauri/Cargo.toml#L20-L29) | GUI 依赖：当前无 `tauri-plugin-deep-link` | 已核实「无 deep-link 插件」 |
| `gui/src-tauri/nsis/installer.nsi:699-705,802,872-878,963-971` | [installer.nsi](../../gui/src-tauri/nsis/installer.nsi#L699-L705) | NSIS vendor 模板：`deep_link_protocols` 注册（`SHCTX`）与卸载清理；`BOOTHVAULT_TOOLHUB` 写入 HKCU 与按值删除 | E：注册/清理核对；SI-6 卸载恢复 |
| `gui/src-tauri/wix/main.wxs:151-163` | [main.wxs](../../gui/src-tauri/wix/main.wxs#L151-L163) | WiX vendor 模板：`deep_link_protocols` 循环硬编码 `Root="HKLM"`（上一行注释提示 perUser 需改 HKCU）；随 Component 卸载移除 | E：MSI 清理/升级与 per-user 范围实测 |
| `gui/scripts/stage-cli.mjs:100-105` | [stage-cli.mjs](../../gui/scripts/stage-cli.mjs#L100-L105) | MSI 生成片段：`BOOTHVAULT_TOOLHUB` 经 Environment 表写入（`System="no"`，注释称按值清理） | D8/E：清理口径核对 |
| `gui/src-tauri/src/main.rs:60-75` | [main.rs](../../gui/src-tauri/src/main.rs#L60-L75) | GUI 每次启动自注册 `BOOTHVAULT_TOOLHUB`（便携版同样生效） | D8：便携版残留来源 |
| `skills/booth/SKILL.md:40-62`（:60） | [SKILL.md](../../skills/booth/SKILL.md#L60) | 明确记录：`BOOTHVAULT_TOOLHUB` 可能残留指向已删除目录（便携版无卸载器不清理），读取前必须验证路径存在 | D8/E：已文档化的清理边界 |
| `Cargo.toml:15` | [Cargo.toml](../../Cargo.toml#L15) | `rust-version = 1.88`（MSRV） | D8b：与 deep-link 2.5.0 要求 1.90 的冲突 |
| `docs/ARCHITECTURE.md:60-78,111-122` | [ARCHITECTURE.md](../../docs/ARCHITECTURE.md#L111-L122) | 架构边界/已有 ADR 表 | §10：ADR 落点与索引 |
| `.github/scripts/check-tauri-versions.sh` | [check-tauri-versions.sh](../../.github/scripts/check-tauri-versions.sh) | Tauri npm/crate 版本一致性门控 | §9.3：CI 覆盖边界 |

> 注：上表代码事实已逐项核对（2026-12-18，基线与 PR 分支）；行号若因后续提交漂移，以当前文件内容为准。

### 12.3 公开资料（外部，**非官方规范**）

| 资料 | URL | 对本 ADR 的作用 | 证据等级 |
|---|---|---|---|
| BOOTH 官方公告（deeplink / BLM 相关） | https://booth.pm/announcements/893 | 官方入口与 BLM 协议背景 | 已核实（页面内容）；**未发现**公开官方浏览器扩展/API/协议规范 |
| 4Gamer 报道 | https://www.4gamer.net/games/991/G999106/20251225010/ | 与公告互证：提到商品页按钮与 BLM 交接 | 已核实（报道内容）；**未提**扩展/协议/API |
| #118 E0 报告（匿名公开采样） | https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118#issuecomment-7822017075 | 免费商品页 DOM、下拉项转义、官方点击机制、匿名 deeplink 5 变体 302 → 登录 | 已核实（2026-12-18，匿名、2 免费样本、单时间窗）；付费/登录态/浏览器内行为未覆盖 |
| Tauri Deep Linking 文档 | https://v2.tauri.app/plugin/deep-linking/ | 插件能力、平台限制、冷启动/运行中事件、single-instance 前置 | 已核实；文档标注平台/版本要求（`>=1.94` 等） |
| deep-link README（v2 分支） | https://raw.githubusercontent.com/tauri-apps/plugins-workspace/v2/plugins/deep-link/README.md | 插件安装、feature、平台支持、`single-instance` 要求 | 已核实 |
| deep-linking MDX 源（v2 分支） | https://raw.githubusercontent.com/tauri-apps/tauri-docs/v2/src/content/docs/plugin/deep-linking.mdx | 文档源：`schemes`、`register_all`、Linux/macOS 注意点 | 已核实 |
| deep-link CHANGELOG | https://github.com/tauri-apps/plugins-workspace/blob/v2/plugins/deep-link/CHANGELOG.md | 2.5.0 条目提到 Rust 1.90；当前 crates 2.6.3 与 MSRV 关系 | 已核实（CHANGELOG）；**未在本仓编译验证** |
| single-instance 插件文档 | https://v2.tauri.app/plugin/single-instance/ | 与 deep-link 的注册顺序/启动参数传递 | 已核实 |
| Zenn 第三方文章（BLM/deeplink 机制） | https://zenn.dev/yuhineru/articles/booth-free-collector-design | 第三方对 `deeplinkDownloadableUrl` → `booth-library-manager://` 机制的描述 | **第三方非官方**；仅作旁证，不作规范 |
| 第三方扩展：emq-shop | https://booth.pm/items/7858580 | 存在第三方扩展（BOOTH 商品页）；E0 已核实该页为第三方 Chrome 扩展商品，含 1 个 BLM deeplink 下拉项 | 页面已由 E0 读取；扩展本身行为/权限**未实测**；**非官方** |
| 第三方扩展：tai-cha（Easy BOOTH Lib Manager Button） | https://chromewebstore.google.com/detail/easy-booth-lib-manager-bu/jolcakbbokomfcplgiabmljjpkpelbec ； https://addons.mozilla.org/en-US/firefox/addon/easy-booth-lib-manager-button/ ； https://github.com/tai-cha/easy-booth-lib-manager-button | 存在第三方 Chrome/Firefox 扩展；可作「非官方扩展先例」 | 检索摘要；**未审读代码/权限/行为** |
| 第三方项目：RIBE | https://github.com/ribeKim/booth-library-manager | 第三方 BLM 兼容/相关实现 | 检索摘要；**未审读** |

> 注：#118 的完整报告与原始抓包不复制进仓库（需维护者同意后再归档）；本 ADR 只保留公开评论链接与脱敏结论。

### 12.4 证据核对日志与限制

- **日期与环境**：2026-12-18，Windows 环境；代码/文档基线为 master 分支提交 `420e486`，以及 [PR #123](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/pull/123)（#117）分支。
- **已做**：`gh issue view 116–122`（均 OPEN）；只读代码/配置核对（master 420e486 与 PR #123 分支）；公开页面检索与抓取（公告、4Gamer、Tauri 文档/README/CHANGELOG/MDX、single-instance、Zenn）；第三方扩展检索（仅摘要）；本机注册表 `HKCR` 四项（`booth-library-manager`、`boothvault`、`booth-vault`、`boothvault-toolhub`）未发现——**仅本机，不代表其他机器/全局**；Tauri 版本与 MSRV 关系对照（文档/CHANGELOG 层面）；**回填 #118 E0 报告**（2026-12-18 匿名公开采样：两免费商品页 DOM、`data-dropdown-items` 转义、入口 JS/chunk 点击机制、匿名 deeplink 5 变体 302 → `/users/sign_in`、公开页/公开 JS 无 `dlurl` 与自定义 scheme）。
- **未做（不得当成已验证）**：未在登录态访问 BOOTH/兑换（E0 仅匿名公开侧；无 `dlurl` 实测、无 `X-Amz-Expires=180` 复验、无付费/已购样本、无 `order_id` 语义验证、无 Cookie 属性记录）；未运行任何浏览器扩展/油猴原型（E4 全未验证）；未在本仓编译/安装/运行 Tauri 或验证协议注册（MSRV/插件兼容仅文档推断）；未做商店审核/法务/合规结论；未审读第三方扩展源码/权限；未验证 BLM 0.7.0 界面截图细节（**不可作为已验证事实**）。
- **推断项**（已标注）：Tauri 文档 ≥1.94 / deep-link 2.5.0 CHANGELOG 1.90 / 当前 2.6.3 意味着在 `rust-version = 1.88` 下直接引入可能不兼容——**需 #121 spike 实测**；`X-Amz-Expires=180` 为 issue 观察值，**未登录态复验**。

### 12.5 维护约定

1. **单一事实源**：本 ADR 是 deeplink 凭据模型、scheme/桥接与扩展边界决策的唯一真源；其他文档只保留摘要与链接，不复制正文。
2. **证据回填**：E1/E4 报告发布后，回填 §8 每行日期、报告链接与 Go/No-go 结论，并把 §2.2 待验证项按结果移入 §2.1 或 §2.3；保留未验证项的显式标注。
3. **决策回填**：§7.1 逐项填写 D1–D10（结论/决策人/日期/依据/被否选项/回滚）；状态从 `Proposed` 改为 `Accepted` 前逐条核对 §9.1。
4. **变更记录**：每次实质修改更新 §13；结论变化用 `Amended` 记录增量与生效日期，被取代时用 `Superseded` 指向新 ADR，不静默改写历史结论。
5. **敏感信息检查**：修改后 grep 复核（`Cookie`/`_plaza_session`/`X-Amz-`/`order_id` 等仅作词例，**不得含真实值**；无签名 URL、无账号、无订单真值）；文中 `Cookie 存在 config.toml` 等均为架构事实，不含值。
6. **外部证据存档**：#118 的完整报告与原始抓包不随本 ADR 提交进仓库；如需归档，须维护者同意并完成脱敏，且不得放入含真实签名或 Cookie 的原始数据。
7. **索引与关联**：新 ADR 追加到 `docs/adr/README.md`；本 ADR Accepted 后在 `docs/ARCHITECTURE.md:111-122` 的 ADR 表补链接。
8. **引用更新**：#117 合入 master 后，可将 §12.2 的 PR #123 行替换为具体文件与行号，并更新基线提交号；如相关行号漂移，以当前文件内容为准。

---

## 13. 变更记录

| 版本 | 日期 | 修改 | 状态/依据 |
|---|---|---|---|
| v0.1 | 2026-12-18 | 初版框架：背景、证据三态、A/B 候选、对比表、SI-1..SI-15、付费/已购边界、D1–D10、证据矩阵、解锁清单、ADR 结构/流程、风险/回滚、参考与维护约定 | `Proposed`；基于 #116–#122 与公开资料；**待 #118 证据**；不预选 A/B；下一步：#118 报告 → 回填 §8 → 维护者 D1–D10 → Accepted |
| v0.2 | 2026-12-18 | 回填 #118 E0 报告（匿名公开采样，两免费样本）：§0、§1.4、§2.1、§2.2、§2.3、§3.1/§3.2、§4、§8、§8.5、§9.1、§9.2、§12.1、§12.3、§12.4 更新为 E0 已核实结论与仍缺项；E1/E4 保持未验证；不预选 A/B | `Proposed`（仍待 E1/E4 与维护者 D1–D10）；E0 仅两免费样本/单时间窗，付费 DOM、登录态响应、浏览器内行为未验证 |
| v0.3 | 2026-12-18 | 整理为正式 ADR 文本：重写元信息、§10.1 与 §12.2–§12.5；仓库内链接改为相对 `docs/adr/` 的路径；#117 行号引用改为 [PR #123](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/pull/123) 与文件路径（未合入 master，不引行号）；基线改为 master `420e486` + PR #123；补写 `docs/adr/README.md` 索引；不改证据结论，状态仍 `Proposed` | `Proposed`；E0 已核实、E1/E4 未验证；不预选 A/B；非最终裁决 |
| v0.4 | 2026-12-24 | 采纳 PR #124 审查与维护者拍板（12/18 & 12/24，`XChen446`）：同步 SI-1/§3.3/D4/D5/D10 官方协议接管为默认关闭 opt-in；按 #121 预检重写 D8b（MSRV 升至 1.90，删除 1.88 锁旧版与 1.94 选项）并吸收 6 条预检事实进 §2.1/§11.1；同步 12/19 补录的 E0 V1–V4；修正 `README.md:142-155` 错引、`SecretUrl` 标为拟新增；回填 D1（入口方向）、D3（免费+已购）、D4（`boothvault`）、D6（离线 `.crx`/`.xpi`、油猴后置）、D8（Win+macOS、便携版不写协议注册表）、D8b（1.90）至 §7/§7.1 | `Proposed`；入口/分发/范围/scheme/平台/MSRV 方向已拍板；A/B 凭据兑换路径仍待 #118 E1/E4 实测后裁决 |
| v0.5 | 2026-12-24 | 回填 [#118 E1/E4 实测报告](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118#issuecomment-8037117835)：确认 E4-3 最小权限 `fetch` 触发 `302 → net::ERR_UNSAFE_REDIRECT`（模型 A 判 No-go）；确认 E1-2 `302 → booth-library-manager://item-import?...`（`s6.booth.pm`、`X-Amz-Expires=180`）、E1-4 有效期内 `206` 与过期后 **`301 → https://booth.pm/downloadables/<id>`**、E1-5a/b 两条重取全通（含 `cdn-s6.booth.pm`）、E1-7 缺 `client` 返回 `400`；§8.5 落入第 4 行，拟定模型 B 主路径 + 官方协议 opt-in 免 Cookie 辅助路径；E1-6 已购样本与 E4-5 离线安装仍诚实标未验证 | `Proposed`（就绪待维护者终签 `Accepted`） |
| v1.0 | 2026-12-24 | 维护者 `XChen446` 终签确认：状态转为 **`Accepted`**；收口 §7.1（D1–D10 全部定案）、§9.1 全部勾核、§9.2 正式解锁 #120/#121/#122（免费路径开工；已购路径待 E1-6 补测前 fail-closed；E4-5 离线侧载与跳转弹窗转 #121/#122 真机验收）；同步更新 `docs/adr/README.md` 与 `docs/ARCHITECTURE.md` ADR 索引表 | **`Accepted`**（2026-12-24，`XChen446`） |
| v1.1 | 2026-12-25 | 维护者 `XChen446` 修订 D4：自建 scheme 由短名 `boothvault` 改为全名 **`booth-vault-toolhub`**（`booth-vault-toolhub://deeplink?url=<percent-encoded https deeplink>`），避免全局冲突并与产品名及官方 `booth-library-manager://` 对称；同步更新 §0、§3.2/§3.3、SI-1/SI-4、D4/D5、§7.1、E4-5、§8.5、§9.2、`docs/adr/README.md` 与 `docs/ARCHITECTURE.md`（保留 v1.0 历史记录；不改动环境变量 `BOOTHVAULT_TOOLHUB` 与 Tauri identifier `com.boothvault.toolhub`） | **`Amended`**（2026-12-25，`XChen446`） |
| v1.2 | 2026-12-25 | 维护者 `XChen446` 修订 SI-6 与扩展验收记录：经 Edge 160 真机实测确认后，允许浏览器扩展默认采用「左原右进」无损双半胶囊布局（`.bvt-split-pill` 将官方免费下载按钮与右半青色 `BOOTH Vault Toolhub` 入口左右并排；不改官方节点任何属性、保留原点击事件、失效时无损解包还原、DOM 变化或多条目时回落独立按钮栏）；扩展补齐标准 `_locales/` 与页面中/日/英三语（`zh_CN` / `ja` / `en`）；记录 Edge 160（非域控 Windows、免 UAC、关开发者模式）仅写 `HKCU` `ExtensionInstallAllowlist` 拖入离线 `.crx` 安装与重启保活实测通过 | **`Amended`**（2026-12-25，`XChen446`） |
| v1.3 | 2026-12-25 | 维护者 `XChen446` 按 SI-14 批准路子 2（免应用 Cookie 兑换）：Edge 160 实测验证 MV3 content-script 同源 `fetch` 配合 `webRequest.onHeadersReceived`（`permissions: ["webRequest"]`、`host_permissions: ["https://booth.pm/*"]`）可在 `184ms` 捕获 `302 Location: booth-library-manager://item-import?...` 且 `userActivationAfterAsync = true`（零 `cookies` 权限）；自建协议扩展新增 `booth-vault-toolhub://handoff?...`（上限 4096 字符，仅放行白名单参数与 `https://*.booth.pm` 直链，沿用 `SecretUrl` 脱敏与 `order_id` fail-closed）；保留 `booth-vault-toolhub://deeplink?url=...`（模型 B）自动回落与官方 `booth-library-manager://` opt-in 可选接管 | **`Amended`**（2026-12-25，`XChen446`） |

> 说明：本 ADR 于 2026-12-24 正式 `Accepted`（v1.0），并于 2026-12-25 按 `Amended`（v1.1 修订自建 scheme 为全名 `booth-vault-toolhub`、v1.2 修订 SI-6 无损双半胶囊并记录 Edge 160 实测、v1.3 批准 SI-14 最小 `webRequest` 例外实现免应用 Cookie `booth-vault-toolhub://handoff?...`，决策人 `XChen446`）迭代更新，作为 #120 / #121 / #122 实现的唯一权威依据；后续范围调整或 E1-6 已购核验补充均继续按 `Amended` 登记。
