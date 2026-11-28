<div align="center">
  <img src="assets/logo.png" alt="File Dock Logo" width="112" />
  <h1>File Dock 文件坞</h1>
  <p><strong>为 Windows 版 Google Antigravity 打造的 Codex / DSH 风格本地文件右键与浏览插件</strong></p>
  <p>
    <img src="https://img.shields.io/badge/Platform-Windows%2010%20%7C%2011-0078D6?logo=windows&logoColor=white" alt="Windows 10/11" />
    <img src="https://img.shields.io/badge/Node.js-%3E%3D%2018-339933?logo=nodedotjs&logoColor=white" alt="Node.js >= 18" />
    <img src="https://img.shields.io/badge/Antigravity-2.0-4285F4?logo=google&logoColor=white" alt="Google Antigravity 2.0" />
    <img src="https://img.shields.io/badge/MCP%20Apps-SEP--1865-6366F1" alt="MCP Apps SEP-1865" />
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-F59E0B" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Zero%20Dependencies-Pure%20Node.js-10B981" alt="Zero Dependencies" />
    <a href="https://github.com/Su-1003/file-dock/stargazers"><img src="https://img.shields.io/github/stars/Su-1003/file-dock?style=flat&color=0EA5E9" alt="GitHub Stars" /></a>
  </p>
  <p>
    <a href="README.md">English</a> | <strong>简体中文</strong>
  </p>
</div>

---

## 为什么做 File Dock？

在 **Google Antigravity 2.0** 的聊天界面中，右键原生 `file://` 文件胶囊目前只有 `Copy` 一项，无法像 Codex Desktop 或 DSH 那样直接 **打开文件、在侧边栏打开、在 VS Code 中打开、打开方式、另存为、复制路径/内容** 或 **在资源管理器中定位**。

由于 Antigravity 插件运行在隔离的 MCP App iframe 中、不能也不应修改官方客户端本体文件，**File Dock 文件坞（`file-dock`）** 通过官方标准的 **MCP + MCP Apps (SEP-1865)** 协议补齐了这套完整的 Windows 本地交互体验：

- **零外部依赖**：纯 Node.js（`>=18`）stdio MCP 服务 + 单文件自包含 HTML，免 `npm install`。
- **不改动任何官方安装文件**：仅部署在用户扩展目录 `~/.gemini/config/plugins/file-dock/`，随时可停用或删除。
- **中英双语界面（`中 / EN`）**：自动识别宿主语言环境，支持手动一键切换，并同步 Antigravity 明暗主题。

---

## 实际效果图

### 消息内嵌文件卡片（含 Codex / DSH 风格右键菜单）
<p align="center">
  <img src="docs/preview-inline-zh.png" alt="File Dock 内嵌卡片效果图" width="660" />
</p>

### 侧边栏 / 全局文件浏览器
<p align="center">
  <img src="docs/preview-browser-zh.png" alt="File Dock 侧边栏浏览器效果图" width="680" />
</p>

---

## 右键菜单功能一览

在文件行上点击**鼠标右键**（或点击右侧 **`⋯`** 按钮）即可弹出操作菜单：

| 菜单项 | 实现机制 |
| --- | --- |
| **打开文件 / 文件夹** | 调用 Windows 默认关联程序打开（`Start-Process -LiteralPath`） |
| **在侧边栏打开** | 调用 Antigravity 原生侧边栏 `fileView` 预览（`com.google.antigravity/toggle-aux-pane`） |
| **在 VS Code 中打开** | 自动探测本机 `Code.exe` / `code.cmd` 并打开文件或目录 |
| **打开方式 ›** | 弹出 Windows 原生“打开方式”应用选择框（`rundll32 shell32.dll,OpenAs_RunDLL`） |
| **另存为...** | 弹出 Windows 原生保存对话框（`SaveFileDialog`）并复制到目标位置 |
| **复制路径** | 复制完整 Windows 绝对路径（含服务端 `Clipboard.SetText` 兜底） |
| **复制文件内容** | 安全读取 UTF-8 文本文件内容（1 MiB 上限与二进制保护）并写入剪贴板 |
| **在资源管理器中打开** | 弹出 Windows 资源管理器并高亮选中目标文件（`explorer.exe /select,<path>`） |

此外，**双击任意文件行**即可直接在资源管理器中定位高亮。

---

## 安装方法（Windows）

### 前置要求
- Windows 10 / 11
- 已安装 Node.js（`>=18`）且 `node` 在 `PATH` 中

### 一键克隆到 Antigravity 插件目录

在 PowerShell 中执行：

```powershell
git clone https://github.com/Su-1003/file-dock.git "$env:USERPROFILE\.gemini\config\plugins\file-dock"
```

克隆完成后，Antigravity 会自动扫描并加载 `%USERPROFILE%\.gemini\config\plugins\file-dock\`，无需修改客户端本体，也可在插件管理页随时启停。

---

## 使用方式

1. **对话产出自动附带卡片**：插件内置 `rules/AGENTS.md`（`Always On`），助手每次生成最终交付文件（报告、脚本、图片等）后会自动在回复下方附带一张 File Dock 卡片。
2. **随时主动呼出**：在对话中说一句 `“用 File Dock 卡片展示当前目录文件”`。
3. **侧边栏 / 全局文件浏览器**：点击右侧辅助栏 **`+`** → **File Dock 文件坞**（或左侧边栏入口），即可浏览工作区、本地磁盘、收藏目录以及 `~/.gemini/antigravity/brain` 最近产出，支持 `Ctrl + L` 路径直达与关键字搜索。

---

## 目录结构

```text
file-dock/
├── plugin.json          # 插件清单
├── mcp_config.json      # MCP 服务注册（node server/index.mjs）
├── server/index.mjs     # 零依赖 Windows MCP Server（tools + resources）
├── dist/
│   ├── inline.html      # 消息流内嵌文件卡片（单文件自包含 HTML）
│   └── app.html         # 侧边栏与全局文件浏览器（单文件自包含 HTML）
├── rules/AGENTS.md      # 内置规则：交付文件后自动出卡
├── assets/logo.png      # 插件图标
└── tests/verify.mjs     # 单元测试与 stdio JSON-RPC 集成测试
```

---

## 运行自检测试

```powershell
node tests/verify.mjs
```

---

## License

[MIT](LICENSE)
