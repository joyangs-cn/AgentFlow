# AgentFlow Collaboration Server

[English](./README.en.md) | **简体中文**

AgentFlow 团队级 AI 编程会话协作与分享服务端：集成 SQLite 事件存储、REST API、静态协作空间（`public/`）以及支持 Streamable HTTP 与 Stdio 的 MCP Server。

- **运行环境**：Node.js >= 22.0.0（ESM + 内置 `node:sqlite` `DatabaseSync` WAL 模式）
- **零外部依赖**：无需 `npm install`，开箱即用

## 快速开始

```bash
# 1. 写入演示数据（覆盖 5 大智能体、多个项目、研发/产品/运营角色）
npm run seed

# 2. 启动 HTTP + MCP 服务端（默认 http://127.0.0.1:8787）
npm start

# 3. 运行全量自动化测试
npm test
```

> 说明：`package.json` 中的脚本均已加上 `--no-warnings`，避免 `node:sqlite` 实验性警告干扰终端输出或污染 `mcp-stdio.js` 的 `stdout` JSON-RPC 通道。

## 环境变量配置

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | HTTP 服务监听端口 |
| `HOST` | `127.0.0.1` | HTTP 服务监听地址 |
| `DB_PATH` | `./data/model-reporter.db` | SQLite 数据库文件路径（支持 `:memory:`） |
| `AUTH_ENABLED` | `true` | 是否开启管理员登录校验（默认开启，设为 `false` 可关闭） |
| `ADMIN_USERNAME` | `admin` | 首次启动自动初始化的管理员用户名 |
| `ADMIN_PASSWORD` | `admin123` | 首次启动自动初始化的管理员密码（未显式设置时登录后会提示改密） |
| `SESSION_TTL_HOURS` | `168` | 登录会话有效期（小时，默认 7 天） |
| `INGEST_API_KEY` | 空（不鉴权） | 可选，开启后 `POST /api/v1/events*` 需携带 `Authorization: Bearer <key>` |
| `ADMIN_API_KEY` | 空（不鉴权） | 可选，开启后支持通过 `Authorization: Bearer <key>` 访问 `/api/v1/*` 与 `/mcp` |

`src/mcp-stdio.js` 额外支持：
- `SERVER_URL`（或 `MODEL_REPORTER_SERVER_URL`）：设置后通过远程 REST API 查询，未设置时直连本地 `DB_PATH`。

## 多语言支持（i18n）

- **Web UI 自动检测与切换**：`public/` 静态协作空间与首页默认根据浏览器 `navigator.languages` 自动匹配 `zh-CN` 或 `en`，并在页面右上角提供 `EN` / `中文` 手动切换按钮，偏好持久化保存在 `localStorage` 中。
- **服务端 API 本地化**：后端错误提示与状态文案支持 `zh-CN` 与 `en`，按 `?lang=` 查询参数、`X-AgentFlow-Lang` 请求头、`Accept-Language` 请求头的优先级自动解析响应语言。

## REST API 一览

- `GET /api/health`：健康检查，返回 `{ status, version, db_events, auth_required, ingest_auth_required, admin_auth_required, login_required }`
- `GET /api/auth/me`：查询当前登录状态、角色权限（`permissions` / `scope_label`）及所属企业与部门信息
- `POST /api/auth/login` / `POST /api/auth/logout` / `POST /api/auth/password`：登录（签发 `HttpOnly` Cookie）、退出与修改密码（含登录失败 429 限流）
- `POST /api/auth/token/rotate`：为当前已登录账号生成或轮换个人 MCP Token（`mr_pat_*`）
- `POST /api/v1/events` / `POST /api/v1/events/batch`：幂等事件入库（支持企业级 `mr_ing_*` 密钥自动归属或全局 `INGEST_API_KEY` + `org_slug` / 员工反查），返回 `{ accepted, deduplicated }`
- `GET /api/v1/dashboard/overview?days=7&enterprise_id=`：团队/权限范围总览、每日趋势、各智能体与模型分布
- `GET /api/v1/projects?days=7&enterprise_id=`：项目进度列表
- `GET /api/v1/projects/:projectKey/timeline?days=7&limit=50&enterprise_id=`：项目详细时间线、贡献者与修改文件清单
- `GET /api/v1/employees?days=7&department=&enterprise_id=`：员工活跃清单与部门筛选
- `GET /api/v1/employees/:employeeId/activity?days=7&limit=50&enterprise_id=`：员工个人工作动态
- `GET /api/v1/tokens/usage?days=7&group_by=day&enterprise_id=`：Token 消耗按 `day | employee | project | agent | model` 分组统计
- `GET /api/v1/events/search?q=&project=&employee=&agent=&days=7&limit=50&enterprise_id=`：工作记录检索
- `GET /api/v1/enterprises` / `POST /api/v1/enterprises` / `POST /api/v1/enterprises/:id/rotate-ingest-key`：多企业管理与企业上报密钥轮换
- `GET /api/v1/org/tree?enterprise_id=` / `POST|PATCH|DELETE /api/v1/org/departments*`：树形组织架构查询与部门管理（支持防成环校验）
- `GET|POST|PATCH|DELETE /api/v1/org/users*`：成员账号与四级角色（`super_admin | org_admin | dept_admin | employee`）管理
- `GET /api/v1/sessions` / `GET|DELETE /api/v1/sessions/:sessionId` / `POST /api/v1/sessions/batch-delete`：云端会话列表、明细查看、单条及批量永久删除（同步撤销关联分享与外链）
- `GET /api/v1/shares/colleagues` / `GET|POST /api/v1/shares` / `GET|PATCH|DELETE /api/v1/shares/:shareId` / `POST /api/v1/shares/:shareId/ack`：团队协作接力分享、确认接收与 MCP 接力提示词
- `GET|POST /api/v1/shares/links` / `DELETE /api/v1/shares/links/:linkId` / `GET /api/public/shares/:token`：只读分享外链生成、撤销与免登录公开只读查看（`/?public_share=<token>`）
- `GET /api/v1/mcp/config`：返回 5 大客户端可直接复制的 MCP 接入配置模板

## 管理员 MCP Server

兼容 MCP `2025-03-26` 与 `2024-11-05`，支持 `ADMIN_API_KEY`（平台超管）、个人 `mr_pat_*` Token（按调用者四级 RBAC 权限范围隔离）或登录 Session Cookie，提供以下 8 个查询工具：

1. `get_team_overview(days?)`
2. `list_projects(days?)`
3. `get_project_progress(project, days?, limit?)`
4. `list_employees(days?, department?)`
5. `get_employee_activity(employee, days?, limit?)`
6. `get_token_usage(days?, group_by?)`
7. `search_work_logs(query?, project?, employee?, agent?, days?, limit?)`
8. `get_org_tree(enterprise_id?)`

### 接入方式

1. **Streamable HTTP**：`http://127.0.0.1:8787/mcp`（`POST /mcp`）
2. **Stdio 本地直连**：
   ```json
   {
     "command": "node",
     "args": ["--no-warnings", "/abs/path/to/progress-dashboard-server/src/mcp-stdio.js"],
     "env": {
       "DB_PATH": "/abs/path/to/progress-dashboard-server/data/model-reporter.db"
     }
   }
   ```
3. **Stdio 远程代理模式**：在 `env` 中设置 `SERVER_URL=http://127.0.0.1:8787`（若开启鉴权可附带 `ADMIN_API_KEY`）。
