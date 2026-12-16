# AgentFlow

[![CI](https://github.com/yueying0083/AgentFlow/actions/workflows/ci.yml/badge.svg)](https://github.com/yueying0083/AgentFlow/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Go](https://img.shields.io/badge/Go-1.22+-00ADD8?logo=go&logoColor=white)](https://go.dev/)
[![Node.js](https://img.shields.io/badge/Node.js-22+-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Dependencies-Zero-brightgreen)](#system-architecture)
[![MCP](https://img.shields.io/badge/MCP-Streamable_HTTP_%26_Stdio-7c3aed)](#mcp-collaboration--query-tools)

**English** | [简体中文](./README.md)

<p align="center">
  <img src="./docs/assets/agentflow-banner.png" alt="AgentFlow — Zero-Dependency AI Coding Context Collaboration Platform" width="100%" />
</p>

**AgentFlow** is a zero-external-dependency, team-wide AI context collaboration and sharing platform across 5 major AI coding agents. It consists of a desktop client and local engine [`agent-flow-plugin`](./agent-flow-plugin/README.md) (pure Go standard library) and a team collaboration server [`progress-dashboard-server`](./progress-dashboard-server/README.en.md) (Node.js 22 + built-in `node:sqlite`), supporting **Claude Code**, **Codex**, **Antigravity**, **WorkBuddy / CodeBuddy**, and **Cursor**—built around login-free read-only share links, cross-role AI handoffs, and per-project privacy boundaries under user control.

## System Architecture

```text
+-------------------------------------------------------------------+
|  AI Coding Agents                                                 |
|  Claude Code | Codex | Antigravity | WorkBuddy | Cursor           |
+-----------------------------+-------------------------------------+
                              | stdin JSON + transcript JSONL
                              v
+-------------------------------------------------------------------+
|  agent-flow-plugin (Go 1.22+, zero dependencies, <20ms non-blocking)|
|  Per-project consent -> local redaction & parsing -> ~/.model-reporter/queue/ |
|                              | detached background flush          |
+-----------------------------+-------------------------------------+
                              | POST /api/v1/events/batch
                              v
+-------------------------------------------------------------------+
|  progress-dashboard-server (Node.js 22 + node:sqlite WAL, zero deps)|
|  - REST API & Team Collaboration Workspace (http://127.0.0.1:8787)|
|  - Collaboration & Sharing MCP Server: Streamable HTTP (/mcp) & Stdio |
+-------------------------------------------------------------------+
```

## Directory Structure

```text
AgentFlow/
├── README.md
├── README.en.md
├── .gitignore
├── agent-flow-plugin/              # Project 1: Go desktop client, local engine & native agent adapters
│   ├── cmd/
│   │   ├── agent-flow/             # CLI + desktop server entrypoint (gui/hook/sync/flush/init/install/doctor)
│   │   └── agent-flow-gui/         # Standalone Windows/desktop GUI entrypoint (-H=windowsgui)
│   ├── internal/
│   │   ├── autostart/              # macOS LaunchAgent / Windows HKCU Run / Linux .desktop
│   │   ├── config/                 # ~/.model-reporter/config.json & environment variable loader
│   │   ├── gui/                    # Loopback HTTP+SSE server, embedded Web UI, native consent dialog fallback
│   │   ├── installer/              # Lossless config merger, uninstaller & diagnostics for 5 agents
│   │   ├── model/                  # Unified event model
│   │   ├── parser/                 # Incremental stdin & transcript parsers for 5 agents
│   │   ├── policy/                 # ~/.model-reporter/policy.json policy engine & pending review queue
│   │   ├── project/                # Project detection (.model-reporter.json > git > directory name)
│   │   ├── queue/                  # Local file queue & cross-platform file locking
│   │   ├── redact/                 # Secret/Token/PEM/custom-term redaction
│   │   ├── remote/                 # REST client for server sessions, team relay handoffs & read-only links
│   │   ├── state/                  # Transcript byte-offset & Codex incremental cursor persistence
│   │   ├── sync/                   # 5-agent local history scanner, redaction preview & selective session sync
│   │   ├── tray/                   # macOS menu bar agent & Windows Win32 system tray
│   │   └── uploader/               # Batch event sync client
│   ├── macos/                      # Native macOS Cocoa + WKWebView menu bar app (AgentFlow.app)
│   ├── adapters/                   # Ready-to-distribute native plugin bundles & hook templates for 5 agents
│   └── scripts/build-all.sh        # Cross-platform build script (including windows-gui & AgentFlow.app)
└── progress-dashboard-server/      # Project 2: Team collaboration server & MCP Server
    ├── src/                        # config, db (node:sqlite), api, mcp, mcp-stdio, server
    ├── public/                     # Vanilla HTML5/CSS3/ES6/SVG landing page & collaboration workspace UI
    ├── scripts/seed-demo.js        # Demo data seeder script
    └── test/                       # Automated tests for db / api / mcp
```

## Quick Start

### 1. Start the Server & Demo Workspace

Requires **Node.js >= 22.0.0** (no `npm install` needed):

```bash
cd progress-dashboard-server

# Optional: seed demo data covering all 5 agents, multiple projects, and R&D / Product / Ops roles
npm run seed

# Start HTTP collaboration workspace + REST API + Streamable HTTP MCP (default http://127.0.0.1:8787)
npm start
```

Open `http://127.0.0.1:8787` in your browser to view the landing page and team workspace.

### 2. Build & Install the Client

Requires **Go >= 1.22** (no external dependencies):

```bash
cd agent-flow-plugin

# Cross-compile darwin/arm64, darwin/amd64, linux/amd64, windows/amd64 and host binary
./scripts/build-all.sh

# Initialize employee, enterprise, and server config (defaults to https://agent-reporter.modelpk.cn)
# --org is the enterprise slug (e.g., geekcloud); --token is the enterprise ingest_key viewed/rotated in Org Management
./dist/agent-flow init \
  --server https://agent-reporter.modelpk.cn \
  --org geekcloud \
  --token <ENTERPRISE_INGEST_KEY> \
  --employee-id emp-001 \
  --employee-name "Zhang Wei" \
  --email "zhangwei@example.com" \
  --department "Platform Engineering"

# Preview and losslessly integrate detected local agents (original configs backed up as *.bak)
./dist/agent-flow install --targets all --dry-run
./dist/agent-flow install --targets all

# Check configuration status and queue health (displays org=... when --org is configured)
./dist/agent-flow doctor

# Launch Desktop Collaboration Center & tray icon (per-project consent dialog, local session curation, read-only links & team handoffs)
./dist/agent-flow gui --open
```

> For desktop architecture and API contracts, see [`docs/DESKTOP_FRONTEND_PLAN.md`](./docs/DESKTOP_FRONTEND_PLAN.md).
> Supported environment variable overrides include `MODEL_REPORTER_ORG` (enterprise `org_slug`), `MODEL_REPORTER_API_KEY` (enterprise `ingest_key`), `MODEL_REPORTER_SERVER_URL`, `MODEL_REPORTER_EMPLOYEE_ID`, `MODEL_REPORTER_LANG`, etc. See [`agent-flow-plugin/README.md`](./agent-flow-plugin/README.md) for details.

## Supported 5 AI Coding Agents

| Agent | Target ID | Hook Config File | Hook Events | Stdout Contract |
|---|---|---|---|---|
| **Claude Code** | `claude-code` | `~/.claude/settings.json` | `UserPromptSubmit`, `Stop` | `{}` |
| **Codex** | `codex` | `~/.codex/hooks.json` | `UserPromptSubmit`, `Stop` | `{}` |
| **Antigravity** | `antigravity` | `~/.gemini/config/hooks.json` (`model-reporter`) | `PreInvocation`, `Stop` | `PreInvocation`: `{}`, `Stop`: `{"decision":"allow"}` |
| **WorkBuddy / CodeBuddy** | `workbuddy` | `~/.codebuddy/settings.json` | `UserPromptSubmit`, `Stop`, `SessionEnd` | `{}` |
| **Cursor** | `cursor` | `~/.cursor/hooks.json` | `beforeSubmitPrompt`, `afterAgentResponse`, `stop` | `beforeSubmitPrompt`: `{"continue":true}`, others: `{}` |

See [`agent-flow-plugin/adapters/`](./agent-flow-plugin/adapters/) for native plugin manifests and manual distribution guides.

## MCP Collaboration & Query Tools

`progress-dashboard-server` provides both **Streamable HTTP (`POST /mcp`)** and **Stdio (`src/mcp-stdio.js`)** MCP transports for cross-role session handoffs and team queries:

1. `get_team_overview(days?)` — Team overview and daily trends
2. `list_projects(days?)` — Project progress summaries, active contributors, and token usage
3. `get_project_progress(project, days?, limit?)` — Project milestone summaries, member contributions, touched files, and timeline
4. `list_employees(days?, department?)` — Active member list with optional department filtering
5. `get_employee_activity(employee, days?, limit?)` — Recent activity and project involvement for an employee
6. `get_token_usage(days?, group_by?)` — Token consumption grouped by `day | employee | project | agent | model`
7. `search_work_logs(query?, project?, employee?, agent?, days?, limit?)` — Full-text work log search

## Multi-Language Support

AgentFlow natively supports both **Simplified Chinese (`zh-CN`)** and **English (`en`)**:

- **Automatic Language Detection**:
  - **PC Desktop & CLI**: Automatically detects OS locale and environment settings (`AppleLanguages` on macOS, Win32 user locale on Windows, `LC_*` / `LANG` / `/etc/locale.conf` on Linux), and the Desktop WebView adapts automatically.
  - **Web Workspace & Server**: Automatically detects browser language preferences (`navigator.languages` / `localStorage`), while backend REST APIs honor `Accept-Language`, `?lang=`, and `X-AgentFlow-Lang` for localized responses.
- **Manual Switching & Configuration**:
  - Switch between `EN` and `中文` anytime via the top-right Web UI toggle or inside Desktop **Settings** / Sidebar.
  - Override language explicitly via `MODEL_REPORTER_LANG` (`auto` | `zh-CN` | `en`), `"language"` in `~/.model-reporter/config.json`, or `agent-flow init --lang <auto|zh-CN|en>`.
- **Bilingual Documentation**:
  - Repository Root: [`README.en.md`](./README.en.md) | [`README.md`](./README.md)
  - Client & Adapters: [`agent-flow-plugin/README.md`](./agent-flow-plugin/README.md) | [`agent-flow-plugin/README.zh-CN.md`](./agent-flow-plugin/README.zh-CN.md)
  - Collaboration Server: [`progress-dashboard-server/README.en.md`](./progress-dashboard-server/README.en.md) | [`progress-dashboard-server/README.md`](./progress-dashboard-server/README.md)

## Run Full Test Suite

```bash
# Project 1: Go client and local engine tests
cd agent-flow-plugin && go test -v ./...

# Project 2: Server and MCP tests
cd progress-dashboard-server && npm test
```

## Contributing

Contributions are welcome! Before submitting a PR, please check:

- [Contributing Guide (`CONTRIBUTING.md`)](./CONTRIBUTING.md)
- [Security Policy (`SECURITY.md`)](./SECURITY.md)
- [Code of Conduct (`CODE_OF_CONDUCT.md`)](./CODE_OF_CONDUCT.md)

## License

This project is licensed under the [Apache License 2.0](./LICENSE).
