# booth-toolkit 技能安装说明

BOOTH 技能包：`SKILL.md`（父技能）+ `booth` CLI（内置 `booth mcp`）+ `booth-mcp` 兼容转发壳。

## 快速安装技能（SKILL.md）

推荐用成熟安装器 [skills.sh](https://github.com/vercel-labs/skills)（`npx skills`）：

```bash
# 从本仓库安装（本地路径）
npx skills add /path/to/booth-vault-toolhub/skills/booth

# 或从 GitHub 仓库安装
npx skills add VRChatCN-Kipfel/booth-vault-toolhub --skill booth

# 指定目标 agent（opencode / claude-code 等）
npx skills add VRChatCN-Kipfel/booth-vault-toolhub --skill booth -a opencode -a claude-code

# 非交互批量
npx skills add -y --all --skill '*' -a opencode -a claude-code /path/to/booth-vault-toolhub/skills
```

`npx skills` 自动把 SKILL.md 写入各 agent 的标准技能目录：
- opencode：项目 `.agents/skills/` 或全局 `~/.config/opencode/skills/`
- Claude Code：`.claude/skills/`

## 接入 MCP（可选）

MCP stdio server 由 `booth mcp` 提供；`booth-mcp` 是零依赖转发壳，等价于 `booth mcp`。

### 安装版 / 便携版的 CLI 位置

`booth` / `booth-mcp` / `booth-shell` 三个二进制**与主程序 `booth-vault-toolhub` 同目录**：

- 便携版 zip：解压目录
- 安装版（MSI/NSIS）：`C:\Program Files\booth-vault-toolhub\`

**MSI/NSIS 安装器都带"Add to user PATH"选项（默认勾选）**：安装目录自动加入当前用户 PATH
（MSI 用原生 Environment 表，NSIS 用 EnVar 插件，均幂等；卸载时自动移除），装完即可直接调 `booth`
而无需手动改 PATH。仅当用户安装时取消了该勾选，才需要补 PATH：

```powershell
# 把 booth 二进制目录加入当前用户 PATH
$dir = "$env:ProgramFiles\booth-vault-toolhub"
[Environment]::SetEnvironmentVariable('Path', "$dir;$env:Path", 'User')
```

**主程序自注册位置**：GUI 每次启动会把自身目录写入用户环境变量 `BOOTHVAULT_TOOLHUB`，
便携版同样生效。agent 定位工具目录时**优先读该变量**（先验证路径存在，残留值可能指向
已删除目录），再回退 `where booth` / 常规位置。

**全部找不到时**：向用户如实报备，并**推荐官方安装器**（见 `SKILL.md`，会默认加 PATH、自注册、
卸载清理）。仅当用户准许 agent 自助供给时才下载便携版 zip 解压使用；agent 不主动安装器静默安装，
除非用户明确要求系统级安装（MSI 静默需管理员）。

### opencode

编辑 `opencode.json`，合并 `skills/booth/mcp.example.json` 的内容：

```json
{
  "mcp": {
    "booth": {
      "type": "stdio",
      "command": "booth",
      "args": ["mcp"]
    }
  }
}
```

若 `booth` 不在 PATH，`command` 改用绝对路径：

```json
{
  "mcp": {
    "booth": {
      "type": "stdio",
      "command": "C:\\Program Files\\booth-vault-toolhub\\booth.exe",
      "args": ["mcp"]
    }
  }
}
```

> 老配置里的 `"command": "booth-mcp", "args": []` 仍然可用：转发壳会去同目录/PATH 找 `booth` 并转发到 `booth mcp`。

### Claude Code

`.mcp.json`：

```json
{
  "mcpServers": {
    "booth": { "command": "booth", "args": ["mcp"] }
  }
}
```

同样，不在 PATH 时改用绝对路径 `"command": "C:\\Program Files\\booth-vault-toolhub\\booth.exe"`。

### 可视化管理（可选）

- **MCPane**（Microsoft Store）：统一 MCP Hub，图形化注册多个客户端
- **mcp-manager**（GitHub xjeway/mcp-manager）：跨平台桌面配置管理

## 构建 booth CLI / booth-mcp

```bash
cargo build --release --workspace
# 产物：target/release/booth、target/release/booth-mcp
```

建议将 `booth` 加入 PATH，技能即可直接调用；`booth-mcp` 仅为老配置保留。

## 打包 GUI（`tauri build` 自动带 CLI）

`tauri build` 的 `beforeBundleCommand` 钩子（`gui/scripts/stage-cli.mjs`）会自动从
`target/**/release/` 复制 CLI 三件套到 `gui/src-tauri/resources/` 并打进安装器/便携版，
无需手动复制。前提是先构建 CLI：

```bash
cargo build --release --workspace
cd gui && npm run tauri build
```

## 版本约定

- `booth` CLI 退出码：0 成功 / 1 有失败项 / 2 致命错误
- `--json` 全局输出结构化结果
