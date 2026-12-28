---
name: booth-toolkit
description: |-
  Unified BOOTH toolkit for VRChat / XR creators — Rust rewrite (CLI + MCP).
  Bundles download / organize / search / audit for the full BOOTH asset lifecycle:
  (1) download fetches a shop's free items or scattered share-links ("免费鸡蛋" =
  free BOOTH goods in VRChat slang); (2) organize tidies a local archive whose
  filename embeds a 7-digit BOOTH item id; (3) search finds a BOOTH product by
  filename when no id is present; (4) audit inspects folder-icon three-piece
  completeness. Prefer the `booth` CLI over raw scripts — same engine, single
  entry. Trigger words: 下载免费鸡蛋、booth下载、免费商品下载、
  VRChat免费素材、booth归档、下载booth店铺、免费鸡蛋、领鸡蛋、白嫖鸡蛋、下载散链、
  朋友发的booth、booth整理、整理booth压缩包、归档booth文件、整理这个booth包、
  booth文件归类、给这个压缩包重命名、按名字搜booth、搜booth商品名、整理vrc插件道具、
  找booth商品、按文件名搜索、booth按名搜索、整理vrc素材、整理着色器、booth巡检.
agent_created: true
---

# BOOTH Toolkit — BOOTH 素材全家桶（Rust 版）

BOOTH（日本数字创作集市，VRChat 素材主产地）素材的**下载 / 归档 / 按名搜索整理 / 巡检**四件套。
统一输出 `类目中文\ID_标题\` 目录结构（含 `cover.jpg` 封面 + Windows 文件夹图标）。

## 统一入口（三选一，同一引擎）

| 入口 | 说明 | 适用 |
|------|------|------|
| **`booth` CLI** | 编译后的二进制，**19 个可见子命令**（含 `booth mcp`，另含 1 个隐藏内部入口 `vault-daemon`） | 终端/agent 首选 |
| **`booth mcp`** | MCP stdio server，暴露 **14 个工具**（无 shell） | opencode / Claude Code 等 MCP 客户端 |
| **booth-mcp** | 兼容转发壳：转发到同目录（或 PATH 中）的 `booth mcp` | 老 `.mcp.json` 免迁移 |
| 原 `python scripts/booth.py` | 旧版 Python（仅参考，已废弃） | 不推荐 |

## 找到 CLI / MCP 二进制（先定位，再调用）

`booth`、`booth-mcp`、`booth-shell` 三个二进制**永远与主程序 `booth-vault-toolhub` 同目录**：

| 安装形态 | 二进制位置 |
|------|------|
| 便携版 zip | 解压目录（与 `booth-vault-toolhub.exe` 同目录） |
| 安装版（MSI/NSIS） | `C:\Program Files\booth-vault-toolhub\`（与主程序同目录） |
| macOS .app | `booth-vault-toolhub.app/Contents/MacOS/`（与主程序同目录；读 `$BOOTHVAULT_TOOLHUB`） |
| 源码构建 | 仓库 `target/release/`（`--target` 时在 `target/<triple>/release/`） |

**安装器默认把安装目录加入用户 PATH**（components/功能选择页有"Add to user PATH"勾选项，默认选中；
MSI 用原生 Environment 表、NSIS 用 EnVar 插件，均幂等且在卸载时自动移除）。
此外**主程序每次启动都会把自身目录写入用户环境变量 `BOOTHVAULT_TOOLHUB`**（便携版同样生效，
GUI 一跑就自报位置；安装器卸载时按值清理，便携版不清理）。

**发现顺序**（按优先级）：

```powershell
# ① 自注册变量（首选）：GUI 跑过一次即有；读到必须验证路径存在
$dir = $env:BOOTHVAULT_TOOLHUB
if ($dir -and (Test-Path "$dir\booth.exe")) { "$dir\booth.exe" }
# ② PATH 直命（安装器默认加入）
where.exe booth booth-mcp booth-shell
# ③ 常规位置兜底
Get-ChildItem "$env:ProgramFiles\booth-vault-toolhub" -Filter 'booth*.exe'
```

> 注意：`%BOOTHVAULT_TOOLHUB%` 可能**残留指向已删除的目录**（程序删了但变量还在，
> 便携版无卸载器不清理），**读到后必须先验证路径存在**，不存在则回退 ②③。

MCP 客户端若 `booth` 不在 PATH，配置改填绝对路径（示例见 `skills/booth/README.md`）。
**优先走 `booth` CLI（官方通道），不要绕开或重新实现。**

## 全部找不到时（诚实契约 + 推荐安装器 + 准许后的自助供给）

1. **如实报备**：三路发现全失败 → 向用户说明"booth 工具未安装或不在本机"，不要静默跳过任务或伪造结果。
2. **推荐用户走官方安装器（首选渠道）**：给出
   [latest release](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/releases/latest)，
   按 CPU 架构选 MSI 或 NSIS 安装。理由：默认加入用户 PATH、GUI 自注册位置变量、卸载自动清理、
   带升级路径，是维护最省心的形态。
3. **若用户明确准许 agent 自助供给**（且用户不想自己装）：优先便携版 zip（免提权、免 WebView2），
   按架构解压后即可直接用 CLI：
   ```powershell
   $arch = switch ($env:PROCESSOR_ARCHITECTURE) { 'AMD64' { 'x64' } 'x86' { 'x86' } 'ARM64' { 'arm64' } }
   $zip = "$env:TEMP\booth-lite.zip"
   Invoke-WebRequest "https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/releases/latest/download/booth-vault-toolhub-$arch-lite.zip" -OutFile $zip
   Expand-Archive $zip "$env:LOCALAPPDATA\booth-vault-toolhub" -Force
   ```
   解压目录即含 `booth` / `booth-mcp` / `booth-shell`，直接用；如需 `%BOOTHVAULT_TOOLHUB%` 自注册，
   运行一次 `booth-vault-toolhub.exe`。
4. **仅当用户明确要求系统级安装**才由 agent 走安装器参数静默安装（NSIS `/S`；MSI `/qn` 需管理员权限，
   非提权会失败）。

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
booth query    "<表达式>" [--base DIR] [--sort 方式] [--limit N]  # 本地库结构化检索（经 vault-daemon）
booth vault    status                                      # 查看 vault.redb 统计信息
booth vault    migrate [--base DIR] [--limit N] [--force]  # 离线增量迁入 vault.redb
booth vault    compact                                     # 压缩 vault.redb 回收空间
booth vault    check                                       # 校验 vault.redb 底层完整性
booth vault    export [--out FILE]                         # 导出用户覆写与合集备份 JSON
booth vault    daemon <status|stop>                        # 查看或停止常驻 vault-daemon
booth preview  <本地包...> [--limit N]                      # 列出包内条目（名称/大小）
booth cookie-check [--cookie ...] [--json]                 # 检测 Cookie 是否可用（探针，不触发下载）
booth cache stats|clear                                    # HTTP 内容缓存：条目数 / 清空（经 daemon）
booth watch    <add|remove|list|check> [ID...] [--limit N]  # 关注清单：等降价/补货（collections.json）
booth own      <add|remove|list|check> [ID...] [--limit N]  # 已购清单：等作者更新（collections.json）
booth inspect  <ID> [--term 词]... [--excerpt-chars N]     # 商品资料可核验视图（指纹 + 连续原文摘录）
booth update-check [--proxy]                               # 工具自更新检查
```

全局 `--json` 输出结构化结果，退出码语义：`0` 成功 / `1` 有失败项 / `2` 致命错误。

## `vault-daemon` 与数据安全规则（必读）

- **自动拉起、单写者常驻**：调用 `library` / `query` / `vault` / `cache` 时，`booth` 会自动探测并按需拉起隐藏入口 `booth vault-daemon`，独占用户配置目录中的 `vault.redb`、`http-cache.redb` 与 `library-index.json`（退出 CLI / GUI 不会停止 daemon）。
- **严禁手动杀进程或直改 `.redb`**：**不要**用 `taskkill` / `kill -9` 手动结束 `vault-daemon`，也**不要**直接打开、修改、删除或拷贝运行中的 `vault.redb` / `http-cache.redb`。查看或停止请用 `booth vault daemon status` / `booth vault daemon stop`。
- **备份与校验工作流**：导出覆写与合集备份走 `booth vault export --out backup.json`（或先 `daemon stop` 再冷备文件）；怀疑库损坏先跑 `booth vault check`。
- **结构化检索工作流**：查本地库存优先用 `booth query "<表达式>"`（或 MCP `query` 工具），支持 `name:` / `shop:` / `cat:` / `sub:` / `tag:` / `desc:` / `age:` / `id:` / `ext:` / `status:`、`OR`、`-排除`、引号短语与括号。语法错误会直接报错，不会静默降级为纯文本子串。
- **数据边界**：`watch` / `own` 存在独立的 `collections.json` 中，与 `vault.redb` 里的藏品合集不是一回事，互不覆盖。

## MCP 接入（可选）

以 stdio server 运行 `booth mcp`（兼容入口 `booth-mcp` 会转发到它），共 **14 个工具**
（`download` / `organize` / `search` / `intake` / `mismatch` / `audit` / `version_audit` /
`library` / `query` / `preview` / `update_check` / `cookie_check` / `collections` / `inspect`）。

**契约以代码为准**：`search` 的输出信封是 `engine::search::SearchOutput`（10 个字段：
`command` `mode` `query` `url` `total` `shown` `page` `has_next` `sort_note` `items`），
CLI 与 MCP 共用同一个结构体，字段不会各自漂移。但两端的外层信封不同——CLI 走
`--json` 直出该结构，MCP 把它序列化成单个 text content block；失败时 CLI 用退出码
（`1` 有失败项 / `2` 致命）表达，MCP 用 `isError` 的 content block 表达。
需要机器判断成败时按各自通道读，不要假设两端错误形态一致。

客户端配置示例（`.mcp.json` 片段）：

```json
{ "mcpServers": {
  "booth": { "command": "booth", "args": ["mcp"] }
} }
```

> 规范配置：读技能包内与 SKILL.md 同目录的 `mcp.example.json`（本地缺失时抓取
> `https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/blob/master/skills/booth/mcp.example.json?raw=true` ）。
> 上面内联为最小片段，完整结构以该文件为准。

## download 输入与选项（`--shop` / `--items`）

- **店铺**：位置参数 `SHOP` 与 `--shop SHOP` 等价、**二选一**（同时给出会被 clap 拒绝）。接受店铺 URL/子域名，也可放商品链接（此时并入商品列表且不再翻店）。
- **商品**：`--items URL|ID` 可多次（每次一个链接/裸 ID/deeplink；一个值里也可粘贴含多个链接/ID 的文本）。支持 BOOTH `/items/<id>` 链接、裸数字 ID（5 位及以上）以及单文件 BOOTH deeplink（`https://<booth>/downloadables/<id>/deeplink?client=...`、`booth-vault-toolhub://deeplink?url=...`、`booth-library-manager://item-import?...`）。链接只取 path 上的 `/items/<id>`，`variation_id`、日期等 query/fragment 数字绝不被当商品 ID。
- **deeplink 边界与 fail-closed**：模型 B（https deeplink / `booth-vault-toolhub://`）使用应用 Cookie 做 no-redirect 兑换，过期最多自动重取 1 次；`booth-library-manager://` 直下白名单 `*.booth.pm` 预签名 `dlurl`（不重取）。缺少 `client`、非白名单域名、路径穿越、递归 `booth-vault-toolhub://`、付费/已购（`order_id` 非空或非确定免费）以及商品元数据缺失/拉取失败一律**拒绝**（输入预检失败退出码 `2`、运行期拒绝退出码 `1`，均不落盘）；非 BOOTH 链接在 `--items` 中静默忽略。
- **`--json` 错误形态**：`{"command":"error","error":"…","errors":[{"token":"…","kind":"…","message":"…"}]}`；`kind` 为 `invalid_deeplink` / `invalid_handoff` / `paid_unsupported` / `invalid_item_url` / `unsupported_url`，`token` 已脱敏（去除 query/fragment/userinfo，截断 80 字）。
- **示例**：

```bash
booth download https://muffin.booth.pm/ --out "D:/BOOTH"                             # 整店
booth download --shop muffin --items https://booth.pm/ja/items/7437723 --items 88888  # 店铺 + 散链
booth download --items 7437723 --dry-run                                             # 只检查不下载
booth --json download --items 7437723                                                # 结构化输出
```

## 检索参数的反直觉行为（实网对照结论）

以下每条都是 2026-10 实测得出，**与直觉相反**，写在这里避免误用。代码在
`engine/src/search.rs`，每条都有对应测试守着。

### 1. 查询词必须写在 URL 路径里

```
✅ https://booth.pm/ja/search/メカ?page=2      ← 真正翻页
❌ https://booth.pm/ja/items?q=メカ&page=2     ← 302 到 /ja/search/メカ，page 被丢弃
❌ https://booth.pm/ja/search?q=メカ           ← 直接 404（该端点不接受 q 参数）
```

`/ja/items?q=` 的后果是**「以为在翻页、其实没翻」**：实测 `page=2/3` 返回的首条
商品 ID 完全相同（`9024927`），永远停在第一页。改用路径形式后 `page=2` 首条变为
`5479202`。

### 2. `in_stock=true` 有效，`is_sold_out=false` 无效

实测同一查询的结果总数：

| 参数 | 总数 |
|---|---|
| 无参数 | 4058 |
| `fake_param=zzz`（对照） | 4058 |
| `is_sold_out=false` | **4058** ← 与假参数完全一致，说明被忽略 |
| `in_stock=true` | **4038** ← 真实收窄 |

所以「仅在售」只能靠 `in_stock`。代码里 `is_sold_out` 从不出现，且有测试反向断言。

### 3. `popularity` 排序下翻页会静默失效

站点在 `popularity` 下**忽略 `page`**（实测 page=1/2/3 首条 ID 恒为 `2280136`）。
因此翻页时（`page > 1`）必须切换到 `new` 排序并显式发 `page`，否则永远返回第一页。

本工具的做法：第 1 页保留用户的 `popularity` 意图，第 2 页起自动切 `new`，并通过
输出里的 `sort_note` **明说切换了**——不静默改行为。

### 4. `liked` 与 `wish_lists` 是两个不同排序，不得归一化

两者结果集不同（顺序与成员都可能不一致）。`liked` 是有效值，**不要**把它
「统一」成 `wish_lists`，那会改变返回顺序、让同一查询在不同版本给出不同结果。

> 依据：2026-10 实验轮次中实测确认两者结果集不同。具体商品 ID 未固化进仓库，
> 上面只保留结论；若需复核，用同一查询分别跑 `--sort liked` 与 `--sort wish_lists`
> 对比 `items[].id` 序列即可。

### 5. 未知 `sort` 值：站点静默回退到 popularity，不报错

传一个不存在的排序名不会 400/404，站点会**当成 popularity 处理**。所以
「参数传错」在响应里看不出来——排查排序异常时先确认 sort 值拼写。

## 子命令路由（决策树）

```
用户丢来一个文件 / 链接 / 目录
├─ 是一个**目录**或一堆来源混杂的文件（不知道各自该走哪条路）
│   └─► booth intake                （扫描 → 逐个判定 → 归档 → 汇总无法判定项）
│       ├─ 先 --dry-run 看判定，确认后再执行
│       └─ 无 ID 的压缩包要联网猜身份，**必须加 --yes** 才会执行
├─ 是 BOOTH 店铺 URL、商品散链或 deeplink（booth.pm/... / booth-vault-toolhub:// / booth-library-manager://）
│   └─► booth download              （下载免费商品或 deeplink 单文件；常规/模型 B 需 Cookie；付费/已购 deeplink fail-closed）
├─ 是本地压缩包，文件名含 7 位数字（如 跟随悬浮机-6504842等3个文件.rar）
│   └─► booth organize              （按 ID 取元数据整理）
├─ 是本地压缩包，无 ID，是 BOOTH 商品名（如 SimpleJoinAlert_v100.zip）
│   └─► booth search                （按名字搜索 + UnityPackage 资源名验真）
├─ 主上想在本地已入库藏品里按店铺/标签/分类/扩展名/状态检索
│   └─► booth query "<表达式>"      （或 MCP `query`；经 vault-daemon，语法错误直接报错）
├─ 主上想查看/迁移/校验/压缩/备份本地元数据索引或管理后台守护进程
│   └─► booth vault <status|migrate|compact|check|export|daemon status|stop>
├─ 主上怀疑库里有商品放错类目
│   └─► booth mismatch              （联网比对官方分类；--fix 强制重归档并留档旧内容）
├─ 主上想让整个库图标整齐 / 图标异常
│   └─► booth audit                 （三件套巡检 + 自动修复）
└─ 询问工具是否有新版本 / 版本号
    └─► booth update-check [--proxy]（GitHub `releases.atom` 查最新 release，Atom feed 规避 API 限流）
```

### intake 与 mismatch 的边界（不得混用）

- `intake` 判**尚未入库**的散落文件（文件域）：带 ID / 无 ID 压缩包 / 已在库 / 旁路文件 / 无法判定。
- `mismatch` 判**已入库但放错类目**的 ID 目录（目录域）。
- 两者输入域不重叠，典型用法是串联：先 `booth intake` 把散落的收进库，再 `booth mismatch` 检查历史错位。

## 关键共享知识

- **BOOTH 搜索端点**：`https://booth.pm/ja/search/<词>?page=N`（路径形式才能真实翻页；`?q=` 会丢弃 `page`）
- **公开元数据 API**：`https://booth.pm/ja/items/id.json`（免登录）
- **封面图 CDN**：`booth.pximg.net`（公开可达）
- **分类汉化**：engine `CATEGORY_MAP`（3Dテクスチャ→3D贴图 等）；未知类目保留日文原名不臆造
- **免费偏置禁忌**：整理已有文件时评分**不偏置免费**，避免付费商品错配到同名免费兄弟
- **文件名清洗**：去版本号/中文备注/括号、下划线→空格、驼峰拆词、纯日文主体
- **UnityPackage 内部资源名是硬线索**：单结果名称未命中时解包 `pathname` 二次验真
- **商品页下载文件名=终极锚点**：歧义时以实际免费文件名与本地版本号匹配确认
- **隐私铁律**：Cookie 仅存本机配置（应用级 config），**绝不上传 GitHub**

## 防错速查

| 症状 | 根因 | 修复 |
|------|------|------|
| 封面图标「居中小图」外留白 | cover 是宽幅矩形 | 正方形画布 paste 后保存（引擎内置） |
| 图标不显示 | 目录名含装饰 Unicode，Explorer 不读 desktop.ini | `sanitize_filename` 过滤 + 重启电脑 |
| 商品误配张冠李戴 | 单结果盲信 / 标题相似 | 名称归一化必须命中 + 解 UnityPackage 校验 |
| 整理后文件名版本号丢失 | 用标题生成文件名 | **内部文件名保持原文件名** |
| 商品页多免费版本本地只有 1 个 | 未检查其他免费版本 | `backfill_free_files` 自动补全（需 `--cookie`） |

## 完整性契约（强制规则）

**任何 agent 用本 Skill 整理商品目录后，必须满足三件套齐全**：
1. `cover.jpg`（商品首图）
2. `.folder_icon.ico`（≥1KB，含 256×256 正方形条目）
3. `desktop.ini`（必须含 `IconResource=.folder_icon.ico,0`）+ Hidden+System

引擎 `make_folder_icon` 内置完整性自检，写完立刻读回校验，缺失即清理不留半成品。
**整理后应主动跑 `booth audit` 巡检一遍。**

## 输出目录结构

```
<归档根目录>\            （配置 download_root，非硬编码路径）
├── _待处理\              intake --on-unknown move 的投放处（根下一层，不嵌套）
└── 类目中文tag\
    └── ID_标题\
        ├── ID_标题.ext   原文件（下载/移动/复制，保留原文件名含版本号）
        ├── cover.jpg           商品首图
        ├── booth.txt           标题/ID/店铺/条款（缺失不计入三件套损坏）
        ├── .folder_icon.ico    (隐藏)
        └── desktop.ini         (隐藏+系统)
```

## 非 BOOTH 商品处理

部分 VRC 素材不在 BOOTH 上（如 Poiyomi Toon 走 GitHub 分发）。
search 判定「所有搜索均无果」时保留源文件不整理，交主上确认来源平台。

## 配置

`download_root` / 代理 / Cookie 读配置文件（用户目录与应用目录两处支持）。
代理优先级：配置文件 `proxy` > `HTTPS_PROXY` > 系统默认。
