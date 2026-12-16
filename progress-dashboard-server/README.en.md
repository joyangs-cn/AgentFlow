# AgentFlow Collaboration Server

**English** | [简体中文](./README.md)

Team-wide AI coding session collaboration and sharing server for AgentFlow: integrates SQLite event storage, REST APIs, a static collaboration workspace (`public/`), and an MCP Server supporting both Streamable HTTP and Stdio.

- **Runtime**: Node.js >= 22.0.0 (ESM + built-in `node:sqlite` `DatabaseSync` in WAL mode)
- **Zero External Dependencies**: Ready to run out of the box without `npm install`

## Quick Start

```bash
# 1. Seed demo data (covering all 5 agents, multiple projects, and R&D / Product / Ops roles)
npm run seed

# 2. Start HTTP + MCP server (default http://127.0.0.1:8787)
npm start

# 3. Run the full automated test suite
npm test
```

> Note: All scripts in `package.json` pass `--no-warnings` so experimental `node:sqlite` warnings do not clutter terminal output or corrupt the `stdout` JSON-RPC stream of `mcp-stdio.js`.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8787` | HTTP server listening port |
| `HOST` | `127.0.0.1` | HTTP server listening address |
| `DB_PATH` | `./data/model-reporter.db` | SQLite database file path (supports `:memory:`) |
| `AUTH_ENABLED` | `true` | Enables admin login authentication (enabled by default; set to `false` to disable) |
| `ADMIN_USERNAME` | `admin` | Default administrator username auto-initialized on first boot |
| `ADMIN_PASSWORD` | `admin123` | Default administrator password auto-initialized on first boot (prompts password change after login if not explicitly configured) |
| `SESSION_TTL_HOURS` | `168` | Login session lifetime in hours (default 7 days) |
| `INGEST_API_KEY` | empty (unauthenticated) | Optional; when set, `POST /api/v1/events*` requires `Authorization: Bearer <key>` |
| `ADMIN_API_KEY` | empty (unauthenticated) | Optional; when set, allows accessing `/api/v1/*` and `/mcp` via `Authorization: Bearer <key>` |

Additional option for `src/mcp-stdio.js`:
- `SERVER_URL` (or `MODEL_REPORTER_SERVER_URL`): Queries a remote server over REST API when set; connects directly to local `DB_PATH` when unset.

## Multi-Language Support (i18n)

- **Web UI Auto-Detection & Manual Toggle**: The static collaboration workspace and landing page in `public/` automatically detect the browser language (`navigator.languages`) to select `zh-CN` or `en`, and provide an `EN` / `中文` toggle in the top-right header with user preference persisted in `localStorage`.
- **Backend API Localization**: Server-side error and status messages support both `zh-CN` and `en`, resolved per request in priority order from the `?lang=` query parameter, `X-AgentFlow-Lang` header, and `Accept-Language` header.

## REST API Summary

- `GET /api/health`: Health check returning `{ status, version, db_events, auth_required, ingest_auth_required, admin_auth_required, login_required }`
- `GET /api/auth/me`: Returns current login status, role permissions (`permissions` / `scope_label`), and enterprise/department membership
- `POST /api/auth/login` / `POST /api/auth/logout` / `POST /api/auth/password`: Sign in (issues `HttpOnly` cookie), sign out, and change password (includes 429 rate limiting on failed logins)
- `POST /api/auth/token/rotate`: Generates or rotates a personal MCP token (`mr_pat_*`) for the signed-in account
- `POST /api/v1/events` / `POST /api/v1/events/batch`: Idempotent event ingestion (supports enterprise `mr_ing_*` keys for automatic tenant attribution, or global `INGEST_API_KEY` + `org_slug` / employee lookup), returning `{ accepted, deduplicated }`
- `GET /api/v1/dashboard/overview?days=7&enterprise_id=`: Team/scope overview, daily trends, and agent/model breakdown
- `GET /api/v1/projects?days=7&enterprise_id=`: Project progress list
- `GET /api/v1/projects/:projectKey/timeline?days=7&limit=50&enterprise_id=`: Detailed project timeline, contributors, and modified files list
- `GET /api/v1/employees?days=7&department=&enterprise_id=`: Active employee list with department filtering
- `GET /api/v1/employees/:employeeId/activity?days=7&limit=50&enterprise_id=`: Individual employee activity timeline
- `GET /api/v1/tokens/usage?days=7&group_by=day&enterprise_id=`: Token usage grouped by `day | employee | project | agent | model`
- `GET /api/v1/events/search?q=&project=&employee=&agent=&days=7&limit=50&enterprise_id=`: Work log search
- `GET /api/v1/enterprises` / `POST /api/v1/enterprises` / `POST /api/v1/enterprises/:id/rotate-ingest-key`: Multi-enterprise management and enterprise ingest key rotation
- `GET /api/v1/org/tree?enterprise_id=` / `POST|PATCH|DELETE /api/v1/org/departments*`: Hierarchical org tree queries and department management (with cycle-prevention validation)
- `GET|POST|PATCH|DELETE /api/v1/org/users*`: Member accounts and 4-tier RBAC roles (`super_admin | org_admin | dept_admin | employee`) management
- `GET /api/v1/sessions` / `GET|DELETE /api/v1/sessions/:sessionId` / `POST /api/v1/sessions/batch-delete`: Cloud session listing, detail inspection, and single/batch permanent deletion (revokes associated shares and public links)
- `GET /api/v1/shares/colleagues` / `GET|POST /api/v1/shares` / `GET|PATCH|DELETE /api/v1/shares/:shareId` / `POST /api/v1/shares/:shareId/ack`: Team relay handoff shares, acknowledgment, and MCP handoff prompts
- `GET|POST /api/v1/shares/links` / `DELETE /api/v1/shares/links/:linkId` / `GET /api/public/shares/:token`: Read-only share link creation, revocation, and login-free public viewing (`/?public_share=<token>`)
- `GET /api/v1/mcp/config`: Returns copy-ready MCP configuration templates for all 5 client agents

## Admin MCP Server

Compatible with MCP `2025-03-26` and `2024-11-05`. Supports `ADMIN_API_KEY` (platform super admin), personal `mr_pat_*` tokens (scoped by caller's 4-tier RBAC permissions), or login Session Cookie, exposing the following 8 query tools:

1. `get_team_overview(days?)`
2. `list_projects(days?)`
3. `get_project_progress(project, days?, limit?)`
4. `list_employees(days?, department?)`
5. `get_employee_activity(employee, days?, limit?)`
6. `get_token_usage(days?, group_by?)`
7. `search_work_logs(query?, project?, employee?, agent?, days?, limit?)`
8. `get_org_tree(enterprise_id?)`

### Connection Modes

1. **Streamable HTTP**: `http://127.0.0.1:8787/mcp` (`POST /mcp`)
2. **Stdio Direct Local Connection**:
   ```json
   {
     "command": "node",
     "args": ["--no-warnings", "/abs/path/to/progress-dashboard-server/src/mcp-stdio.js"],
     "env": {
       "DB_PATH": "/abs/path/to/progress-dashboard-server/data/model-reporter.db"
     }
   }
   ```
3. **Stdio Remote Proxy Mode**: Set `SERVER_URL=http://127.0.0.1:8787` in `env` (and optionally `ADMIN_API_KEY` if authentication is enabled).
