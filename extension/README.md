# BOOTH Vault Toolhub Helper（非官方浏览器扩展）

> **非官方声明**：本扩展是 `booth-vault-toolhub` 项目的**非官方**辅助工具，与 BOOTH / pixiv / BOOTH Library Manager 没有任何官方隶属、合作或背书关系。本扩展采用 Apache-2.0 许可证，完全独立实现，不包含任何第三方 GPL/AGPL 代码，也不使用 BOOTH / pixiv 商标。

本扩展在 BOOTH 商品页的每个可下载项（variation）上提供醒目的 **「BOOTH Vault Toolhub」** 本地下载入口与轻量的 **「复制 Toolhub 链接」** 按钮：

- **默认「左原右进」双半胶囊**（当 `[data-dropdown-items]` 外层 `<div class="mt-[10px]">` 前方紧邻官方免费下载按钮 `<a class="btn rounded-oval add-cart full-length">` 且只有 1 条合法 BLM deeplink 时）：用 `.bvt-split-pill` 将原官方按钮（左）与青色右半胶囊 `BOOTH Vault Toolhub` + `BVT` `本地下载` `非官方`（右）左右并排；下方紧邻 `[data-dropdown-items]` 放置紧凑圆角「复制 Toolhub 链接」按钮；
- **优雅回落**：若 DOM 结构变动找不到官方按钮，或存在多条 deeplink，则自动回落到 `[data-dropdown-items]` 紧邻的独立 `.bvt-action-bar` 按钮栏；
- 主按钮使用原生 `<a href="booth-vault-toolhub://deeplink?url=...">` 唤起本地 `BOOTH Vault Toolhub` 桌面端（保留浏览器同步用户手势，内置 1.5s 防连点去抖）；
- 辅助复制按钮仅在用户**显式点击**时将当前单个文件的 `https://booth.pm/downloadables/<id>/deeplink?client=booth-library-manager...` 链接复制到剪贴板（`navigator.clipboard` 不可用时自动回落临时 `readonly <textarea>` + `execCommand('copy')` 并立即清理），作为未安装客户端或未注册协议时的手动粘贴降级入口；
- 一次点击只对应当前单个可下载文件，**不批量、不整店、不后台抓取**。

## 多语言支持（中 / 日 / 英）

扩展同时提供标准 WebExtension `_locales/`（扩展名 / 简称 / 简介）与页面内按钮三语（`zh_CN` / `ja` / `en`）：

- manifest 使用 `"default_locale": "en"` 与 `__MSG_extName__` / `__MSG_extShortName__` / `__MSG_extDescription__`；
- 页面按钮文案、冷却提示、复制反馈、`title` 与 `aria-label` 自动按以下优先级切换：**显式 `locale` → 浏览器 UI 语言（`i18n.getUILanguage()` / `navigator.language`）→ `<html lang>` → URL 前缀（`/zh-cn/`、`/zh-tw/`、`/ja/`、`/en/`）→ `en`**（例如中文浏览器打开 `/ja/items/...` 仍显示中文按钮）。

> **关于登录态（v1.3 免应用 Cookie 兑换）**：点击主按钮时，扩展会通过仅监听 `https://booth.pm/downloadables/*/deeplink*` 的 `webRequest.onHeadersReceived` 捕获浏览器已登录会话的 `302 Location`，改写为 `booth-vault-toolhub://handoff?...` 直接交给桌面端——**无需在桌面端填写 BOOTH Cookie**，桌面端弹窗还会提前展示文件名与商品 ID。若浏览器侧未能捕获或兑换失败，扩展自动无缝回落为 `booth-vault-toolhub://deeplink?url=...`（模型 B）；未登录时会直接提示「请先登录 BOOTH」。

---

## 隐私与最小权限边界（ADR-0001 v1.3 SI-14）

本扩展严格遵循 ADR-0001 v1.3（SI-14 权限例外审批）的最小权限与安全不变量：

- **最小权限**：仅申请 `"permissions": ["webRequest"]` 与 `"host_permissions": ["https://booth.pm/*"]`（仅用于监听 `https://booth.pm/downloadables/*/deeplink*` 的 `302 Location` 以实现免应用 Cookie 体验），**绝不申请** `cookies`、`downloads`、`tabs`、`scripting`、`<all_urls>`；
- **轻量事件后台**：仅运行纯内存 `src/bg.js`（Chromium 为 `service_worker`，Firefox 为 `background.scripts`），匹配列表为空即自动休眠，不持久化、不打日志；内容脚本仍仅匹配 `https://*.booth.pm/items/*` 与 `https://*.booth.pm/*/items/*`（`document_idle`）；
- **零数据采集**：不读取 `document.cookie`，无任何第三方请求、遥测或远程代码；Firefox 变体明确声明 `"data_collection_permissions": { "required": ["none"] }`；
- **严格校验与不篡改**：仅只读解析 DOM 属性 `[data-dropdown-items]` 中满足 `https://booth.pm/downloadables/<纯数字>/deeplink` 且 `client=booth-library-manager` 的条目，原样保留 `client` 参数不删改；`booth-vault-toolhub://deeplink?url=...` 上限 2048 字符，`booth-vault-toolhub://handoff?...` 上限 4096 字符且仅放行白名单参数与 `https://*.booth.pm` 下载直链；不向控制台输出完整敏感链接；
- **安全 DOM 操作**：仅使用 `document.createElement` 与 `textContent` 构建节点，绝不使用 `innerHTML` / `eval` / `new Function`。

---

## 与官方 BOOTH Library Manager 共存说明

依据 ADR-0001 v1.2（SI-6 Amended）：

- 本扩展**不隐藏、不替换、不拦截、不自动点击**任何 BOOTH 官方下载按钮、「その他のDL方法」下拉菜单或官方 BOOTH Library Manager（BLM）入口；
- 默认双半胶囊（`.bvt-split-pill`）仅对官方免费下载按钮做**无损左右并排包裹**，**不向任何官方 DOM 节点（含官方按钮与 `[data-dropdown-items]`）写入或修改自定义属性**，原 `href` 与点击事件完全保留；当载荷变为非法/非 BLM 时自动无损解包还原官方按钮位置；
- 找不到官方按钮或多条 deeplink 时，回落为仅在 `[data-dropdown-items]` 同级紧邻位置插入独立 `.bvt-action-bar`；
- 不修改页面脚本、网络请求或页面全局变量；卸载或禁用本扩展后刷新页面即可完全无残留，官方 BLM 可独立正常使用。

---

## 三种安装方式

> 依据 ADR-0001 D6 决策，本扩展目前采用**离线包分发**，不上架 Chrome Web Store / Edge Add-ons。

### 方式一（推荐 / Edge & Chrome）：离线 `.crx` + 用户级 `HKCU` 白名单

1. 获取发布包或本地构建产物 `booth-vault-toolhub-extension-chromium.crx` 以及打包时输出的 32 位 Chromium Extension ID（由 `a`–`p` 组成，固定发布私钥签名后 ID 固定）。
2. 为避免 Chromium 正式版拦截非商店离线 `.crx`，在当前用户注册表（`HKCU`，无需管理员权限）写入扩展 ID 白名单：
   - **Microsoft Edge**：
     - 注册表路径：`HKCU\Software\Policies\Microsoft\Edge\ExtensionInstallAllowlist`
     - 新建字符串值（`REG_SZ`），名称为 `1`（若已有条目请递增序号），数值数据为 32 位 Extension ID。
     - 如需允许从本地文件或指定发布源拖入安装，可同步配置 `HKCU\Software\Policies\Microsoft\Edge\ExtensionInstallSources`（例如 `file:///*` 或实际发布 URL 模式）。
   - **Google Chrome**：
     - 注册表路径：`HKCU\Software\Policies\Google\Chrome\ExtensionInstallAllowlist`（及 `ExtensionInstallSources`）。
3. 重启浏览器，在 `edge://policy` 或 `chrome://policy` 确认策略生效，再打开 `edge://extensions` / `chrome://extensions` 拖入 `.crx` 安装。

> **实测状态如实说明**：**Edge 160（非域控 Windows、免 UAC、关闭开发者模式）已实测通过**——仅写入用户级 `HKCU\SOFTWARE\Policies\Microsoft\Edge\ExtensionInstallAllowlist` 后拖入离线 `.crx` 可正常安装，且完全重启 Edge 后保活正常（本次使用临时测试密钥；正式发布仍须使用固定 RSA-2048 私钥）。**Chrome 正式版的 `HKCU` 策略生效与 `.crx` 重启保活仍待人工真机验收**。若浏览器策略受限，请改用方式二。

### 方式二（Chromium 零注册表备选）：`chromium-unpacked.zip` 开发者模式加载

无需修改任何注册表：

1. 解压 `booth-vault-toolhub-extension-chromium-unpacked.zip`（或直接使用 `extension/dist/chromium-unpacked/`）到一个不会被随意删除的本地目录；
2. 打开 `edge://extensions` 或 `chrome://extensions`；
3. 开启右上角 **「开发者模式」**；
4. 点击 **「加载解压缩的扩展」**，选择包含 `manifest.json` 的目录即可。

### 方式三（Firefox 140+）：AMO Unlisted 签名 `.xpi` / 临时调试加载

`manifest.firefox.json` 已按 Mozilla 2025-11 规范配置显式 `gecko.id`、`"strict_min_version": "140.0"` 及 `"data_collection_permissions": { "required": ["none"] }`：

- **正式版 Firefox 永久安装**：Firefox 正式版要求 `.xpi` 经 Mozilla 签名。发布方可将 `booth-vault-toolhub-extension-firefox.xpi` 提交至 AMO 的 **免费 Unlisted（不公开上架）** 通道完成签名后离线分发，用户直接拖入 `about:addons` 安装。
- **本地开发 / 测试临时加载**（重启后自动卸载）：
  1. 打开 `about:debugging#/runtime/this-firefox`；
  2. 点击 **「临时载入附加组件…」**；
  3. 选择 `extension/dist/firefox-unpacked/manifest.json` 或 `booth-vault-toolhub-extension-firefox.xpi`。

### 方式四（通用零门槛）：油猴用户脚本（`booth-vault-toolhub-helper.user.js`）

由 `extension/scripts/pack.mjs` 从同一套 `src/core.js`、`src/content.css` 与 `src/userscript.js` 单源构建，**无需 `HKCU` 白名单策略、无需开启浏览器开发者模式、也无需 Firefox AMO 签名**：

1. 安装 Tampermonkey（篡改猴）或 Violentmonkey（暴力猴）；
2. 打开发布附件或 `extension/dist/booth-vault-toolhub-helper.user.js`（或直接拖入扩展管理页/脚本编辑器）确认安装；
3. **权限与降级说明**：脚本仅申请 `@grant GM_xmlhttpRequest` + `@connect booth.pm`（不读取 `document.cookie`，不向控制台打印敏感响应头）。点击主按钮时先尝试通过 `GM_xmlhttpRequest` 捕获 `302 Location` 走免应用 Cookie 的 `booth-vault-toolhub://handoff?...`；若当前浏览器或脚本管理器屏蔽了自定义协议的 `302 Location` 头，则自动无缝回退为 `booth-vault-toolhub://deeplink?url=...`（模型 B，此时需在桌面端设置页填写 BOOTH Cookie）。

---

## 手动降级粘贴（无扩展 / 未注册协议时）

> **已知限制**：内容脚本无法观测操作系统或浏览器是否实际拉起了本地桌面端。若未安装 `BOOTH Vault Toolhub`、未注册 `booth-vault-toolhub://` 协议，或在浏览器确认弹窗中点了取消，主按钮只会短暂显示「已发送唤起请求…」并在 1.5 秒防连点冷却后恢复，**扩展侧不会也不能弹出错误提示**。遇到此情况请直接使用下方的「复制链接」手动粘贴降级。

若当前浏览器未安装扩展，或系统尚未注册 `booth-vault-toolhub://` 协议：

- 点击扩展注入的 **「复制链接」** 按钮，将当前单文件的 `https://booth.pm/downloadables/<id>/deeplink?client=booth-library-manager...` 链接复制到剪贴板；
- 直接粘贴到 `BOOTH Vault Toolhub` GUI 下载输入框，或通过 CLI 执行下载命令；
- 切勿在公开 issue、日志或聊天中粘贴包含真实 Cookie 或预签名 `dlurl` 的敏感链接。

---

## 本地测试与打包

要求：Node.js（零第三方 npm 依赖，仅使用 Node 内置模块）。

### 运行全部自动化单元测试

```bash
node --test extension/tests/*.test.mjs
```

或在 `extension/` 目录下运行：

```bash
node --test
```

### 打包离线产物

1. **本地测试打包**（未提供私钥时使用临时内存 RSA-2048 密钥，**不落盘 `.pem`**，仅用于本地测试）：

```bash
node extension/scripts/pack.mjs
```

2. **正式发布签名打包**（传入固定 RSA-2048 PEM 私钥以保证 Chromium Extension ID 稳定；**严禁将 `.pem` 私钥提交入 git**）：

```bash
# 方式 A：CLI 参数
node extension/scripts/pack.mjs --key /path/to/release-signing-key.pem

# 方式 B：环境变量
EXTENSION_CRX_KEY_PATH=/path/to/release-signing-key.pem node extension/scripts/pack.mjs

# 方式 C：CI / 发布常用参数（仅覆写输出产物中的 manifest version，不改动仓库源文件）
node extension/scripts/pack.mjs --key /path/to/release-signing-key.pem --require-key --version 1.2.3 --json

# 方式 D：跳过 .crx 签名，仅产出 chromium-unpacked.zip 与 firefox.xpi（与 --require-key 互斥）
node extension/scripts/pack.mjs --skip-crx --version 1.2.3 --json
```

`pack.mjs` 支持的主要参数：

- `--version <x.y.z>`：校验合法纯数字点分版本号（`^\d+(\.\d+){0,3}$`，每段 `0..65535`，拒绝 `v` 前缀与 `-rc.1` 等后缀），仅写入打包输出（unpacked、ZIP、CRX3、XPI），不修改 `manifest.chromium.json` / `manifest.firefox.json`；未传时保留 manifest 原始版本。
- `--require-key`：强制要求提供 `--key` 或 `EXTENSION_CRX_KEY_PATH`，缺失时直接非零退出，防止发布误产临时随机 ID 的 `.crx`。
- `--skip-crx`：跳过 `.crx` 生成，仅产出 `chromium-unpacked.zip` 与 `firefox.xpi`（以及 unpacked 目录）；与 `--require-key` 互斥。
- `--json`：以规范 JSON 输出 `version`、`extensionId`（`--skip-crx` 时为 `null`）、`ephemeralKey` 及各产物路径。

产物输出到 `extension/dist/`（已被 `extension/.gitignore` 忽略）：

- `extension/dist/chromium-unpacked/`
- `extension/dist/booth-vault-toolhub-extension-chromium-unpacked.zip`
- `extension/dist/booth-vault-toolhub-extension-chromium.crx`（仅未传入 `--skip-crx` 时生成）
- `extension/dist/firefox-unpacked/`
- `extension/dist/booth-vault-toolhub-extension-firefox.xpi`
- `extension/dist/booth-vault-toolhub-helper.user.js`（油猴用户脚本，始终产出）

---

## CI / Release 自动打包工作流

- **CI 门控（`.github/workflows/ci.yml` 的 `extension` job）**：在 `encoding` 门控通过后，使用 Node.js 24 在 `extension/` 下运行 `node --test`，并执行 `node extension/scripts/pack.mjs --out "$RUNNER_TEMP/ext-dist" --json` 验证清单安全策略、多语言、ZIP/XPI 与 CRX3 RSA-SHA256 自检。
- **Release 自动打包（`.github/workflows/release.yml` 的 `extension` job）**：
  - 仅在上游 CI 成功且为 `push` 触发，或手动 `workflow_dispatch` 时运行；
  - 若存在 `v*` 发布 tag（或手动输入 tag），自动剥离前导 `v` 与 `-prerelease` 后缀得到纯数字版本作为 `--version` 注入打包产物（日常非 tag push 沿用 manifest 默认版本）；
  - 当仓库已配置 Secret `EXTENSION_CRX_PRIVATE_KEY` 时：写入临时文件（权限 `600`）并传 `--require-key` 签发固定 Extension ID 的 `.crx`，在 `if: always()` 步骤强制删除临时私钥；
  - 当未配置 `EXTENSION_CRX_PRIVATE_KEY` 时：输出警告并改用 `--skip-crx`，**绝不向 Release 发布临时随机 ID 的 `.crx`**。

### 维护者配置固定签名私钥（`EXTENSION_CRX_PRIVATE_KEY`）

1. 在安全本地环境生成 RSA-2048 私钥（**严禁将 `.pem` 提交至 git、写入工单或公开分享**）：

```bash
openssl genrsa -out release-signing-key.pem 2048
chmod 600 release-signing-key.pem
```

2. 打开仓库 **Settings → Secrets and variables → Actions → New repository secret**：
   - Name：`EXTENSION_CRX_PRIVATE_KEY`
   - Secret：粘贴 `release-signing-key.pem` 完整 PEM 内容（包含 `BEGIN`/`END` 行）。
3. 离线妥善备份该私钥：丢失或更换私钥会导致 Chromium Extension ID 变更，已有用户的 `HKCU` 白名单与扩展数据将无法延续升级。

### Release 附件清单说明

- `booth-vault-toolhub-extension-chromium-unpacked.zip`：Chromium 开发者模式免注册表加载包（始终产出）。
- `booth-vault-toolhub-extension-firefox.xpi`：Firefox 扩展包（始终产出；**当前 CI 产出的 `.xpi` 为未签名包，仅限测试/开发通道，Firefox Release 正式版永久安装仍需提交 AMO Unlisted 完成 Mozilla 签名**）。
- `booth-vault-toolhub-extension-chromium.crx`：固定私钥签名的 Chromium 离线安装包（**仅在已配置 `EXTENSION_CRX_PRIVATE_KEY` 时产出**）。
- `booth-vault-toolhub-helper.user.js`：油猴用户脚本单文件包（始终产出；免白名单策略、免 Firefox AMO 签名，优先尝试免 Cookie 兑换并在受限时自动回退模型 B）。
- `booth-vault-toolhub-extension-info.txt`：本次产物的版本号、Chromium Extension ID（或未签发说明）及各附件 SHA-256 校验值。

---

## 人工真机 E2E 验收清单（对照 #122）

以下项目无法仅靠无头单测覆盖，须在真实浏览器环境逐项实测并记录版本号与结果：

- [x] **Edge 离线 `.crx` 安装与重启保活**：2026-12-25 在 Edge 160（非域控 Windows、免 UAC、关闭开发者模式）仅写 `HKCU` `ExtensionInstallAllowlist` 拖入临时密钥 CRX3 `.crx` 安装成功，完全退出并重启 Edge 后扩展仍启用且无拦截提示（正式发布须改用固定 RSA-2048 私钥重签）。
- [ ] **Chrome 正式版 `HKCU` 策略与 `.crx` 重启保活**：验证 Chrome `HKCU\Software\Policies\Google\Chrome\ExtensionInstallAllowlist` 生效、`.crx` 安装及重启后保活状态（如 Chrome 正式版仍限制非域控设备，如实记录并引导使用 `chromium-unpacked.zip`）。
- [x] **Chromium `chromium-unpacked.zip` 开发者模式加载**：2026-12-25 在 Edge 160 实测加载 `extension/dist/chromium-unpacked` 刷新真实 BOOTH 商品页，显示与样式正常。
- [ ] **Firefox 140+ 临时加载与 AMO Unlisted `.xpi` 签名验收**：先经 `about:debugging` 验证内容脚本与协议唤起，再经 AMO Unlisted 签名后验证正式版 Firefox 永久安装。
- [ ] **真实 BOOTH 商品页视觉与交互 E2E**：
  - [x] 免费商品页双半胶囊布局（全名 `BOOTH Vault Toolhub` + `BVT` 徽标 + `本地下载` + `非官方`）与中/日/英三语人工核验通过（2026-12-25，Edge 160）；仍待补充多 variation 实机截图核验；
  - [ ] 在店铺子域商品页（`https://<shop>.booth.pm/items/<id>`）核验 `[data-dropdown-items]` 中 deeplink 主机是否恒为 `booth.pm`（当前扩展按严格 `booth.pm` fail-closed）；
  - [ ] 点击主按钮触发 `booth-vault-toolhub://deeplink?url=...` 协议唤起确认弹窗，成功拉起本地 `BOOTH Vault Toolhub` 且 1.5s 内连点不重复触发；
  - [ ] 点击「复制链接」按钮后剪贴板内容为完整合法 `https://booth.pm/downloadables/<id>/deeplink?client=booth-library-manager...`，不点击主按钮时不自动改动剪贴板；
  - [ ] 控制台无未捕获异常、无敏感 URL 打印，Network 面板无扩展发起的额外网络请求；
  - [ ] 禁用/卸载扩展并刷新页面后无任何 DOM/样式残留，官方 BLM 入口正常可用。
