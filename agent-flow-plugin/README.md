# agent-flow-plugin

**English** | [简体中文](./README.zh-CN.md)

`agent-flow` is a zero-dependency Go CLI and cross-agent context collaboration & sharing desktop client that organizes AI coding workflows (prompts, work summaries, deliverables, token usage, and touched files) across **Claude Code**, **Codex**, **Antigravity**, **WorkBuddy / CodeBuddy**, and **Cursor**, enabling one-click read-only share links and cross-role AI handoffs via `progress-dashboard-server`.

## Key Features

- **Zero External Dependencies**: Built purely with the Go 1.22+ standard library.
- **Non-Blocking Host Execution (`<20ms`)**: `agent-flow hook` parses stdin + incremental transcripts, redacts secrets, writes to a local queue (`~/.model-reporter/queue/`), spawns a detached `agent-flow flush` process, and immediately returns the host-expected stdout JSON.
- **Accurate Incremental Token Accounting**:
  - **Claude Code**: Tracks file byte offsets per transcript and sums new `assistant` message `usage` entries (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`).
  - **Codex**: Computes deltas from `token_count` (`info.last_token_usage` / diff against `info.total_token_usage`) so cumulative totals are never double-counted.
  - **Antigravity**: Tracks incremental `PLANNER_RESPONSE` (`status == "DONE"`) entries and returns `{"decision":"allow"}` on `Stop`.
  - **WorkBuddy / CodeBuddy**: Strips `<system-reminder>` blocks and parses `UserPromptSubmit`, `Stop`, and `SessionEnd`.
  - **Cursor**: Strips UTF-8 BOM, supports direct payload or transcript usage, and returns `{"continue":true}` on `beforeSubmitPrompt`.
- **Automatic Secret Redaction**: Masks API keys (`sk-`, `sk-ant-`, `AIza`, `ghp_`, `xoxb-`), `Bearer` tokens, PEM private keys, and `password`/`secret`/`token` pairs before queuing.
- **Safe Lossless Installer**: Backs up existing configs to `<path>.bak`, preserves all existing settings and third-party hooks, is idempotent on repeat runs, and cleanly removes only `agent-flow` entries on `uninstall`.
- **Lightweight Desktop Control Center & Consent Popup**:
  - **macOS (`AgentFlow.app`)**: Native Swift Cocoa menu bar app (`LSUIElement=true`, Dock icon hidden) with `WKWebView` Control Center (`1120x760`) and topmost floating `NSPanel` (`470x370`) for real-time hook consent.
  - **Windows (`AgentFlow-windows-amd64.exe`)**: Pure Go Win32 `Shell_NotifyIconW` system tray app (`-H=windowsgui`) with native popup menu, balloon alerts, chromeless Edge/Chrome `--app=` windows, and built-in `hook`/`flush`/`doctor` CLI subcommands.
  - **Privacy & Governance (`~/.model-reporter/policy.json`)**: Supports `ask` / `auto` / `manual` modes, 1-hour pause, per-project allow/ask/deny rules, custom literal & `re:` redaction terms, selective local history scan & sync, remote session deletion, team relay handoff shares, and read-only share links.
- **Bilingual Desktop & CLI (`zh-CN` / `en`)**: Automatically detects PC OS locale across macOS, Windows, and Linux, adapts the Desktop WebView automatically, and provides a manual language switcher in Settings and the Sidebar.

## Build

Build the 3 release deliverables (`dist/AgentFlow-macos.dmg`, `dist/AgentFlow-windows-amd64.exe`, `dist/agent-flow-linux-amd64`), plus local `dist/AgentFlow.app` and `dist/agent-flow`:

```bash
./scripts/build-all.sh
```

Or build directly for your current platform:

```bash
go build -o dist/agent-flow ./cmd/agent-flow
```

## Desktop Control Center & Selective Sync

```bash
# Launch Desktop Control Center + Menu Bar / System Tray
./dist/agent-flow gui --open

# Run headless loopback GUI server only
./dist/agent-flow gui --headless --port 0

# List local multi-agent sessions without uploading
./dist/agent-flow sync --since 2026-12-01 --until 2026-12-04 --list --json

# Selectively sync only specific session keys
./dist/agent-flow sync --sessions "claude-code:sess-1,codex:sess-2"
```

## Quick Start

1. **Install hooks & login via browser (Recommended)**:

```bash
# Install hooks into all 5 detected agents (backups existing configs to *.bak)
./dist/agent-flow install --targets all

# Open browser to authorize, import personal API key, and auto-sync last 30 days of sessions
./dist/agent-flow login --server https://agent-reporter.modelpk.cn
```

You can also re-sync historical sessions anytime:

```bash
./dist/agent-flow sync --days 30
```

2. **Alternative headless/manual init** (using enterprise `ingest_key`):

```bash
./dist/agent-flow init \
  --server https://agent-reporter.modelpk.cn \
  --org geekcloud \
  --token <ENTERPRISE_INGEST_KEY> \
  --employee-id emp-001 \
  --employee-name "Alice" \
  --email "alice@example.com" \
  --department "Engineering" \
  --lang auto
```

- `--org <slug>`: Enterprise/organization slug (e.g., `geekcloud`), carried in `org_slug` and `employee.org` on uploaded events.
- `--token <ENTERPRISE_INGEST_KEY>`: Enterprise-level `ingest_key` or personal `mr_pat_*` token (sent as `Authorization: Bearer <token>`).
- `--lang <auto|zh-CN|en>`: Language preference saved to `~/.model-reporter/config.json` (`auto` by default).

3. **Verify installation health**:

```bash
./dist/agent-flow doctor
```

4. **Flush queued events manually** (normally triggered automatically in the background):

```bash
./dist/agent-flow flush --once
```

5. **Uninstall hooks** (restores clean user configs while keeping backups):

```bash
./dist/agent-flow uninstall --targets all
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

- Default config path: `~/.model-reporter/config.json` (supports `"language": "auto" | "zh-CN" | "en"`).
- Supported environment variable overrides:
  - `MODEL_REPORTER_HOME`: Override base directory (`~/.model-reporter`)
  - `MODEL_REPORTER_SERVER_URL`: Upload server URL
  - `MODEL_REPORTER_API_KEY`: Bearer token (`ingest_key`) for `/api/v1/events/batch`
  - `MODEL_REPORTER_ORG`: Enterprise/organization slug override (`org_slug` / `employee.org`)
  - `MODEL_REPORTER_EMPLOYEE_ID`
  - `MODEL_REPORTER_EMPLOYEE_NAME`
  - `MODEL_REPORTER_EMPLOYEE_EMAIL`
  - `MODEL_REPORTER_DEPARTMENT`
  - `MODEL_REPORTER_LANG`: Language override (`auto` | `zh-CN` | `en`)
- Project identification priority: `.model-reporter.json` in workspace > Git remote / `.git/config` > workspace directory name > `"general"`.

### Language & Localization

- **Supported Locales**: `zh-CN` (Simplified Chinese) and `en` (English). Defaults to `auto`.
- **Automatic PC OS Detection**: When set to `auto`, `agent-flow` resolves the host OS language automatically via `AppleLanguages` on macOS, the Win32 user locale on Windows, and `LC_*` / `LANG` / `/etc/locale.conf` on Linux.
- **Desktop WebView & Manual Switcher**: The Desktop Control Center and consent popup WebView adapt automatically to the active language and offer a manual language switcher in **Settings** and the **Sidebar**.
- **Explicit Configuration**: Set `MODEL_REPORTER_LANG` (`auto` | `zh-CN` | `en`), configure `"language"` in `~/.model-reporter/config.json`, or run `agent-flow init --lang <auto|zh-CN|en>`.

## Testing

```bash
go test -v ./...
```
