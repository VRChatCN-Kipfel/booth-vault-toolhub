# booth-vault-toolhub

[![CI](https://img.shields.io/github/actions/workflow/status/VRChatCN-Kipfel/booth-vault-toolhub/ci.yml?branch=master&label=CI)](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/actions)
[![Release](https://img.shields.io/github/actions/workflow/status/VRChatCN-Kipfel/booth-vault-toolhub/release.yml?branch=master&label=Release%20Workflow)](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/actions)
[![Rust](https://img.shields.io/badge/Rust-1.90+-orange.svg)](https://www.rust-lang.org/)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)

[![Version](https://img.shields.io/github/v/release/VRChatCN-Kipfel/booth-vault-toolhub?label=Release)](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/releases)
[![Release Date](https://img.shields.io/github/release-date/VRChatCN-Kipfel/booth-vault-toolhub?label=更新日期)](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/releases)
[![Downloads](https://img.shields.io/github/downloads/VRChatCN-Kipfel/booth-vault-toolhub/total?label=Downloads)](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/releases)

[![Stars](https://img.shields.io/github/stars/VRChatCN-Kipfel/booth-vault-toolhub?label=Stars)](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub)
[![Forks](https://img.shields.io/github/forks/VRChatCN-Kipfel/booth-vault-toolhub?label=Forks)](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub)
[![Last Commit](https://img.shields.io/github/last-commit/VRChatCN-Kipfel/booth-vault-toolhub?label=最近提交)](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub)
[![Code Size](https://img.shields.io/github/languages/code-size/VRChatCN-Kipfel/booth-vault-toolhub?label=代码体积)](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub)
[![Top Lang](https://img.shields.io/github/languages/top/VRChatCN-Kipfel/booth-vault-toolhub?label=主要语言)](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub)

BOOTH 素材统一管理工具 —— VRChat / XR 创作者的 BOOTH 资产全流程工具链。
用 Rust 统一重写原 Python 双仓库（[booth-keeper](https://github.com/linnnnnnnnnnnnnnnnnnnnn/booth-keeper) + [booth-free-collector](https://github.com/linnnnnnnnnnnnnnnnnnnnn/booth-free-collector)），
一份引擎同时支撑 **CLI / MCP / GUI** 三种接口。

### 鸣谢

- GUI 设计提供：[linnnnnnnnnnnnnnnnnnnnn/booth-keeper](https://github.com/linnnnnnnnnnnnnnnnnnnnn/booth-keeper)
- CLI 灵感提供：[linnnnnnnnnnnnnnnnnnnnn/booth-free-collector](https://github.com/linnnnnnnnnnnnnnnnnnnnn/booth-free-collector)

## 功能

- **下载**：整店爬取 / 散链 / BOOTH deeplink 单文件下载免费商品（variation 级免费筛选、断点续传、假文件校验、限速防封；模型 B deeplink 需应用 Cookie，付费/已购 deeplink 在核验前 fail-closed）
- **整理**：本地压缩包文件名含 7 位 ID → 按 ID 取元数据归档（无登录）
- **按名搜索**：文件名无 ID 时，清洗生成搜索候选 → 评分选优 → 归档（UnityPackage 资源名二次验真）
- **巡检**：文件夹图标三件套（cover.jpg + .folder_icon.ico + desktop.ini）完整性扫描 + 自动修复 + 版本巡检 + 错位纠正
- **本地索引与结构化检索（BVT 2.0）**：侧车元数据索引 `vault.redb` 与 HTTP 缓存 `http-cache.redb` 由常驻 `booth vault-daemon` 独占（用户配置目录，绝不写入 BOOTH 库目录）；支持 `name:/shop:/cat:/sub:/tag:/desc:/age:/id:/ext:/status:` 布尔查询与多维排序（`booth query` / MCP `query` / 画廊顶栏）
- **资产预览灯箱**：按 `Space` 或双击卡片浏览 `.unitypackage` / `.zip` 可折叠目录树与预览图（懒解压并缓存至用户配置目录）
- **自更新检查**：GitHub `releases.atom` feed 取最新版本（成熟库 feed-rs 解析，无 API 配额限流；HTML 重定向/API 作兜底 + 403/429 退避 + 代理直连重试 + 显式超时），CLI/MCP/GUI（设置页「软件更新」入口）三端一致
- **四主题八配色 GUI**：素墨/霜白（默认）/ 朱印（印泥/宣纸）/ 鎏金（金缮/漆）/ 古纹（青铜/青瓷）× 亮 / 暗，形制与色板分开，SVG 母题纹样与素材图。macOS 面板通透走系统 `NSGlassEffectView`（旧系统回落 `NSVisualEffectView`）并显式关闭 CSS `backdrop-filter`，其它平台 CSS `backdrop-filter` 渐进增强
- **扩展引导与可选桌面增强**：打包内嵌 `extension/` 资源（CRX/XPI/解压目录/油猴脚本），设置页提供本地回环引导页与实时连通性检测；内置两阶段新手引导（`driver.js`）。系统托盘、关闭到托盘与本地剪贴板链接识别默认全关（opt-in，零落盘零联网，不静默下载）

## 架构

```
┌────────────────────────────────────────────┐
│  GUI (Tauri+React)   CLI+MCP (booth-cli)     │
│  └─────────────┬───────────────────────────┘ │
│                ▼                             │
│   ┌──────────────────────────────┐           │
│   │         engine crate          │ 分类/清洗/评分/解析/HTTP/归档/巡检 │
│   └──────────────┬───────────────┘           │
│                  ▼                           │
│   ┌──────────────────────────────┐           │
│   │     booth-shell (CLI 入口)     │ 文件夹图标 set/reset/audit │
│   └──────┬───────────────┬───────┘           │
│          ▼               ▼                   │
│   ┌──────────────┐  ┌──────────────┐         │
│   │  shell/win    │  │  shell/mac   │        │
│   └──────────────┘  └──────────────┘         │
└────────────────────────────────────────────┘
```

| crate | 目录 | 职责 | 平台 |
|---|---|---|---|
| `engine` | `engine/` | 纯函数层 + 网络 + 归档 + 巡检，三端共享单一事实源 | 三平台 |
| `shell-win` | `shell/win/` | 属性位 / desktop.ini / ICO / SHChangeNotify（图标三件套） | Windows only |
| `shell-mac` | `shell/mac/` | 封面正方形化 + Finder 自定义文件夹图标 | macOS only |
| `booth-cli` | `booth-cli/` | `booth` 二进制：全部子命令 + `booth mcp` stdio server（rmcp） | 三平台 |
| `booth-shell` | `booth-shell/` | 文件夹图标 CLI 通用入口（set/reset/audit），按平台分发 shell-win / shell-mac | 三平台 |
| `booth-mcp` | `booth-mcp/` | 零依赖兼容转发壳：转发到 `booth mcp`（老 `.mcp.json` 免迁移） | 三平台 |
| `booth-dict` | `booth-dict/` | 空壳 crate：触发 `lindera-ipadic` 的 build.rs 产出外置 `dict/ipadic` 词典（不入二进制） | 三平台 |
| `gui` | `gui/` | Tauri v2 + React 19 桌面应用 | 三平台 |

## 快速开始

### 构建

```bash
cargo build --release --workspace
# 产物：target/release/booth、booth-mcp、booth-shell
```

> **日文读音词典（ipadic）不嵌入二进制**：运行期从 `booth`（或 `booth-vault-toolhub`）同目录的
> `dict/ipadic/` 加载（环境变量 `BOOTH_IPADIC_DIR` 可覆盖；macOS 另有
> `Contents/Resources/dict/ipadic`）。本地构建/测试前先产出词典：
>
> ```bash
> node .github/scripts/build-ipadic.mjs target/release/dict
> ```
>
> 首次会下载约 13 MB 的 ipadic 压缩包并构建（缓存在 `.lindera-cache`，之后复用）。
> 词典缺失时读音变体静默降级为原词检索，其它功能不受影响。
>
> 发布包（安装版/便携版）中 `booth` / `booth-mcp` / `booth-shell` 与主程序
> `booth-vault-toolhub` 同目录（安装版在 `C:\Program Files\booth-vault-toolhub\`），agent/MCP
> 直接按此定位，无需另行安装。
>
> MSI/NSIS 安装器均带可选组件页（booth CLI / booth MCP / booth Shell / Add to user PATH，
> 默认全勾选）：默认把安装目录加入当前用户 PATH（幂等，卸载自动移除）。
> **主程序每次启动会把自身目录写入用户环境变量 `BOOTHVAULT_TOOLHUB`**（便携版同样生效，仅主实例写入），
> agent 定位工具目录优先读该变量（验证路径存在），再回退 PATH / 常规位置。MSI 与 NSIS 卸载时均按值比对，仅当该变量仍指向当前安装目录时才清理，避免误删便携版路径。
> macOS：写入 `launchctl setenv` + `~/Library/LaunchAgents/com.boothvault.toolhub.env.plist`，
> 工具在 `.app/Contents/MacOS/`。

### 协议注册与深链路由

- **支持平台**：首期支持 **Windows + macOS**；**Linux 暂不支持**协议注册与深链路由。
- **自建协议 `booth-vault-toolhub://`**：
  - Windows 安装版（MSI 写 `HKLM`，NSIS 写 `HKCU`）由安装程序注册，卸载时自动清理。
  - Windows 便携版（`portable.txt`）**默认不写协议注册表**；可在「设置 → 协议关联与深链」中手动开启/取消当前用户（`HKCU`）注册，取消时按备份恢复或仅清自身键值，不误删安装版。
  - macOS 通过打包产物 `Info.plist` 注册自建协议，需安装到 `/Applications`；由于发布构建使用 `--no-sign`，未签名应用首次打开或唤起深链需在系统安全设置中手动放行，且 macOS **不支持运行期动态注册或接管官方协议**。
- **官方协议 `booth-library-manager://` opt-in 接管（Windows，默认关闭）**：
  - 默认绝不注册或修改官方协议；仅在 Windows 设置页经用户主动启用并二次确认后写入 `HKCU`，写入前自动备份原 `HKCU` 键值到用户配置目录，关闭时按备份精确恢复。
- **安全与单实例**：应用采用单实例模式，重复点击链接自动拉起并聚焦已有窗口且短窗口去重；外部 URL 在 Rust 侧由 `engine::deeplink` 统一校验，预签名直链不经 IPC 回传前端，前端仅展示脱敏摘要并待用户确认后下载。

#### 真机手工验收清单

- [ ] Windows MSI / NSIS 安装后校验 `booth-vault-toolhub://` 注册表项与冷启动/运行中唤起聚焦及去重；
- [ ] Windows 便携版（含 `portable.txt`）确认首次启动不写协议注册表，手动注册/取消 `HKCU` 不影响已安装版；
- [ ] Windows 官方协议 `booth-library-manager://` 开启前存在旧键值时，开启接管→触发→关闭后原键值完整恢复；
- [ ] 便携版更新 `BOOTHVAULT_TOOLHUB` 后卸载 MSI / NSIS，确认便携版路径未被误删；同时覆盖 `INSTALLDIR` 含空格/中文路径以及 PowerShell 受限语言模式（CLM）下的卸载清理行为；
- [ ] macOS 将打包 `.app` 移入 `/Applications` 后完成未签名放行，验证 `booth-vault-toolhub://` 冷启动与运行中唤起。

### CLI

```bash
booth download [店铺URL|散链] [--items 链接|ID]... [--out DIR] [--dry-run] [--limit N] [--cookie ...]  # 下载免费商品（需 Cookie）
booth download --shop 店铺URL|子域名 [--items 链接|ID]...  # 与位置参数 SHOP 等价，二选一
booth intake   <目录...> [--dry-run] [--on-unknown report|move|skip]
               [--on-ambiguous ask|skip|force] [--yes] [--out DIR]  # 混乱目录一键入库
booth mismatch [--base DIR] [--fix] [--id ID]...           # 错位检测；--fix 强制重归档
booth organize <本地包...> [--id ID] [--out DIR]           # 按 ID 整理归档
booth search   <本地文件...> [--id ID] [--base-dir DIR]    # 按名搜索整理
booth audit    [--base DIR] [--dry-run]                    # 图标三件套巡检
booth version-audit [--base DIR] [--fix]                   # 版本巡检；--fix 补免费文件
booth library  [--base DIR] [--refresh]                    # 列出库存（经 vault-daemon）
booth query    "<表达式>" [--base DIR] [--sort 方式] [--limit N]  # 本地库结构化检索
booth vault    <status|migrate|compact|check|export>       # vault.redb 运维与备份
booth vault    daemon <status|stop>                        # 查看或停止常驻 vault-daemon
booth preview  <本地包...> [--limit N]                      # 预览 zip/unitypackage 条目
booth cookie-check [--cookie ...]                          # 检测 Cookie 可用性
booth cache    <stats|clear>                               # HTTP 缓存统计/清空（经 daemon）
booth watch    <add|remove|list|check> [ID...] [--limit N] # 关注清单（collections.json）
booth own      <add|remove|list|check> [ID...] [--limit N] # 已购清单（collections.json）
booth inspect  <ID> [--term 词]... [--excerpt-chars N]     # 商品资料可核验视图
booth update-check [--proxy]                               # 工具自更新检查
```

共 **19 个可见子命令**（含 `booth mcp`），另含 1 个隐藏内部入口 `vault-daemon`（客户端自动按需拉起）。

> **数据与备份提醒**：`vault-daemon` 常驻运行期间独占打开 `{config_dir}/booth-vault-toolhub/` 下的 `vault.redb` 与 `http-cache.redb`（不影响 BOOTH 库只读属性）。请勿直接拷贝或用同步盘同步运行中的 `.redb` 文件；备份用户覆写与合集请使用 `booth vault export --out backup.json`，或先执行 `booth vault daemon stop`。

- 全局 `--json`：结构化输出（MCP 依赖）
- 退出码：`0` 成功 / `1` 有失败项 / `2` 致命错误
- 每个子命令 `--help` 有详细说明
- `download`：位置参数 `SHOP` 与 `--shop <SHOP>` 等价、二选一（同时给会被拒绝）；`--items <链接|ID>` 可多次。支持店铺 URL/子域名、BOOTH `/items/<id>` 链接、裸 ID 以及单文件 BOOTH deeplink（`https://<booth>/downloadables/<id>/deeplink?client=...`、`booth-vault-toolhub://deeplink?url=...` 与 `booth-library-manager://item-import?...`）。模型 B（https / `booth-vault-toolhub://`）依赖应用 Cookie 兑换；`booth-library-manager://` 直下预签名 `dlurl`（仅 `*.booth.pm` 白名单，过期不重取）；付费/已购（含 `order_id` 非空）与非法链接保持 fail-closed（退出码 `2`、不联网不落盘）；非 BOOTH 链接忽略。

### GUI

```bash
cd gui
npm install
npm run tauri dev        # 开发
npm run tauri build      # 打包
```

### MCP

```bash
booth mcp                # stdio server，暴露 14 个工具（含 download/organize/search/intake/mismatch/audit/version_audit/library/query/collections/preview/update_check/cookie_check/inspect）
```

`booth-mcp` 是兼容转发壳，等价于 `booth mcp`；客户端配置示例见 `skills/booth/mcp.example.json`。

### Agent 技能（SKILL.md）

技能包在 `skills/booth/`，可用成熟安装器 [skills.sh](https://github.com/vercel-labs/skills) 安装：

```bash
# 从 GitHub 安装
npx skills add VRChatCN-Kipfel/booth-vault-toolhub --skill booth -a opencode -a claude-code

# 或本地仓库直接装
npx skills add ./skills/booth -a opencode -a claude-code
```

详见 `skills/booth/README.md`。

### 克隆仓库

```bash
git clone https://github.com/VRChatCN-Kipfel/booth-vault-toolhub.git
```

## 配置

配置文件（TOML，用户目录与应用目录两处支持）：

```toml
proxy = "http://127.0.0.1:7890"   # 可选；优先级 配置文件 > HTTPS_PROXY > 系统默认
proxy_enabled = true               # false = 强制直连（忽略环境变量/系统代理）
download_root = "D:/BOOTH"         # 归档根目录（不硬编码路径）
rate_limit_secs = 0.8              # 限速秒数（三端统一，防封）
cookie = ""                        # 免费文件下载也需登录；仅用户目录。CLI --cookie / MCP 参数优先
```

- 用户目录：`{config_dir}/booth-vault-toolhub/config.toml`（GUI 设置页写入这里，三端共用）
- 应用目录：exe 同目录或 CWD 的 `config.toml`

## 目录结构

```
<归档根目录>/
└── 类目中文tag/
    └── ID_标题/
        ├── ID_标题.ext   原文件（保留原文件名含版本号）
        ├── cover.jpg
        ├── booth.txt           标题/ID/店铺/条款（缺失不计入三件套损坏）
        ├── .folder_icon.ico    (隐藏)
        └── desktop.ini         (隐藏+系统)
```

## 开发

```bash
cargo build                 # 构建
cargo test                  # 单测
cargo clippy --all-targets --all-features
cargo fmt --check
```

## 许可

Apache License 2.0 — 见 [LICENSE](LICENSE)。

本项目部分逻辑参考并衍生自 [linnnnnnnnnnnnnnnnnnnnn](https://github.com/linnnnnnnnnnnnnnnnnnnnn)
的 MIT 开源项目（见 [NOTICE](NOTICE)），版权与许可声明在 NOTICE 中完整保留。