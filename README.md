# AgentReporter

**AgentReporter** 是一个零外部依赖、跨 5 大 AI 编程智能体的团队级 AI 效能与项目进度采集分析系统。它由客户端采集插件 [`agent-reporter-plugin`](./agent-reporter-plugin/README.md)（纯 Go 标准库）与服务端进度看板 [`progress-dashboard-server`](./progress-dashboard-server/README.md)（Node.js 22 + 内置 `node:sqlite`）组成，支持 **Claude Code**、**Codex**、**Antigravity**、**WorkBuddy / CodeBuddy** 与 **Cursor**。

## 系统架构

```text
+-------------------------------------------------------------------+
|  AI Coding Agents                                                 |
|  Claude Code | Codex | Antigravity | WorkBuddy | Cursor           |
+-----------------------------+-------------------------------------+
                              | stdin JSON + transcript JSONL
                              v
+-------------------------------------------------------------------+
|  agent-reporter-plugin (Go 1.22+, 零外部依赖, <20ms 非阻塞)        |
|  hook -> 脱敏 & 增量 token 解析 -> ~/.model-reporter/queue/        |
|                              | 后台分离进程 flush                  |
+-----------------------------+-------------------------------------+
                              | POST /api/v1/events/batch
                              v
+-------------------------------------------------------------------+
|  progress-dashboard-server (Node.js 22 + node:sqlite WAL, 零依赖) |
|  - REST API & Web 看板 (http://127.0.0.1:8787)                     |
|  - 管理员 MCP Server: Streamable HTTP (/mcp) & Stdio (mcp-stdio.js) |
+-------------------------------------------------------------------+
```

## 目录结构

```text
ModelReporter/
├── README.md
├── .gitignore
├── agent-reporter-plugin/          # 项目一：Go 采集插件、桌面端控制台与原生智能体适配器
│   ├── cmd/
│   │   ├── agent-reporter/         # CLI + 桌面服务入口 (gui/hook/sync/flush/init/install/doctor)
│   │   └── agent-reporter-gui/     # Windows/桌面独立 GUI 入口 (-H=windowsgui)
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
│   │   └── uploader/               # 批量事件上报客户端
│   ├── macos/                      # macOS 原生 Cocoa + WKWebView 菜单栏应用 (AgentReporter.app)
│   ├── adapters/                   # 5 大智能体可直接分发的原生插件包与配置模板
│   └── scripts/build-all.sh        # 跨平台交叉编译脚本 (含 windows-gui 与 AgentReporter.app)
└── progress-dashboard-server/      # 项目二：进度看板服务端与管理员 MCP Server
    ├── src/                        # config, db (node:sqlite), api, mcp, mcp-stdio, server
    ├── public/                     # 原生 HTML5/CSS3/ES6/SVG 管理看板前端
    ├── scripts/seed-demo.js        # 演示数据写入脚本
    └── test/                       # db / api / mcp 自动化测试
```

## 快速开始

### 1. 启动服务端与演示看板

需要 **Node.js >= 22.0.0**（无需 `npm install`）：

```bash
cd progress-dashboard-server

# 可选：写入覆盖 5 大智能体、多项目、研发/产品/运营角色的演示数据
npm run seed

# 启动 HTTP 看板 + REST API + Streamable HTTP MCP (默认 http://127.0.0.1:8787)
npm start
```

打开浏览器访问 `http://127.0.0.1:8787` 查看管理看板，点击右上角 **“MCP 接入指引”** 可直接复制各智能体客户端的 MCP 配置。

### 2. 构建并安装采集插件

需要 **Go >= 1.22**（无需额外依赖）：

```bash
cd agent-reporter-plugin

# 交叉编译 darwin/arm64, darwin/amd64, linux/amd64, windows/amd64 及当前主机二进制
./scripts/build-all.sh

# 初始化员工、所属企业与服务端配置（默认即指向 https://agent-reporter.modelpk.cn）
# 其中 --org 为企业标识（如 geekcloud），--token 为管理员在看板“组织架构”中查看/轮换的企业级 ingest_key
./dist/agent-reporter init \
  --server https://agent-reporter.modelpk.cn \
  --org geekcloud \
  --token <ENTERPRISE_INGEST_KEY> \
  --employee-id emp-001 \
  --employee-name "张伟" \
  --email "zhangwei@example.com" \
  --department "平台研发部"

# 预览并无损注入 Hook 到本机已安装的智能体（自动备份原配置为 *.bak）
./dist/agent-reporter install --targets all --dry-run
./dist/agent-reporter install --targets all

# 检查配置状态与队列健康（若已配置 --org 将同时展示 org=...）
./dist/agent-reporter doctor

# 启动桌面端控制中心与托盘常驻（支持实时 Hook 同步确认弹窗、按会话选择同步、云端会话管理与分享）
./dist/agent-reporter gui --open
```

> 桌面端架构与 API 契约详见 [`docs/DESKTOP_FRONTEND_PLAN.md`](./docs/DESKTOP_FRONTEND_PLAN.md)。
> 环境变量覆盖支持：`MODEL_REPORTER_ORG`（企业标识 `org_slug`）、`MODEL_REPORTER_API_KEY`（企业级 `ingest_key`）、`MODEL_REPORTER_SERVER_URL`、`MODEL_REPORTER_EMPLOYEE_ID` 等，详见 [`agent-reporter-plugin/README.md`](./agent-reporter-plugin/README.md)。

## 支持的 5 大智能体

| 智能体 | 目标标识 | Hook 配置文件 | Hook 事件 | Stdout 契约 |
|---|---|---|---|---|
| **Claude Code** | `claude-code` | `~/.claude/settings.json` | `UserPromptSubmit`, `Stop` | `{}` |
| **Codex** | `codex` | `~/.codex/hooks.json` | `UserPromptSubmit`, `Stop` | `{}` |
| **Antigravity** | `antigravity` | `~/.gemini/config/hooks.json` (`model-reporter`) | `PreInvocation`, `Stop` | `PreInvocation`: `{}`, `Stop`: `{"decision":"allow"}` |
| **WorkBuddy / CodeBuddy** | `workbuddy` | `~/.codebuddy/settings.json` | `UserPromptSubmit`, `Stop`, `SessionEnd` | `{}` |
| **Cursor** | `cursor` | `~/.cursor/hooks.json` | `beforeSubmitPrompt`, `afterAgentResponse`, `stop` | `beforeSubmitPrompt`: `{"continue":true}`, 其余: `{}` |

原生插件包清单及手动分发说明见 [`agent-reporter-plugin/adapters/`](./agent-reporter-plugin/adapters/)。

## 管理员 MCP 查询能力

`progress-dashboard-server` 同时提供 **Streamable HTTP (`POST /mcp`)** 与 **Stdio (`src/mcp-stdio.js`)** 两种 MCP 接入方式，暴露以下 7 个管理查询工具：

1. `get_team_overview(days?)` — 团队总览与每日趋势
2. `list_projects(days?)` — 各项目进度摘要、活跃人数与 Token 消耗
3. `get_project_progress(project, days?, limit?)` — 某项目的推进阶段总结、成员分工、涉及文件与时间线
4. `list_employees(days?, department?)` — 员工活跃列表与部门筛选
5. `get_employee_activity(employee, days?, limit?)` — 查询某位员工近期工作动态与参与项目
6. `get_token_usage(days?, group_by?)` — 按 `day | employee | project | agent | model` 维度统计消耗
7. `search_work_logs(query?, project?, employee?, agent?, days?, limit?)` — 全文检索工作日志

## 运行全量测试

```bash
# 项目一：Go 插件测试
cd agent-reporter-plugin && go test -v ./...

# 项目二：服务端与 MCP 测试
cd progress-dashboard-server && npm test
```
