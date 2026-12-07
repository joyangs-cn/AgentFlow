# ModelReporter Desktop Frontend Architecture & Implementation Plan

## 1. Overview

ModelReporter Desktop Frontend adds a lightweight, cross-platform (macOS + Windows, with Linux fallback) local control center and real-time consent popup on top of `agent-reporter`.

### Design Goals
- **Zero Electron / Zero External Runtime Bloat**:
  - Go local loopback HTTP + SSE server (`internal/gui`) serves an embedded vanilla HTML/CSS/JS SPA (`internal/gui/web` via `go:embed`), requiring no Node.js runtime or external CDN assets on user machines.
  - **macOS**: Native Swift Cocoa + `WKWebView` menu bar app (`AgentReporter.app`, `LSUIElement = true` so no Dock icon clutters the desktop) with monochrome template menu bar icon, floating topmost `NSPanel` (`470x370`) for consent popups, and `1120x760` Control Center window.
  - **Windows**: Pure Go (`CGO_ENABLED=0`) `agent-reporter-gui.exe` (`-H=windowsgui` subsystem, no console flash) using Win32 `Shell_NotifyIconW` system tray icon, native Win32 popup menu, balloon notifications, and Microsoft Edge/Chrome `--app=` chromeless floating/main windows.
- **CLI Backward Compatibility**:
  - When `policy.json` has `frontend_enabled: false` (or does not exist), `agent-reporter hook` preserves pure CLI automatic upload behavior.
  - Launching the desktop frontend initializes `policy.json` with `frontend_enabled: true`, `upload_mode: "ask"`, and `default_allow_project_box: true`.
- **Privacy-First Synchronization**:
  - Every hook event is evaluated against local policy (`session_decisions` -> `paused_until` -> `upload_mode` -> `project_rules`).
  - Unrecognized projects in `ask` mode hold events in a pending queue and trigger an instant native floating consent popup (`?view=consent&session_key=...`) displaying the AI tool badge, project folder path, redacted prompt preview, and default-checked project trust checkbox (`allow-project-checkbox`).
  - Manual backfill (`#sync`) scans all 5 agents (`claude-code`, `codex`, `antigravity`, `workbuddy`, `cursor`) locally without uploading anything until the user inspects redacted turns and explicitly checks sessions to sync.

---

## 2. Package & File Architecture

```text
agent-reporter-plugin/
├── cmd/
│   ├── agent-reporter/          # Unified CLI + `gui` subcommand (headless or tray)
│   └── agent-reporter-gui/      # Windows GUI / Desktop launcher entrypoint (-H=windowsgui)
├── internal/
│   ├── redact/                  # Text() + TextWithTerms() literal & re: regex redaction
│   ├── policy/                  # policy.json rules, pause state, pending hook staging & resolution
│   ├── sync/                    # Multi-agent local session scanner, previewer, selective sync
│   ├── remote/                  # HTTP client for /api/v1/sessions*, /api/v1/shares*, /api/auth/me
│   ├── autostart/               # darwin LaunchAgent plist, windows HKCU Run, linux .desktop
│   ├── tray/                    # Cross-platform tray controller (Win32 / macOS / fallback)
│   └── gui/
│       ├── server.go            # Loopback HTTP + SSE server, auth middleware, API handlers
│       ├── notify.go            # Native toast/popup dispatch & tray state sync
│       ├── prompt_dialog.go     # Consent popup coordinator & pending resolution helpers
│       └── web/
│           ├── index.html       # Embedded SPA shell (Consent Popup + 5-tab Control Center)
│           ├── styles.css       # Light, crisp desktop design tokens & layout
│           └── app.js           # Zero-dependency SPA controller, SSE client, state management
└── macos/
    ├── AgentReporterTray.swift  # NSStatusBar + WKWebView main window + floating NSPanel + SSE
    ├── Info.plist               # LSUIElement=true, cn.modelpk.agent-reporter
    └── build-macos-app.sh       # Builds & ad-hoc signs dist/AgentReporter.app & .zip
```

---

## 3. Local Security Model

Because the local GUI server exposes local transcripts, redaction rules, and cloud credentials on loopback:
1. **Loopback Only**: Binds strictly to `127.0.0.1:<ephemeral-or-configured-port>`.
2. **Per-Launch CSPRNG Token**: Generates a 256-bit random token stored in `~/.model-reporter/gui.json` (`0600` permissions) with PID and URL.
3. **Authentication Handshake**:
   - Browser/WebView entry accepts `?token=<local_token>`, sets an `HttpOnly; SameSite=Strict; Path=/` cookie (`mr_local_token`), and validates either the cookie or `X-Local-Token` header on all `/api/local/*` requests.
   - `EventSource` (`/api/local/events`) accepts either the cookie or `?token=<local_token>`.
4. **Origin / Host Guard**: Rejects non-loopback `Host` headers and cross-site `Origin` headers to prevent DNS rebinding or CSRF from arbitrary browser tabs.

---

## 4. Local GUI HTTP & SSE API Contract

### 4.1 Real-Time SSE Stream (`GET /api/local/events`)
Emits JSON payloads for:
- `state_changed`: `{ queue_count, pending_count, upload_mode, paused, connected, autostart }` — emitted whenever queue, policy, config, or pending state changes.
- `consent_requested`: `{ session_key, agent_type, title, project_name, workspace_path, first_prompt }` — triggers native floating consent popup or refreshes pending list.
- `consent_resolved`: `{ session_key, allow_session, project_decision }` — closes/dismisses consent popup for that session and refreshes UI.
- `auth_login_done`: `{ success, server_url, org, employee, error }` — notifies `#settings` & `#overview` when browser OAuth/CLI-auth polling finishes.
- `open_window`: `{ tab }` — brings main Control Center window to front and switches to the specified tab (`overview`, `sync`, `remote`, `privacy`, `settings`).

### 4.2 Status & Policy Endpoints
| Method & Path | Request / Query | Response Payload |
|---|---|---|
| `GET /api/local/status` | — | `{ connected, server_url, org, employee, queue_count, pending_count, policy, hook_targets, autostart, os, auth_me }` |
| `GET /api/local/policy` | — | Full `policy.Policy` JSON (`frontend_enabled`, `upload_mode`, `default_allow_project_box`, `paused_until`, `auto_start`, `custom_redact_terms`, `project_rules`, `session_decisions`) |
| `PUT /api/local/policy` | Partial/full policy JSON (`upload_mode`, `default_allow_project_box`, `custom_redact_terms`, etc.) | `{ ok: true, policy }` |
| `POST /api/local/policy/pause` | `{ minutes }` (e.g. `60`) | `{ ok: true, policy }` |
| `POST /api/local/policy/resume` | `{}` | `{ ok: true, policy }` |
| `POST /api/local/policy/project-rule` | `{ path, project_key, project_name, decision }` (`allow` \| `ask` \| `deny`) | `{ ok: true, policy }` |
| `DELETE /api/local/policy/project-rule` | `{ path, project_key }` (or query `?path=&project_key=`) | `{ ok: true, policy }` |

### 4.3 Pending Hook Consent Endpoints
| Method & Path | Request / Query | Response Payload |
|---|---|---|
| `GET /api/local/pending` | — | `{ pending: PendingSession[] }` |
| `GET /api/local/pending/detail` | `?session_key=...` | `{ session: PendingSession, policy }` |
| `POST /api/local/pending/resolve` | `{ session_key, allow_session, project_decision }` | `{ ok: true, enqueued_count, pending_count, policy }` |

#### Consent Popup Decision Matrix (`POST /api/local/pending/resolve`)
- **同步此会话** (checkbox checked): `allow_session: true, project_decision: "allow"` -> enqueues held events, marks session allowed, creates `allow` project rule.
- **同步此会话** (checkbox unchecked): `allow_session: true, project_decision: ""` -> enqueues held events and allows this session only.
- **本次不同步**: `allow_session: false, project_decision: ""` -> discards pending events for this session without blocking the project.
- **此项目一律忽略**: `allow_session: false, project_decision: "deny"` -> discards pending events and adds a `deny` project rule.
- **稍后决定**: No API call; keeps `PendingSession` staged and closes/hides the floating window via `window.close()`.

### 4.4 Local Scan, Selective Sync, Queue & Redaction Endpoints
| Method & Path | Request / Query | Response Payload |
|---|---|---|
| `POST /api/local/sync/scan` | `{ days, start_date, end_date, targets, query, project }` | `ScanResult` (`{ start_date, end_date, days, total, by_agent, projects, sessions }`) |
| `POST /api/local/sync/preview` | `{ session_key, custom_terms? }` | `LocalSessionPreview` (`{ session, turns }`) |
| `POST /api/local/sync/run` | `{ session_keys, flush }` | `SyncSummary` (`{ scanned_sessions, parsed_events, enqueued_events, flushed_events, ... }`) |
| `POST /api/local/queue/flush` | `{}` | `{ ok: true, flushed, remaining }` |
| `POST /api/local/queue/clear` | `{}` | `{ ok: true, cleared }` |
| `POST /api/local/redact/preview` | `{ text, custom_terms }` | `{ redacted_text }` |

### 4.5 Remote Sessions, Team Relay Shares & Public Share Links (Proxied to Server)
| Method & Path | Request / Query | Response Payload |
|---|---|---|
| `GET /api/local/remote/sessions` | `?days=&start_date=&end_date=&agent=&project=&q=&limit=` | `{ days, start_date, end_date, total, sessions }` |
| `GET /api/local/remote/sessions/detail` | `?session_id=...` | `{ session, events, total_events, files_touched, shares, share_links }` |
| `DELETE /api/local/remote/sessions` | `?session_id=...` | `{ ok, session_id, deleted_events, revoked_shares, revoked_links }` |
| `POST /api/local/remote/sessions/batch-delete` | `{ session_ids }` | `{ ok, deleted_sessions, deleted_events, results }` |
| `GET /api/local/remote/colleagues` | — | `{ enterprise, departments, users }` |
| `GET /api/local/remote/shares` | `?box=received\|sent&stage=&project=&q=&unacknowledged_only=` | `{ box, total, received_count, unacknowledged_count, sent_count, shares }` |
| `GET /api/local/remote/shares/detail` | `?share_id=...` | Share detail object (incl. `mcp_prompt`, `events`, `receipts`) |
| `POST /api/local/remote/shares` | `{ session_id, title, stage, handoff_note, user_ids, department_ids, parent_share_id }` | `{ ok: true, share }` |
| `DELETE /api/local/remote/shares` | `?share_id=...` | `{ ok: true }` |
| `POST /api/local/remote/shares/ack` | `{ share_id, memory_note, linked_session_id }` | `{ ok: true, ... }` |
| `GET /api/local/remote/share-links` | `?session_id=...` | `{ links }` (or `{ share_links }`) |
| `POST /api/local/remote/share-links` | `{ session_id, title, note, expires_in_hours }` | `{ ok: true, link }` |
| `DELETE /api/local/remote/share-links` | `?id=...` | `{ ok: true }` |

### 4.6 Auth, Hooks & System Endpoints
| Method & Path | Request / Query | Response Payload |
|---|---|---|
| `POST /api/local/auth/login/start` | `{ server_url }` | `{ started: true, server_url }` (completes asynchronously via SSE `auth_login_done`) |
| `POST /api/local/auth/config` | `{ server_url, api_key, org, employee }` | `{ ok: true, config, connected }` |
| `POST /api/local/hooks/install` | `{ targets }` | `{ ok: true, results, hook_targets }` |
| `POST /api/local/hooks/uninstall` | `{ targets }` | `{ ok: true, results, hook_targets }` |
| `POST /api/local/autostart` | `{ enabled }` | `{ ok: true, autostart }` |

---

## 5. UI Views & Interaction Flow (`internal/gui/web/`)

1. **Consent Popup Mode (`?view=consent&session_key=...`)**
   - Sized cleanly for `470x370` floating windows (`overflow: hidden` outer frame, scrollable prompt snippet box).
   - Displays AI tool badge (`Claude Code`, `Codex`, `Antigravity`, `WorkBuddy`, `Cursor`), project folder name & full workspace path, and redacted `first_prompt`.
   - Default-checked `#allow-project-checkbox` controlled by `policy.default_allow_project_box !== false`.
   - Four explicit buttons: `同步此会话`, `本次不同步`, `此项目一律忽略`, `稍后决定`.

2. **Control Center (5 Tabs)**
   - **`#overview`**: Connection & identity summary, Upload Mode segmented selector (`ask`/`auto`/`manual`), 1-hour pause/resume toggle, pending hook consent cards (each with its own default-checked trust checkbox), 7-day local multi-agent stats, and local upload queue flush/clear actions.
   - **`#sync`**: Date presets (`今天`, `近3天`, `近7天`, `近14天`, `近30天`, `近90天`) + custom `start_date`/`end_date` + `[重新扫描]`; Agent filter pills with live counts; Project & Sync Status filters + keyword search; bulk selection helpers (`[全选当前列表]`, `[仅勾选未同步/有更新]`, `[清空勾选]`); per-row `[预览脱敏对话]` slide-over drawer; sticky bottom bar `[同步已勾选会话 (N)]` uploading exclusively checked `session_keys`.
   - **`#remote`**: 3 sub-tabs (`云端会话列表`, `收到的协作分享`, `我发出的分享与外链`); date/agent/project/search filters; multi-select + `[批量删除所选]`; per-row detail drawer; 2-tab Share Modal (Team Handoff Relay + Read-Only External Link `24h/7d/30d/永久`); Delete confirmation modal explaining cloud event + share/link revocation.
   - **`#privacy`**: Upload mode & default checkbox toggle; Project Folder `allow`/`ask`/`deny` rule manager (inline update, add, delete); Custom Redact Terms editor (literal & `re:` patterns) + Live Redaction Tester.
   - **`#settings`**: 1-click browser login + manual config form; 5-agent Hook visual installer/uninstaller with config paths & status; OS-aware tray & autostart toggle.
