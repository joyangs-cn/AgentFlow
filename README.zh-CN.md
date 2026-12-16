<div align="center">

<img src="./docs/assets/agentflow-banner-zh.png" alt="AgentFlow — 零外部依赖的 AI 编程上下文分享与团队接力平台" width="100%" />

# AgentFlow

**零外部依赖、跨 5 大 AI 编程智能体的团队级 AI 上下文协作与接力平台。**

[![CI](https://github.com/joyangs-cn/AgentFlow/actions/workflows/ci.yml/badge.svg)](https://github.com/joyangs-cn/AgentFlow/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/joyangs-cn/AgentFlow?color=06b6d4)](https://github.com/joyangs-cn/AgentFlow/releases)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Go](https://img.shields.io/badge/Go-1.22+-00ADD8?logo=go&logoColor=white)](https://go.dev/)
[![Node.js](https://img.shields.io/badge/Node.js-22+-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Dependencies-Zero-brightgreen)](#系统架构)
[![MCP](https://img.shields.io/badge/MCP-Streamable_HTTP_%26_Stdio-7c3aed)](#mcp-服务)

[English](./README.md) | **简体中文** · [在线体验](https://flow.joyangs.cn) · [快速开始](#快速开始) · [MCP 服务](#mcp-服务) · [参与贡献](./CONTRIBUTING.md)

</div>

---

## 为什么选择 AgentFlow？

AI 编程会话中沉淀了大量架构决策、排查轨迹与实现上下文，但这些知识往往被困在个人终端里；手动复制冗长对话既低效又易泄露密钥，而依赖重型 SaaS 又很难满足私有化部署与团队隐私要求。

**AgentFlow** 以一套**零外部依赖**、可完全私有化部署的轻量架构解决这一问题：

- **跨角色、跨智能体无缝接力** — 支持产品、设计、研发与测试之间的完整会话上下文、交付物附件与记忆摘要接力，无论团队成员使用 **Claude Code**、**Codex**、**Antigravity**、**WorkBuddy / CodeBuddy** 还是 **Cursor**。
- **免登录只读分享外链** — 一键生成带有效期、可随时撤销的只读分享链接，支持按单会话、项目或跨会话组合打包分享，接收方无需登录即可查看。
- **本地隐私优先** — 未经明确授权的项目绝不上传（`~/.model-reporter/policy.json`）；API Key、Token、PEM 私钥及自定义敏感词在离开本机前先由本地引擎自动脱敏。
- **彻底零外部依赖** — 桌面客户端与本地引擎（`agent-flow-plugin`）仅使用 **Go 1.22+ 标准库**；协作服务端（`progress-dashboard-server`）仅使用 **Node.js >= 22** 内置 **`node:sqlite`**，无需 `npm install` 或额外数据库。

---

## 核心特性

- **原生支持 5 大 AI 编程智能体**：`<20ms` 非阻塞 Hook 采集与增量 Transcript 解析，配置无损合并并自动备份原文件为 `*.bak`。
- **桌面协作中心与系统托盘**：提供 macOS 原生菜单栏应用（`AgentFlow.app`，Cocoa + WKWebView）以及 Windows/Linux 托盘与本地控制台（`agent-flow gui --open`），支持按项目弹窗授权、本地历史会话勾选同步、脱敏预览与团队接力。
- **跨角色 AI 接力与交付物附件**：将会话直接分享给同事或下游角色，附带交付物文件与交接说明，追踪流转状态（`pending` → `acknowledged` → `handed_off`），并通过 MCP 在另一个智能体中无缝续接。
- **4 级 RBAC 与多租户组织架构**：支持超级管理员、企业管理员、部门负责人与普通成员权限隔离，支持个人 PAT（`mr_pat_`）与企业级采集密钥（`ingest_key`）。
- **全链路中英双语体验（`en` / `zh-CN`）**：客户端自动识别系统语言，Web 端与服务端自动适配浏览器语言偏好，并支持界面一键切换。

---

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

---

## 支持的 5 大 AI 编程智能体

| 智能体 | 目标标识 | Hook 配置文件 | Hook 事件 | Stdout 契约 |
|---|---|---|---|---|
| **Claude Code** | `claude-code` | `~/.claude/settings.json` | `UserPromptSubmit`, `Stop` | `{}` |
| **Codex** | `codex` | `~/.codex/hooks.json` | `UserPromptSubmit`, `Stop` | `{}` |
| **Antigravity** | `antigravity` | `~/.gemini/config/hooks.json` (`model-reporter`) | `PreInvocation`, `Stop` | `PreInvocation`: `{}`, `Stop`: `{"decision":"allow"}` |
| **WorkBuddy / CodeBuddy** | `workbuddy` | `~/.codebuddy/settings.json` | `UserPromptSubmit`, `Stop`, `SessionEnd` | `{}` |
| **Cursor** | `cursor` | `~/.cursor/hooks.json` | `beforeSubmitPrompt`, `afterAgentResponse`, `stop` | `beforeSubmitPrompt`: `{"continue":true}`, 其余: `{}` |

可直接分发的原生插件包与配置模板见 [`agent-flow-plugin/adapters/`](./agent-flow-plugin/adapters/)。

---

## 快速开始

### 1. 启动协作服务端

#### 方式 A：直接使用 Node.js >= 22.0.0 运行（无需 `npm install`）

```bash
cd progress-dashboard-server

# 可选：写入覆盖 5 大智能体与研发/产品/运营角色的演示数据
npm run seed

# 启动 Web 协作空间 + REST API + Streamable HTTP MCP (默认 http://127.0.0.1:8787)
npm start
```

#### 方式 B：使用 Docker Compose 部署

```bash
cd progress-dashboard-server
cp .env.example .env
docker compose up -d
```

在浏览器打开 `http://127.0.0.1:8787`（或直接访问在线环境 [https://flow.joyangs.cn](https://flow.joyangs.cn)）。

### 2. 构建并安装本地客户端

需要 **Go >= 1.22**（无外部依赖）：

```bash
cd agent-flow-plugin

# 交叉编译 darwin/arm64, darwin/amd64, linux/amd64, windows/amd64 及当前主机二进制
./scripts/build-all.sh

# 初始化员工、所属企业与服务端配置（也可直接启动桌面端通过浏览器授权登录）
# --org 为企业标识；--token 为管理员在“组织架构”中查看/轮换的企业级 ingest_key
./dist/agent-flow init \
  --server https://flow.joyangs.cn \
  --org acme \
  --token <ENTERPRISE_INGEST_KEY> \
  --employee-id emp-001 \
  --employee-name "张伟" \
  --email "zhangwei@example.com" \
  --department "平台研发部"

# 预览并无损接入本机已安装的智能体（原配置自动备份为 *.bak）
./dist/agent-flow install --targets all --dry-run
./dist/agent-flow install --targets all

# 检查接入状态与本地队列健康
./dist/agent-flow doctor

# 启动桌面端协作中心与系统托盘
./dist/agent-flow gui --open
```

> 桌面端架构与 API 契约详见 [`docs/DESKTOP_FRONTEND_PLAN.md`](./docs/DESKTOP_FRONTEND_PLAN.md)。  
> 环境变量覆盖（`MODEL_REPORTER_ORG`、`MODEL_REPORTER_API_KEY`、`MODEL_REPORTER_SERVER_URL`、`MODEL_REPORTER_EMPLOYEE_ID`、`MODEL_REPORTER_LANG` 等）详见 [`agent-flow-plugin/README.zh-CN.md`](./agent-flow-plugin/README.zh-CN.md)。

---

## MCP 服务

`progress-dashboard-server` 同时提供 **Streamable HTTP (`POST /mcp`)** 与 **Stdio (`src/mcp-stdio.js`)** 两种 MCP 接入方式，开放 **13 个 MCP 工具**供各类 AI 智能体直接检索团队进度与完成跨角色会话接力。

### 会话分享与跨角色接力（5 个工具）

| 工具名 | 说明 |
|---|---|
| `list_shared_sessions` | 列出分享给我或由我发起的会话，支持按接力状态筛选 |
| `get_shared_session` | 获取共享会话的完整对话轮次、记忆摘要与关联交付物 |
| `acknowledge_shared_session` | 确认接收上游交接或更新接力状态（`acknowledged` / `ignored`） |
| `share_session` | 将会话或子树分享给下游成员/角色并附带交接说明 |
| `get_shared_artifact` | 获取共享会话中交付物附件的元信息与文本预览 |

### 团队进度与研发洞察（8 个工具）

| 工具名 | 说明 |
|---|---|
| `get_team_overview` | 获取团队整体活跃概览与每日趋势 |
| `list_projects` | 列出各项目推进摘要、参与人数与 Token 消耗 |
| `get_project_progress` | 查看指定项目的阶段总结、成员分工、涉及文件与时间线 |
| `list_employees` | 列出活跃成员列表，支持按部门筛选 |
| `get_employee_activity` | 查询指定成员近期工作动态与参与项目 |
| `get_token_usage` | 按 `day`、`employee`、`project`、`agent` 或 `model` 维度统计消耗 |
| `search_work_logs` | 全文检索提示词、工作摘要与变更文件 |
| `get_org_tree` | 查询企业组织架构与部门树 |

### MCP 客户端接入示例（Streamable HTTP）

```json
{
  "mcpServers": {
    "agentflow": {
      "url": "https://flow.joyangs.cn/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_PERSONAL_MR_PAT_OR_ADMIN_KEY>"
      }
    }
  }
}
```

---

## 隐私与安全

- **按项目自主授权**：未授权的项目默认不会上传，可在原生弹窗或桌面端随时开启或忽略（`~/.model-reporter/policy.json`）。
- **本地敏感信息脱敏**：[`agent-flow-plugin/internal/redact`](./agent-flow-plugin/internal/redact) 在事件入队前自动脱敏 API Key、Bearer Token、PEM 私钥与自定义词库。
- **漏洞反馈**：请阅读 [`SECURITY.md`](./SECURITY.md)，并通过 GitHub Security Advisories 私密提交安全问题。

---

## 多语言支持

AgentFlow 全链路支持 **English (`en`)** 与 **简体中文 (`zh-CN`)**：

- **自动语言检测**：桌面端与 CLI 自动识别操作系统区域设置（macOS `AppleLanguages`、Windows Win32 区域、Linux `LC_*` / `LANG`）；Web 端与服务端根据 `navigator.languages`、`Accept-Language`、`?lang=` 与 `X-AgentFlow-Lang` 本地化响应。
- **手动切换**：Web 端右上角与桌面端 **设置（Settings）** 支持一键切换 `EN` / `中文`，亦可通过 `MODEL_REPORTER_LANG` 或 `agent-flow init --lang <auto|en|zh-CN>` 指定。
- **子项目文档**：
  - 客户端与适配器：[`agent-flow-plugin/README.md`](./agent-flow-plugin/README.md) | [`agent-flow-plugin/README.zh-CN.md`](./agent-flow-plugin/README.zh-CN.md)
  - 协作服务端：[`progress-dashboard-server/README.en.md`](./progress-dashboard-server/README.en.md) | [`progress-dashboard-server/README.md`](./progress-dashboard-server/README.md)

---

## 目录结构

```text
AgentFlow/
├── README.md                         # 英文文档（默认）
├── README.zh-CN.md                   # 简体中文文档
├── CONTRIBUTING.md                   # 贡献指南与架构原则
├── SECURITY.md                       # 安全策略与隐私边界说明
├── CODE_OF_CONDUCT.md                # 行为准则 (Contributor Covenant v2.1)
├── LICENSE                           # Apache License 2.0
├── agent-flow-plugin/                # 项目一：Go 桌面客户端、本地引擎与智能体适配器
│   ├── cmd/
│   │   ├── agent-flow/               # CLI + 桌面服务入口
│   │   └── agent-flow-gui/           # Windows/桌面独立 GUI 入口
│   ├── internal/                     # config, gui, installer, parser, policy, redact, remote, sync, tray, uploader
│   ├── macos/                        # macOS 原生 Cocoa + WKWebView 菜单栏应用 (AgentFlow.app)
│   ├── adapters/                     # 5 大智能体原生插件包与配置模板
│   └── scripts/build-all.sh          # 跨平台交叉编译脚本
└── progress-dashboard-server/        # 项目二：团队协作服务端与 MCP Server
    ├── src/                          # config, db (node:sqlite), api, mcp, mcp-stdio, server
    ├── public/                       # 原生 HTML5/CSS3/ES6/SVG 首页与协作工作台前端
    ├── scripts/seed-demo.js          # 演示数据写入脚本
    └── test/                         # 自动化测试 (db / api / mcp / rbac / relay)
```

---

## 本地开发与测试

```bash
# 1. Go 客户端与本地引擎测试
cd agent-flow-plugin
go vet ./...
go test -v ./...

# 2. 协作服务端、REST API 与 MCP 测试
cd ../progress-dashboard-server
npm test
```

---

## 参与贡献

欢迎提交 Issue 或 Pull Request！在开始前请先阅读：

- [贡献指南 (`CONTRIBUTING.md`)](./CONTRIBUTING.md)
- [行为准则 (`CODE_OF_CONDUCT.md`)](./CODE_OF_CONDUCT.md)
- [安全策略 (`SECURITY.md`)](./SECURITY.md)

---

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源协议发布。
