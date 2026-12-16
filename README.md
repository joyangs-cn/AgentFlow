<div align="center">

<img src="./docs/assets/agentflow-banner.png" alt="AgentFlow — Zero-Dependency AI Coding Context Collaboration Platform" width="100%" />

# AgentFlow

**Zero-dependency AI coding context sharing & team relay platform across 5 major AI coding agents.**

[![CI](https://github.com/joyangs-cn/AgentFlow/actions/workflows/ci.yml/badge.svg)](https://github.com/joyangs-cn/AgentFlow/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/joyangs-cn/AgentFlow?color=06b6d4)](https://github.com/joyangs-cn/AgentFlow/releases)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Go](https://img.shields.io/badge/Go-1.22+-00ADD8?logo=go&logoColor=white)](https://go.dev/)
[![Node.js](https://img.shields.io/badge/Node.js-22+-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Dependencies-Zero-brightgreen)](#system-architecture)
[![MCP](https://img.shields.io/badge/MCP-Streamable_HTTP_%26_Stdio-7c3aed)](#mcp-server)

**English** | [简体中文](./README.zh-CN.md) · [Live Demo](https://flow.joyangs.cn) · [Quick Start](#quick-start) · [MCP Server](#mcp-server) · [Contributing](./CONTRIBUTING.md)

</div>

---

## Why AgentFlow?

AI coding sessions contain rich architectural decisions, debugging trails, and implementation context—yet they stay trapped inside individual terminals. Copying massive transcripts manually breaks momentum, while SaaS trackers often demand invasive cloud dependencies or expose sensitive local secrets.

**AgentFlow** bridges this gap with a clean, self-hosted, **zero-external-dependency** architecture:

- **Cross-Agent & Cross-Role Handoffs** — Seamlessly hand off full conversation context, deliverable artifacts, and memory briefs across PM, Design, Engineering, and QA—whether teammates use **Claude Code**, **Codex**, **Antigravity**, **WorkBuddy / CodeBuddy**, or **Cursor**.
- **Login-Free Read-Only Share Links** — Generate scoped, revocable, expiring public URLs for sessions, projects, or multi-session bundles without requiring recipients to sign in.
- **Privacy-First by Default** — No project is synced until you authorize it (`~/.model-reporter/policy.json`). API keys, tokens, PEM blocks, and custom sensitive terms are redacted locally before leaving your machine.
- **Zero External Dependencies** — The local desktop client & engine (`agent-flow-plugin`) compiles purely with the **Go 1.22+ standard library**; the collaboration server (`progress-dashboard-server`) runs on **Node.js >= 22** with built-in **`node:sqlite`**—no `npm install` or external database required.

---

## Key Features

- **5 Native AI Coding Agent Integrations**: Non-blocking hooks (`<20ms`) and incremental transcript parsers with lossless config merging and automatic `*.bak` backups.
- **Desktop Collaboration Center & System Tray**: Native macOS menu bar app (`AgentFlow.app` via Cocoa + WKWebView) and Windows/Linux tray + loopback WebView (`agent-flow gui --open`) for per-project consent popups, local session curation, redaction preview, and team relay.
- **Cross-Role AI Relay & Deliverable Artifacts**: Share sessions directly to teammates or downstream roles, attach deliverable artifacts, track relay states (`pending` → `acknowledged` → `handed_off`), and continue work inside another AI agent via MCP.
- **4-Tier RBAC & Multi-Tenant Workspaces**: Supports Super Admin, Org Admin, Department Lead, and Member roles with enterprise isolation, personal PATs (`mr_pat_`), and enterprise ingest keys.
- **Native Bilingual Experience (`en` / `zh-CN`)**: Automatic OS locale and browser language detection with instant UI switching across Desktop, Web Workspace, CLI, and REST/MCP responses.

---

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

---

## Supported 5 AI Coding Agents

| Agent | Target ID | Hook Config File | Hook Events | Stdout Contract |
|---|---|---|---|---|
| **Claude Code** | `claude-code` | `~/.claude/settings.json` | `UserPromptSubmit`, `Stop` | `{}` |
| **Codex** | `codex` | `~/.codex/hooks.json` | `UserPromptSubmit`, `Stop` | `{}` |
| **Antigravity** | `antigravity` | `~/.gemini/config/hooks.json` (`model-reporter`) | `PreInvocation`, `Stop` | `PreInvocation`: `{}`, `Stop`: `{"decision":"allow"}` |
| **WorkBuddy / CodeBuddy** | `workbuddy` | `~/.codebuddy/settings.json` | `UserPromptSubmit`, `Stop`, `SessionEnd` | `{}` |
| **Cursor** | `cursor` | `~/.cursor/hooks.json` | `beforeSubmitPrompt`, `afterAgentResponse`, `stop` | `beforeSubmitPrompt`: `{"continue":true}`, others: `{}` |

See [`agent-flow-plugin/adapters/`](./agent-flow-plugin/adapters/) for distributable native plugin packages and manual configuration templates.

---

## Quick Start

### 1. Start the Collaboration Server

#### Option A: Run Directly with Node.js >= 22.0.0 (no `npm install` needed)

```bash
cd progress-dashboard-server

# Optional: seed realistic demo data covering all 5 agents and multiple roles
npm run seed

# Start Web Workspace + REST API + Streamable HTTP MCP (default http://127.0.0.1:8787)
npm start
```

#### Option B: Run with Docker Compose

```bash
cd progress-dashboard-server
cp .env.example .env
docker compose up -d
```

Open `http://127.0.0.1:8787` in your browser (or visit the live deployment at [https://flow.joyangs.cn](https://flow.joyangs.cn)).

### 2. Build & Install the Local Client

Requires **Go >= 1.22** (no external dependencies):

```bash
cd agent-flow-plugin

# Cross-compile darwin/arm64, darwin/amd64, linux/amd64, windows/amd64 and host binary
./scripts/build-all.sh

# Initialize user, organization, and server config (or use browser login via Desktop GUI)
# --org is your organization slug; --token is the enterprise ingest_key from Org Management
./dist/agent-flow init \
  --server https://flow.joyangs.cn \
  --org acme \
  --token <ENTERPRISE_INGEST_KEY> \
  --employee-id emp-001 \
  --employee-name "Alex Chen" \
  --email "alex@example.com" \
  --department "Platform Engineering"

# Preview and losslessly integrate detected local AI coding agents (backups saved as *.bak)
./dist/agent-flow install --targets all --dry-run
./dist/agent-flow install --targets all

# Verify hook health and local upload queue
./dist/agent-flow doctor

# Launch Desktop Collaboration Center & system tray icon
./dist/agent-flow gui --open
```

> For desktop architecture and API contracts, see [`docs/DESKTOP_FRONTEND_PLAN.md`](./docs/DESKTOP_FRONTEND_PLAN.md).  
> Environment overrides (`MODEL_REPORTER_ORG`, `MODEL_REPORTER_API_KEY`, `MODEL_REPORTER_SERVER_URL`, `MODEL_REPORTER_EMPLOYEE_ID`, `MODEL_REPORTER_LANG`, etc.) are documented in [`agent-flow-plugin/README.md`](./agent-flow-plugin/README.md).

---

## MCP Server

`progress-dashboard-server` exposes **13 MCP tools** over both **Streamable HTTP (`POST /mcp`)** and **Stdio (`src/mcp-stdio.js`)** so AI coding agents can query team context and execute cross-role session handoffs directly.

### Session Sharing & Cross-Role Relay (5 Tools)

| Tool | Description |
|---|---|
| `list_shared_sessions` | List sessions shared with you or created by you, with relay status filters |
| `get_shared_session` | Read full shared conversation turns, memory brief, and attached artifacts |
| `acknowledge_shared_session` | Acknowledge a received handoff or update relay status (`acknowledged` / `ignored`) |
| `share_session` | Share a session or subtree downstream to a teammate or role with handoff notes |
| `get_shared_artifact` | Fetch deliverable artifact metadata or text preview from a shared session |

### Team Analytics & Project Progress (8 Tools)

| Tool | Description |
|---|---|
| `get_team_overview` | Team-wide activity summary and daily trends |
| `list_projects` | Active projects, contributor counts, and token usage |
| `get_project_progress` | Milestone summaries, member contributions, touched files, and timeline |
| `list_employees` | Active members with optional department filtering |
| `get_employee_activity` | Recent work logs and project involvement for a specific member |
| `get_token_usage` | Token consumption grouped by `day`, `employee`, `project`, `agent`, or `model` |
| `search_work_logs` | Full-text search across prompts, summaries, and files |
| `get_org_tree` | Organization hierarchy and department structure |

### Example MCP Client Config (Streamable HTTP)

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

## Privacy & Security

- **Per-Project Consent Gate**: Unrecognized projects pause locally until explicitly approved or ignored via the native consent popup or Desktop UI (`~/.model-reporter/policy.json`).
- **Local Redaction**: [`agent-flow-plugin/internal/redact`](./agent-flow-plugin/internal/redact) scrubs API keys, Bearer tokens, PEM private keys, and custom sensitive terms before payloads ever hit the queue.
- **Vulnerability Reporting**: Please review [`SECURITY.md`](./SECURITY.md) and report security issues privately via GitHub Security Advisories.

---

## Multi-Language Support

AgentFlow natively supports **English (`en`)** and **Simplified Chinese (`zh-CN`)**:

- **Automatic Detection**: Desktop & CLI inspect OS locale (`AppleLanguages`, Win32 user locale, `LC_*` / `LANG`), while the Web UI & API inspect `navigator.languages`, `Accept-Language`, `?lang=`, and `X-AgentFlow-Lang`.
- **Manual Override**: Switch between `EN` and `中文` in the Web header or Desktop **Settings**, or configure `MODEL_REPORTER_LANG` / `agent-flow init --lang <auto|en|zh-CN>`.
- **Subproject Documentation**:
  - Client & Adapters: [`agent-flow-plugin/README.md`](./agent-flow-plugin/README.md) | [`agent-flow-plugin/README.zh-CN.md`](./agent-flow-plugin/README.zh-CN.md)
  - Collaboration Server: [`progress-dashboard-server/README.en.md`](./progress-dashboard-server/README.en.md) | [`progress-dashboard-server/README.md`](./progress-dashboard-server/README.md)

---

## Project Structure

```text
AgentFlow/
├── README.md                         # English documentation (default)
├── README.zh-CN.md                   # Simplified Chinese documentation
├── CONTRIBUTING.md                   # Contribution guide & architecture principles
├── SECURITY.md                       # Security policy & privacy boundaries
├── CODE_OF_CONDUCT.md                # Contributor Covenant v2.1
├── LICENSE                           # Apache License 2.0
├── agent-flow-plugin/                # Project 1: Go desktop client, local engine & adapters
│   ├── cmd/
│   │   ├── agent-flow/               # CLI & desktop service entrypoint
│   │   └── agent-flow-gui/           # Standalone Windows/desktop GUI entrypoint
│   ├── internal/                     # config, gui, installer, parser, policy, redact, remote, sync, tray, uploader
│   ├── macos/                        # Native macOS Cocoa + WKWebView menu bar app (AgentFlow.app)
│   ├── adapters/                     # Native plugin bundles & hook templates for 5 agents
│   └── scripts/build-all.sh          # Cross-platform build script
└── progress-dashboard-server/        # Project 2: Team collaboration server & MCP Server
    ├── src/                          # config, db (node:sqlite), api, mcp, mcp-stdio, server
    ├── public/                       # Vanilla HTML5/CSS3/ES6/SVG landing page & workspace UI
    ├── scripts/seed-demo.js          # Demo dataset seeder
    └── test/                         # Automated tests (db / api / mcp / rbac / relay)
```

---

## Development & Testing

```bash
# 1. Go client & local engine tests
cd agent-flow-plugin
go vet ./...
go test -v ./...

# 2. Collaboration server, REST API & MCP tests
cd ../progress-dashboard-server
npm test
```

---

## Contributing

Contributions are welcome! Before opening a Pull Request, please read:

- [Contributing Guide (`CONTRIBUTING.md`)](./CONTRIBUTING.md)
- [Code of Conduct (`CODE_OF_CONDUCT.md`)](./CODE_OF_CONDUCT.md)
- [Security Policy (`SECURITY.md`)](./SECURITY.md)

---

## License

Licensed under the [Apache License 2.0](./LICENSE).
