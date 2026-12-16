# AgentFlow

[![CI](https://github.com/yueying0083/AgentFlow/actions/workflows/ci.yml/badge.svg)](https://github.com/yueying0083/AgentFlow/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Go](https://img.shields.io/badge/Go-1.22+-00ADD8?logo=go&logoColor=white)](https://go.dev/)
[![Node.js](https://img.shields.io/badge/Node.js-22+-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Dependencies-Zero-brightgreen)](#系统架构)
[![MCP](https://img.shields.io/badge/MCP-Streamable_HTTP_%26_Stdio-7c3aed)](#mcp-协作与查询能力)

[English](./README.en.md) | **简体中文**

<p align="center">
  <img src="./docs/assets/agentflow-banner.png" alt="AgentFlow — Zero-Dependency AI Coding Context Collaboration Platform" width="100%" />
</p>

**AgentFlow** 是一个零外部依赖、跨 5 大 AI 编程智能体的团队级 AI 上下文协作与分享平台。它由桌面客户端与本地引擎 [`agent-flow-plugin`](./agent-flow-plugin/README.zh-CN.md)（纯 Go 标准库）以及团队协作服务端 [`progress-dashboard-server`](./progress-dashboard-server/README.md)（Node.js 22 + 内置 `node:sqlite`）组成，支持 **Claude Code**、**Codex**、**Antigravity**、**WorkBuddy / CodeBuddy** 与 **Cursor**，主打免登录只读分享外链、跨角色 AI 接力与按项目自主掌控的隐私边界。

## 系统架构

```text
+-------------------------------------------------------------------+
|  AI Coding Agents                                                 |
|  Claude Code | Codex | Antigravity | WorkBuddy | Cursor           |
+-----------------------------+-------------------------------------+
                              | stdin JSON + transcript JSONL
                              v
+-------------------------------------------------------------------+
|  agent-flow-plugin (Go 1.22+, 零外部依赖, <20ms 非阻塞)            |
|  按项目隐私授权 -> 本地脱敏 & 增量解析 -> ~/.model-reporter/queue/  |
|                              | 后台分离进程 flush                  |
+-----------------------------+-------------------------------------+
                              | POST /api/v1/events/batch
                              v
+-------------------------------------------------------------------+
|  progress-dashboard-server (Node.js 22 + node:sqlite WAL, 零依赖) |
|  - REST API & 团队协作空间 (http://127.0.0.1:8787)                 |
|  - 协作分享 MCP Server: Streamable HTTP (/mcp) & Stdio             |
+-------------------------------------------------------------------+
```

## 目录结构

```text
AgentFlow/
├── README.md
├── README.en.md
├── .gitignore
├── agent-flow-plugin/              # 项目一：Go 桌面客户端、本地引擎与原生智能体适配器
│   ├── cmd/
│   │   ├── agent-flow/             # CLI + 桌面服务入口 (gui/hook/sync/flush/init/install/doctor)
│   │   └── agent-flow-gui/         # Windows/桌面独立 GUI 入口 (-H=windowsgui)
│   ├── internal/
│   │   ├── autostart/              # macOS LaunchAgent / Windows HKCU Run / Linux .desktop
│   │   ├── config/                 # ~/.model-reporter/config.json 与环境变量加载
│   │   ├── gui/                    # 回环 HTTP+SSE 服务、嵌入式 Web UI、原生确认弹窗 fallback
│   │   ├── installer/              # 5 大智能体配置无损合并安装器、卸载与诊断
│   │   ├── model/                  # 统一事件模型
│   │   ├── parser/                 # 5 大智能体 stdin & transcript 增量解析
│   │   ├── policy/                 # ~/.model-reporter/policy.json 策略引擎与待确认暂存队列
│   │   ├── project/                # 项目识别 (.model-reporter.json > git > 目录名)
│   │   ├── queue/                  # 本地文件队列与跨平台文件锁
│   │   ├── redact/                 # 密钥/Token/PEM/自定义词库脱敏
│   │   ├── remote/                 # 服务端会话/团队接力分享/只读外链 REST 客户端
│   │   ├── state/                  # transcript 字节偏移与 Codex 增量游标持久化
│   │   ├── sync/                   # 5 端历史扫描、脱敏预览与按会话勾选同步
│   │   ├── tray/                   # macOS 菜单栏代理 & Windows Win32 系统托盘
│   │   └── uploader/               # 批量事件同步客户端
│   ├── macos/                      # macOS 原生 Cocoa + WKWebView 菜单栏应用 (AgentFlow.app)
│   ├── adapters/                   # 5 大智能体可直接分发的原生插件包与配置模板
│   └── scripts/build-all.sh        # 跨平台交叉编译脚本 (含 windows-gui 与 AgentFlow.app)
└── progress-dashboard-server/      # 项目二：团队协作服务端与 MCP Server
    ├── src/                        # config, db (node:sqlite), api, mcp, mcp-stdio, server
    ├── public/                     # 原生 HTML5/CSS3/ES6/SVG 首页与协作工作台前端
    ├── scripts/seed-demo.js        # 演示数据写入脚本
    └── test/                       # db / api / mcp 自动化测试
```

## 快速开始

### 1. 启动服务端与演示空间

需要 **Node.js >= 22.0.0**（无需 `npm install`）：

```bash
cd progress-dashboard-server

# 可选：写入覆盖 5 大智能体、多项目、研发/产品/运营角色的演示数据
npm run seed

# 启动 HTTP 协作空间 + REST API + Streamable HTTP MCP (默认 http://127.0.0.1:8787)
npm start
```

打开浏览器访问 `http://127.0.0.1:8787` 查看首页与团队空间。

### 2. 构建并安装客户端

需要 **Go >= 1.22**（无需额外依赖）：

```bash
cd agent-flow-plugin

# 交叉编译 darwin/arm64, darwin/amd64, linux/amd64, windows/amd64 及当前主机二进制
./scripts/build-all.sh

# 初始化员工、所属企业与服务端配置（默认指向 https://agent-reporter.modelpk.cn）
# 其中 --org 为企业标识（如 geekcloud），--token 为管理员在“组织架构”中查看/轮换的企业级 ingest_key
./dist/agent-flow init \
  --server https://agent-reporter.modelpk.cn \
  --org geekcloud \
  --token <ENTERPRISE_INGEST_KEY> \
  --employee-id emp-001 \
  --employee-name "张伟" \
  --email "zhangwei@example.com" \
  --department "平台研发部"

# 预览并无损接入本机已安装的智能体（自动备份原配置为 *.bak）
./dist/agent-flow install --targets all --dry-run
./dist/agent-flow install --targets all

# 检查配置状态与队列健康（若已配置 --org 将同时展示 org=...）
./dist/agent-flow doctor

# 启动桌面端协作工作台与托盘常驻（支持按项目授权弹窗、本地会话整理、只读外链与团队接力）
./dist/agent-flow gui --open
```

> 桌面端架构与 API 契约详见 [`docs/DESKTOP_FRONTEND_PLAN.md`](./docs/DESKTOP_FRONTEND_PLAN.md)。
> 环境变量覆盖支持：`MODEL_REPORTER_ORG`（企业标识 `org_slug`）、`MODEL_REPORTER_API_KEY`（企业级 `ingest_key`）、`MODEL_REPORTER_SERVER_URL`、`MODEL_REPORTER_EMPLOYEE_ID`、`MODEL_REPORTER_LANG` 等，详见 [`agent-flow-plugin/README.zh-CN.md`](./agent-flow-plugin/README.zh-CN.md)。

## 支持的 5 大智能体

| 智能体 | 目标标识 | Hook 配置文件 | Hook 事件 | Stdout 契约 |
|---|---|---|---|---|
| **Claude Code** | `claude-code` | `~/.claude/settings.json` | `UserPromptSubmit`, `Stop` | `{}` |
| **Codex** | `codex` | `~/.codex/hooks.json` | `UserPromptSubmit`, `Stop` | `{}` |
| **Antigravity** | `antigravity` | `~/.gemini/config/hooks.json` (`model-reporter`) | `PreInvocation`, `Stop` | `PreInvocation`: `{}`, `Stop`: `{"decision":"allow"}` |
| **WorkBuddy / CodeBuddy** | `workbuddy` | `~/.codebuddy/settings.json` | `UserPromptSubmit`, `Stop`, `SessionEnd` | `{}` |
| **Cursor** | `cursor` | `~/.cursor/hooks.json` | `beforeSubmitPrompt`, `afterAgentResponse`, `stop` | `beforeSubmitPrompt`: `{"continue":true}`, 其余: `{}` |

原生插件包清单及手动分发说明见 [`agent-flow-plugin/adapters/`](./agent-flow-plugin/adapters/)。

## MCP 协作与查询能力

`progress-dashboard-server` 同时提供 **Streamable HTTP (`POST /mcp`)** 与 **Stdio (`src/mcp-stdio.js`)** 两种 MCP 接入方式，支持跨角色会话接力与团队检索：

1. `get_team_overview(days?)` — 团队总览与每日趋势
2. `list_projects(days?)` — 各项目推进摘要、活跃人数与 Token 消耗
3. `get_project_progress(project, days?, limit?)` — 某项目的推进阶段总结、成员分工、涉及文件与时间线
4. `list_employees(days?, department?)` — 成员活跃列表与部门筛选
5. `get_employee_activity(employee, days?, limit?)` — 查询某位成员近期工作动态与参与项目
6. `get_token_usage(days?, group_by?)` — 按 `day | employee | project | agent | model` 维度统计消耗
7. `search_work_logs(query?, project?, employee?, agent?, days?, limit?)` — 全文检索工作日志

## 多语言支持

AgentFlow 全链路支持 **简体中文（`zh-CN`）** 与 **English（`en`）** 双语体验：

- **自动语言检测**：
  - **PC 桌面端与 CLI**：自动识别操作系统区域设置（macOS `AppleLanguages`、Windows Win32 用户区域设置、Linux `LC_*` / `LANG` / `/etc/locale.conf`），Desktop WebView 自动同步适配。
  - **Web 协作空间与服务端**：前端自动读取浏览器语言偏好（`navigator.languages` / `localStorage`），服务端 REST API 根据 `Accept-Language`、`?lang=` 与 `X-AgentFlow-Lang` 返回本地化响应。
- **手动切换与配置**：
  - Web 端右上角及桌面端**设置（Settings）**/ 侧边栏均支持一键切换 `EN` / `中文`。
  - 可通过环境变量 `MODEL_REPORTER_LANG`（`auto` | `zh-CN` | `en`）、`~/.model-reporter/config.json` 中的 `"language"` 字段，或执行 `agent-flow init --lang <auto|zh-CN|en>` 指定语言偏好。
- **双语文档**：
  - 根目录：[`README.en.md`](./README.en.md) | [`README.md`](./README.md)
  - 客户端与适配器：[`agent-flow-plugin/README.zh-CN.md`](./agent-flow-plugin/README.zh-CN.md) | [`agent-flow-plugin/README.md`](./agent-flow-plugin/README.md)
  - 协作服务端：[`progress-dashboard-server/README.en.md`](./progress-dashboard-server/README.en.md) | [`progress-dashboard-server/README.md`](./progress-dashboard-server/README.md)

## 运行全量测试

```bash
# 项目一：Go 客户端与引擎测试
cd agent-flow-plugin && go test -v ./...

# 项目二：服务端与 MCP 测试
cd progress-dashboard-server && npm test
```

## 参与贡献

欢迎提交 Issue 或 Pull Request！在开始前请先阅读：

- [贡献指南 (`CONTRIBUTING.md`)](./CONTRIBUTING.md)
- [安全策略 (`SECURITY.md`)](./SECURITY.md)
- [行为准则 (`CODE_OF_CONDUCT.md`)](./CODE_OF_CONDUCT.md)

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源协议发布。
