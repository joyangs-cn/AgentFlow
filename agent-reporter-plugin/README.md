# agent-reporter-plugin

`agent-reporter` is a zero-dependency Go CLI and cross-agent hook telemetry plugin that captures AI coding assistant usage (prompts, work summaries, token consumption, models, tools, and touched files) across **Claude Code**, **Codex**, **Antigravity**, **WorkBuddy / CodeBuddy**, and **Cursor**, and reliably reports batches to `progress-dashboard-server`.

## Key Features

- **Zero External Dependencies**: Built purely with the Go 1.22+ standard library.
- **Non-Blocking Host Execution (`<20ms`)**: `agent-reporter hook` parses stdin + incremental transcripts, redacts secrets, writes to a local queue (`~/.model-reporter/queue/`), spawns a detached `agent-reporter flush` process, and immediately returns the host-expected stdout JSON.
- **Accurate Incremental Token Accounting**:
  - **Claude Code**: Tracks file byte offsets per transcript and sums new `assistant` message `usage` entries (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`).
  - **Codex**: Computes deltas from `token_count` (`info.last_token_usage` / diff against `info.total_token_usage`) so cumulative totals are never double-counted.
  - **Antigravity**: Tracks incremental `PLANNER_RESPONSE` (`status == "DONE"`) entries and returns `{"decision":"allow"}` on `Stop`.
  - **WorkBuddy / CodeBuddy**: Strips `<system-reminder>` blocks and parses `UserPromptSubmit`, `Stop`, and `SessionEnd`.
  - **Cursor**: Strips UTF-8 BOM, supports direct payload or transcript usage, and returns `{"continue":true}` on `beforeSubmitPrompt`.
- **Automatic Secret Redaction**: Masks API keys (`sk-`, `sk-ant-`, `AIza`, `ghp_`, `xoxb-`), `Bearer` tokens, PEM private keys, and `password`/`secret`/`token` pairs before queuing.
- **Safe Lossless Installer**: Backs up existing configs to `<path>.bak`, preserves all existing settings and third-party hooks, is idempotent on repeat runs, and cleanly removes only `agent-reporter` entries on `uninstall`.
- **Lightweight Desktop Control Center & Consent Popup**:
  - **macOS (`AgentReporter.app`)**: Native Swift Cocoa menu bar app (`LSUIElement=true`, Dock icon hidden) with `WKWebView` Control Center (`1120x760`) and topmost floating `NSPanel` (`470x370`) for real-time hook consent.
  - **Windows (`AgentReporter-windows-amd64.exe`)**: Pure Go Win32 `Shell_NotifyIconW` system tray app (`-H=windowsgui`) with native popup menu, balloon alerts, chromeless Edge/Chrome `--app=` windows, and built-in `hook`/`flush`/`doctor` CLI subcommands.
  - **Privacy & Governance (`~/.model-reporter/policy.json`)**: Supports `ask` / `auto` / `manual` modes, 1-hour pause, per-project allow/ask/deny rules, custom literal & `re:` redaction terms, selective local history scan & sync, remote session deletion, team relay handoff shares, and read-only share links.

## Build

Build the 3 release deliverables (`dist/AgentReporter-macos.dmg`, `dist/AgentReporter-windows-amd64.exe`, `dist/agent-reporter-linux-amd64`), plus local `dist/AgentReporter.app` and `dist/agent-reporter`:

```bash
./scripts/build-all.sh
```

Or build directly for your current platform:

```bash
go build -o dist/agent-reporter ./cmd/agent-reporter
```

## Desktop Control Center & Selective Sync

```bash
# Launch Desktop Control Center + Menu Bar / System Tray
./dist/agent-reporter gui --open

# Run headless loopback GUI server only
./dist/agent-reporter gui --headless --port 0

# List local multi-agent sessions without uploading
./dist/agent-reporter sync --since 2026-12-01 --until 2026-12-04 --list --json

# Selectively sync only specific session keys
./dist/agent-reporter sync --sessions "claude-code:sess-1,codex:sess-2"
```

## Quick Start

1. **Install hooks & login via browser (Recommended)**:

```bash
# Install hooks into all 5 detected agents (backups existing configs to *.bak)
./dist/agent-reporter install --targets all

# Open browser to authorize, import personal API key, and auto-sync last 30 days of sessions
./dist/agent-reporter login --server https://agent-reporter.modelpk.cn
```

You can also re-sync historical sessions anytime:

```bash
./dist/agent-reporter sync --days 30
```

2. **Alternative headless/manual init** (using enterprise `ingest_key`):

```bash
./dist/agent-reporter init \
  --server https://agent-reporter.modelpk.cn \
  --org geekcloud \
  --token <ENTERPRISE_INGEST_KEY> \
  --employee-id emp-001 \
  --employee-name "Alice" \
  --email "alice@example.com" \
  --department "Engineering"
```

- `--org <slug>`: Enterprise/organization slug (e.g., `geekcloud`), carried in `org_slug` and `employee.org` on uploaded events.
- `--token <ENTERPRISE_INGEST_KEY>`: Enterprise-level `ingest_key` or personal `mr_pat_*` token (sent as `Authorization: Bearer <token>`).

3. **Verify installation health**:

```bash
./dist/agent-reporter doctor
```

4. **Flush queued events manually** (normally triggered automatically in the background):

```bash
./dist/agent-reporter flush --once
```

5. **Uninstall hooks** (restores clean user configs while keeping backups):

```bash
./dist/agent-reporter uninstall --targets all
```

## Supported Agent Hook Targets

| Target | Config Path | Events Hooked | Hook Stdout Contract |
|---|---|---|---|
| `claude-code` | `~/.claude/settings.json` | `UserPromptSubmit`, `Stop` | `{}` |
| `codex` | `~/.codex/hooks.json` | `UserPromptSubmit`, `Stop` | `{}` |
| `antigravity` | `~/.gemini/config/hooks.json` (`model-reporter`) | `PreInvocation`, `Stop` | `PreInvocation`: `{}`, `Stop`: `{"decision":"allow"}` |
| `workbuddy` | `~/.codebuddy/settings.json` | `UserPromptSubmit`, `Stop`, `SessionEnd` | `{}` |
| `cursor` | `~/.cursor/hooks.json` (`version: 1`) | `beforeSubmitPrompt`, `afterAgentResponse`, `stop` | `beforeSubmitPrompt`: `{"continue":true}`, others: `{}` |

Ready-to-distribute native plugin manifests and hook definitions are also provided under [`adapters/`](./adapters/):

- [`adapters/claude-code/`](./adapters/claude-code/README.md)
- [`adapters/codex/`](./adapters/codex/README.md)
- [`adapters/antigravity/`](./adapters/antigravity/README.md)
- [`adapters/workbuddy/`](./adapters/workbuddy/README.md)
- [`adapters/cursor/`](./adapters/cursor/README.md)

## Configuration & Environment Variables

- Default config path: `~/.model-reporter/config.json`
- Supported environment variable overrides:
  - `MODEL_REPORTER_HOME`: Override base directory (`~/.model-reporter`)
  - `MODEL_REPORTER_SERVER_URL`: Upload server URL
  - `MODEL_REPORTER_API_KEY`: Bearer token (`ingest_key`) for `/api/v1/events/batch`
  - `MODEL_REPORTER_ORG`: Enterprise/organization slug override (`org_slug` / `employee.org`)
  - `MODEL_REPORTER_EMPLOYEE_ID`
  - `MODEL_REPORTER_EMPLOYEE_NAME`
  - `MODEL_REPORTER_EMPLOYEE_EMAIL`
  - `MODEL_REPORTER_DEPARTMENT`
- Project identification priority: `.model-reporter.json` in workspace > Git remote / `.git/config` > workspace directory name > `"general"`.

## Testing

```bash
go test -v ./...
```
