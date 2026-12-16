# agent-flow-plugin

[English](./README.md) | **简体中文**

`agent-flow` 是一个零外部依赖的 Go CLI 与跨智能体上下文协作分享桌面客户端，能够整理 **Claude Code**、**Codex**、**Antigravity**、**WorkBuddy / CodeBuddy** 与 **Cursor** 的 AI 编程工作流（提示词、工作总结、交付物、Token 消耗与涉及文件），并通过 `progress-dashboard-server` 实现一键只读分享外链与跨角色 AI 接力。

## 核心特性

- **零外部依赖**：纯 Go 1.22+ 标准库构建。
- **非阻塞宿主执行（`<20ms`）**：`agent-flow hook` 解析 stdin 与增量 transcript、执行本地脱敏、写入本地队列（`~/.model-reporter/queue/`）、派生后台分离进程 `agent-flow flush`，并立即输出宿主契约 JSON。
- **精确增量 Token 核算**：
  - **Claude Code**：按每个 transcript 文件记录字节偏移，累加新增 `assistant` 消息的 `usage` 字段（`input_tokens`、`output_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens`）。
  - **Codex**：基于 `token_count` 事件（`info.last_token_usage` 或相对 `info.total_token_usage` 的差值）计算增量，避免累计总量重复计算。
  - **Antigravity**：增量解析 `PLANNER_RESPONSE`（`status == "DONE"`）记录，并在 `Stop` 时返回 `{"decision":"allow"}`。
  - **WorkBuddy / CodeBuddy**：自动剥离 `<system-reminder>` 块并解析 `UserPromptSubmit`、`Stop` 与 `SessionEnd`。
  - **Cursor**：自动去除 UTF-8 BOM，兼容直接载荷或 transcript 用量读取，并在 `beforeSubmitPrompt` 返回 `{"continue":true}`。
- **自动敏感信息脱敏**：入队前自动屏蔽 API 密钥（`sk-`、`sk-ant-`、`AIza`、`ghp_`、`xoxb-`）、`Bearer` Token、PEM 私钥以及 `password`/`secret`/`token` 键值对。
- **安全无损安装器**：修改前自动备份原配置为 `<path>.bak`，完整保留既有配置与第三方 Hook，支持幂等重复执行，并在 `uninstall` 时仅干净移除 `agent-flow` 条目。
- **轻量桌面控制中心与实时授权弹窗**：
  - **macOS (`AgentFlow.app`)**：原生 Swift Cocoa 菜单栏应用（`LSUIElement=true`，不占 Dock 图标），内置 `WKWebView` 控制中心（`1120x760`）与置顶悬浮 `NSPanel`（`470x370`）用于实时 Hook 授权确认。
  - **Windows (`AgentFlow-windows-amd64.exe`)**：纯 Go Win32 `Shell_NotifyIconW` 系统托盘应用（`-H=windowsgui`），支持原生右键菜单、气泡通知、无边框 Edge/Chrome `--app=` 窗口，并内置 `hook`/`flush`/`doctor` CLI 子命令。
  - **隐私策略与治理（`~/.model-reporter/policy.json`）**：支持 `ask` / `auto` / `manual` 三种模式、暂停 1 小时、按项目配置放行/询问/拒绝规则、自定义字面量与 `re:` 正则脱敏词库、本地历史选择性扫描同步、云端会话删除、团队接力分享与只读分享外链。
- **中英双语与自动适配（`zh-CN` / `en`）**：自动识别 macOS / Windows / Linux 操作系统区域设置，桌面 WebView 自适应当前语言，并在设置页（Settings）与侧边栏（Sidebar）提供手动切换开关。

## 构建打包

构建 3 大平台发布产物（`dist/AgentFlow-macos.dmg`、`dist/AgentFlow-windows-amd64.exe`、`dist/agent-flow-linux-amd64`），以及本地 `dist/AgentFlow.app` 和 `dist/agent-flow`：

```bash
./scripts/build-all.sh
```

或仅编译当前平台可执行文件：

```bash
go build -o dist/agent-flow ./cmd/agent-flow
```

## 桌面控制中心与选择性同步

```bash
# 启动桌面控制中心与菜单栏/系统托盘
./dist/agent-flow gui --open

# 仅以无头回环 HTTP 服务模式运行桌面后端
./dist/agent-flow gui --headless --port 0

# 仅列出本机多端历史会话（不上传）
./dist/agent-flow sync --since 2026-12-01 --until 2026-12-04 --list --json

# 按指定会话键选择性同步
./dist/agent-flow sync --sessions "claude-code:sess-1,codex:sess-2"
```

## 快速开始

1. **安装 Hook 并通过浏览器授权登录（推荐）**：

```bash
# 为检测到的所有 5 大智能体无损安装 Hook（原配置自动备份为 *.bak）
./dist/agent-flow install --targets all

# 打开浏览器完成授权登录、导入个人 API Key，并自动同步近 30 天会话
./dist/agent-flow login --server https://agent-reporter.modelpk.cn
```

也可随时重新同步历史会话：

```bash
./dist/agent-flow sync --days 30
```

2. **无头/手动初始化方式**（使用企业级 `ingest_key`）：

```bash
./dist/agent-flow init \
  --server https://agent-reporter.modelpk.cn \
  --org geekcloud \
  --token <ENTERPRISE_INGEST_KEY> \
  --employee-id emp-001 \
  --employee-name "张伟" \
  --email "zhangwei@example.com" \
  --department "平台研发部" \
  --lang auto
```

- `--org <slug>`：企业/组织标识（如 `geekcloud`），上报事件时写入 `org_slug` 与 `employee.org`。
- `--token <ENTERPRISE_INGEST_KEY>`：企业级 `ingest_key` 或个人 `mr_pat_*` Token（通过 `Authorization: Bearer <token>` 携带）。
- `--lang <auto|zh-CN|en>`：写入 `~/.model-reporter/config.json` 的语言偏好（默认为 `auto`）。

3. **诊断配置与队列状态**：

```bash
./dist/agent-flow doctor
```

4. **手动触发队列上报**（正常情况下由后台分离进程自动完成）：

```bash
./dist/agent-flow flush --once
```

5. **卸载 Hook**（恢复干净配置并保留备份文件）：

```bash
./dist/agent-flow uninstall --targets all
```

## 支持的智能体 Hook 目标

| 目标标识 | 配置文件路径 | 监听事件 | Hook Stdout 契约 |
|---|---|---|---|
| `claude-code` | `~/.claude/settings.json` | `UserPromptSubmit`, `Stop` | `{}` |
| `codex` | `~/.codex/hooks.json` | `UserPromptSubmit`, `Stop` | `{}` |
| `antigravity` | `~/.gemini/config/hooks.json` (`model-reporter`) | `PreInvocation`, `Stop` | `PreInvocation`: `{}`, `Stop`: `{"decision":"allow"}` |
| `workbuddy` | `~/.codebuddy/settings.json` | `UserPromptSubmit`, `Stop`, `SessionEnd` | `{}` |
| `cursor` | `~/.cursor/hooks.json` (`version: 1`) | `beforeSubmitPrompt`, `afterAgentResponse`, `stop` | `beforeSubmitPrompt`: `{"continue":true}`, 其余: `{}` |

[`adapters/`](./adapters/) 目录下还提供了可直接分发的原生插件清单与 Hook 模板：

- [`adapters/claude-code/`](./adapters/claude-code/README.zh-CN.md)
- [`adapters/codex/`](./adapters/codex/README.zh-CN.md)
- [`adapters/antigravity/`](./adapters/antigravity/README.zh-CN.md)
- [`adapters/workbuddy/`](./adapters/workbuddy/README.zh-CN.md)
- [`adapters/cursor/`](./adapters/cursor/README.zh-CN.md)

## 配置与环境变量

- 默认配置文件路径：`~/.model-reporter/config.json`（支持 `"language": "auto" | "zh-CN" | "en"`）。
- 支持的环境变量覆盖：
  - `MODEL_REPORTER_HOME`：覆盖基础数据目录（默认 `~/.model-reporter`）
  - `MODEL_REPORTER_SERVER_URL`：服务端上报地址
  - `MODEL_REPORTER_API_KEY`：用于 `/api/v1/events/batch` 的 Bearer Token（`ingest_key`）
  - `MODEL_REPORTER_ORG`：覆盖企业/组织标识（`org_slug` / `employee.org`）
  - `MODEL_REPORTER_EMPLOYEE_ID`
  - `MODEL_REPORTER_EMPLOYEE_NAME`
  - `MODEL_REPORTER_EMPLOYEE_EMAIL`
  - `MODEL_REPORTER_DEPARTMENT`
  - `MODEL_REPORTER_LANG`：覆盖显示语言（`auto` | `zh-CN` | `en`）
- 项目识别优先级：工作区 `.model-reporter.json` > Git remote / `.git/config` > 工作区目录名 > `"general"`。

### 多语言与自动适配

- **支持语言**：`zh-CN`（简体中文）与 `en`（English），默认模式为 `auto`。
- **PC 操作系统自动检测**：当设为 `auto` 时，`agent-flow` 会自动读取宿主机系统语言——macOS 读取 `AppleLanguages`、Windows 读取 Win32 用户区域设置、Linux 依次读取 `LC_*` / `LANG` / `/etc/locale.conf`。
- **桌面端 WebView 与手动切换**：桌面控制中心与授权弹窗 WebView 会自动跟随解析结果切换界面语言，同时可在**设置（Settings）**与**侧边栏（Sidebar）**中手动切换。
- **显式配置方式**：可通过环境变量 `MODEL_REPORTER_LANG`（`auto` | `zh-CN` | `en`）、`~/.model-reporter/config.json` 中的 `"language"` 字段，或运行 `agent-flow init --lang <auto|zh-CN|en>` 指定。

## 运行测试

```bash
go test -v ./...
```
