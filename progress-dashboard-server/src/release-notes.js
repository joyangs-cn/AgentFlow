import { getCurrentLang } from './i18n.js';

export const RELEASE_NOTES = [
  {
    version: '0.3.0',
    date: '2026-12-21',
    tag: 'v0.3.0',
    summary: '新增一键自动配置 MCP、接力链 DAG/时间线可视化与目标 Agent 一键续跑、SQLite FTS5 全局检索与团队知识库（Team Memory）',
    summary_en:
      'Added automatic one-click MCP setup, Relay Chain DAG/Timeline visualization with one-click Agent resume, and SQLite FTS5 global search + Team Memory',
    highlights: [
      {
        type: 'feat',
        text: '一键自动配置 MCP：桌面端登录后自动扫描 5 大本地 AI 工具（Claude Code / Codex / Antigravity / Cursor / WorkBuddy）并弹窗引导配置，支持设置页一键同步/移除/测通、重登录令牌自动刷新及 agent-flow mcp CLI 子命令',
        text_en:
          'Auto MCP Setup: detects local AI coding tools on launch/post-login with a one-click install modal, Settings sync/uninstall/test controls, automatic token refresh on re-login, and `agent-flow mcp` CLI'
      },
      {
        type: 'feat',
        text: '接力链 DAG / 时间线可视化与一键续跑：服务端补齐真实树深度、并行分支、流转耗时与吸收摘要；桌面端支持图谱/时间线原地切换及点击跳转，并支持携带项目目录与接力提示词一键打开目标 Agent 续跑',
        text_en:
          'Relay Chain DAG/Timeline & One-Click Resume: enriched relay_chain metadata (tree depth, branches, elapsed time, absorption notes) with interactive DAG/Timeline toggle and one-click target Agent launcher'
      },
      {
        type: 'feat',
        text: 'SQLite FTS5 全局检索与团队知识沉淀（Team Memory）：新增 trigram 全文检索（含短词 LIKE 降级）与知识库 CRUD，支持多租户/部门隔离、接力一键沉淀，并新增 global_search / search_team_knowledge / save_knowledge_note 3 个 MCP 工具（共 16 个）',
        text_en:
          'SQLite FTS5 Global Search & Team Memory: added trigram FTS5 indexing with LIKE fallback, Team Memory CRUD with tenant/dept isolation, relay-to-knowledge distillation, and 3 new MCP tools (16 total)'
      }
    ]
  },
  {
    version: '0.2.32',
    date: '2026-12-16',
    tag: 'v0.2.32',
    summary: '新增按 .env 控制的公开体验沙盒自动账号体系、强化 /mcp 鉴权并统一切换默认域名至 flow.joyangs.cn',
    summary_en:
      'Added .env-gated Public Demo Sandbox auto-provisioning, strict /mcp authentication under AUTH_ENABLED=true, and default flow.joyangs.cn endpoints',
    highlights: [
      {
        type: 'feat',
        text: '新增 DEMO_SANDBOX_ENABLED（默认 false）开关与 POST /api/auth/demo 一键体验：开启后自动创建隔离沙盒账号（demo_xxxxxx）并预置中英双语示例会话与接力演练，支持按 TTL 与人数上限自动清理，且与团队生产企业完全隔离',
        text_en:
          'Added DEMO_SANDBOX_ENABLED (default false) and POST /api/auth/demo one-click sandbox provisioning with isolated visitor accounts, localized starter sessions/handoffs, and automatic TTL/cap pruning'
      },
      {
        type: 'fix',
        text: '修复 AUTH_ENABLED=true 且未配置 ADMIN_API_KEY 时 POST /mcp 允许未鉴权访问的安全漏洞，未携带有效 mr_pat_* 或管理员密钥统一返回 401',
        text_en:
          'Fixed /mcp access control when AUTH_ENABLED=true without ADMIN_API_KEY, requiring a valid personal mr_pat_* or admin API key'
      },
      {
        type: 'ux',
        text: '全端默认服务地址与服务端在线升级默认源统一切换为 https://flow.joyangs.cn',
        text_en:
          'Updated default server and remote self-upgrade source URLs across server, web UI, CLI, and desktop clients to https://flow.joyangs.cn'
      }
    ]
  },
  {
    version: '0.2.31',
    date: '2026-12-16',
    tag: 'v0.2.31',
    summary: '优化桌面客户端界面语言切换入口，统一收口至「设置」页面',
    summary_en:
      'Streamlined desktop client language switching by consolidating manual language selection into Settings',
    highlights: [
      {
        type: 'ux',
        text: '桌面客户端移除左侧导航栏底部与登录引导弹窗顶部的快捷语言按钮，统一在「设置 → 界面语言」中切换（支持跟随系统 / 简体中文 / English）并增加保存提示，Web 网页版保持不变',
        text_en:
          'Removed quick language toggle buttons from the desktop sidebar footer and login onboarding header, consolidating manual switching into Settings -> Display Language (Auto / Simplified Chinese / English) with save toast feedback while keeping the Web UI unchanged'
      }
    ]
  },
  {
    version: '0.2.30',
    date: '2026-12-16',
    tag: 'v0.2.30',
    summary: '全端支持中英双语（zh-CN / en）与桌面 OS/浏览器环境自动语言适配',
    summary_en:
      'Full bilingual (zh-CN / en) support with automatic desktop OS and browser locale detection across web, server, client, tray, and docs',
    highlights: [
      {
        type: 'feat',
        text: '自动检测运行环境语言：Web 端基于 URL 参数 / localStorage / navigator.languages，桌面端依次读取 --lang、MODEL_REPORTER_LANG、POSIX 环境变量与 macOS / Windows / Linux 系统语言设置',
        text_en:
          'Automatic locale detection across Web (URL param, localStorage, navigator.languages) and Desktop (--lang, MODEL_REPORTER_LANG, POSIX locale vars, and native macOS / Windows / Linux OS APIs)'
      },
      {
        type: 'feat',
        text: '首页落地页、只读外链分享页、团队工作台、桌面端工作台/悬浮同意窗、系统托盘、macOS 菜单栏与 CLI（支持 --lang）全面提供中英双语实时切换与偏好持久化',
        text_en:
          'Live bilingual switching and preference persistence across Landing Page, Public Share links, Team Workspace, Desktop App & Consent popup, System Tray, macOS menu bar app, and CLI (--lang)'
      },
      {
        type: 'ux',
        text: '服务端 REST / MCP 接口按请求语言返回本地化提示、更新日志与权限范围标签，并补齐中英双语 README 与适配器文档',
        text_en:
          'Server REST & MCP APIs return localized errors, release notes, and RBAC scope labels per request, paired with bilingual READMEs and adapter guides'
      }
    ]
  },
  {
    version: '0.2.29',
    date: '2026-12-15',
    tag: 'v0.2.29',
    summary: '桌面端首次启动即自动连接已检测 AI 工具，并首次自动扫描同步近 30 天全量本地会话',
    summary_en:
      'Auto-connect detected AI coding tools on first launch and auto-scan & sync the last 30 days of local sessions once',
    highlights: [
      {
        type: 'feat',
        text: '桌面端首次启动时自动检测并连接本地已安装的 AI 编程工具（尊重用户手动断开设置），并持久化 InitialConnectDone 状态',
        text_en:
          'Automatically detects and connects locally installed AI coding tools on first desktop launch (respecting manual disconnects) and persists InitialConnectDone'
      },
      {
        type: 'feat',
        text: '新安装完成授权登录或已登录老用户首次升级启动（InitialSyncAt 为空）时，自动并行扫描并脱敏同步近 30 天内所有启用工具的历史会话（仅自动执行一次，遵守拒绝/屏蔽/手动模式策略）',
        text_en:
          'Upon first-time authorization or initial upgrade launch (when InitialSyncAt is empty), automatically scans, redacts, and syncs the last 30 days of sessions across enabled tools once while respecting deny/ignored/manual rules'
      },
      {
        type: 'ux',
        text: '桌面端实时接收 initial_sync_started / initial_sync_done SSE 进度通知，完成后自动弹出提示并刷新会话列表与近 7 天统计',
        text_en:
          'Receives real-time initial_sync_started / initial_sync_done SSE events on desktop, shows a completion toast, and refreshes sessions & 7-day analytics'
      }
    ]
  },
  {
    version: '0.2.28',
    date: '2026-12-15',
    tag: 'v0.2.28',
    summary: '新增 npm run update 一键在线升级服务端与 launcher 零停机 SIGHUP 自动重载能力',
    summary_en:
      'Added one-click server online update (npm run update) and zero-downtime SIGHUP auto-reload via launcher',
    highlights: [
      {
        type: 'feat',
        text: '新增 npm run update（scripts/upgrade-server.js apply）命令，默认优先读取 releases/current 软链实时运行版本并完成检查、热备、升级与客户端下载同步',
        text_en:
          'Added npm run update (scripts/upgrade-server.js apply), reading the active releases/current symlink by default to check, hot-backup, upgrade, and sync client downloads'
      },
      {
        type: 'feat',
        text: 'launcher.js 新增 data/releases/launcher.pid 托管与 SIGHUP 零停机重载，CLI 执行升级或回滚后自动发信号触发重载并轮询 /api/health 校验新版本生效',
        text_en:
          'Added data/releases/launcher.pid management and SIGHUP zero-downtime reload in launcher.js, automatically signaling reload and polling /api/health after CLI upgrade/rollback'
      },
      {
        type: 'fix',
        text: 'server.js 优雅退出前主动关闭空闲 HTTP keep-alive 连接（closeIdleConnections），加速服务端切换与重启响应',
        text_en:
          'Actively closes idle HTTP keep-alive connections (closeIdleConnections) during graceful server shutdown to speed up restarts and cutovers'
      }
    ]
  },
  {
    version: '0.2.27',
    date: '2026-12-15',
    tag: 'v0.2.27',
    summary: '大幅优化全平台本地会话扫描速度，冷扫最高提速 10 倍以上并降低大图/高历史机器卡顿',
    summary_en:
      'Significantly accelerated cross-platform local session scanning (10x+ faster cold scans) and reduced UI lag on large histories',
    highlights: [
      {
        type: 'perf',
        text: 'Antigravity、Codex、Claude Code、WorkBuddy 与 Cursor 改用定向目录发现与流式预过滤解析，跳过无关产物目录及大体积工具输出行',
        text_en:
          'Switched Antigravity, Codex, Claude Code, WorkBuddy, and Cursor scanners to targeted directory discovery and streaming pre-filter parsing, skipping irrelevant artifact dirs and oversized tool outputs'
      },
      {
        type: 'perf',
        text: 'Codex SQLite 历史回填启用按时间窗口过滤、JSON1 字段裁剪投影及百条批处理，显著降低超大数据库查询与反序列化开销',
        text_en:
          'Enabled time-window filtering, JSON1 column projection, and 100-row batching in Codex SQLite backfill to dramatically reduce large-DB query and parsing overhead'
      },
      {
        type: 'perf',
        text: '引入项目识别缓存、脱敏快路径、多 Agent / 多文件并发解析、(mtime, size) 内存缓存、单会话定向预览/同步及 GUI 扫描请求合并（skip app discovery）',
        text_en:
          'Added project-resolution cache, redaction fast path, concurrent multi-agent/file parsing, (mtime, size) in-memory caching, targeted single-session preview/sync, and GUI scan coalescing'
      }
    ]
  },
  {
    version: '0.2.26',
    date: '2026-12-14',
    tag: 'v0.2.26',
    summary: '修复接力产物识别「停止识别」按钮无响应问题并优化本地 Agent 进程树终止机制',
    summary_en:
      'Fixed unresponsive Stop button during relay artifact analysis and improved local agent process-tree termination',
    highlights: [
      {
        type: 'fix',
        text: '修复本地 Agent 执行产物识别或对话时取消任务后子进程持有管道导致卡死的问题，macOS/Linux 使用独立进程组强杀、Windows 使用进程树终止并启用 WaitDelay',
        text_en:
          'Fixed hangs caused by child processes holding stdout/stderr pipes after cancellation by terminating process groups on macOS/Linux and process trees with WaitDelay on Windows'
      },
      {
        type: 'fix',
        text: '修复点击「停止识别」无即时反馈及在途启动请求的竞态问题，支持即时停止 UI 状态与中断目录扫描阶段',
        text_en:
          'Fixed missing immediate UI feedback and in-flight launch races when clicking Stop Analysis, allowing instant cancellation during directory scanning'
      },
      {
        type: 'ux',
        text: '桌面端本地静态资源统一启用 Cache-Control: no-store，避免客户端升级后 WebView 命中旧版脚本缓存',
        text_en:
          'Enforced Cache-Control: no-store on desktop static assets so WebViews never load stale cached scripts after client upgrades'
      }
    ]
  },
  {
    version: '0.2.25',
    date: '2026-12-14',
    tag: 'v0.2.25',
    summary: '桌面端发起接力升级为分步向导（预设阶段文案、手动智能识别产物、组织架构树选人）并修复员工编号复用风险',
    summary_en:
      'Upgraded desktop relay creation to a multi-step wizard (stage presets, on-demand AI artifact discovery, org-tree picker) and fixed employee ID reuse',
    highlights: [
      {
        type: 'feat',
        text: '发起/继续接力重构为 3 步向导（选择只读外链时自动折叠为 2 步）：第一步支持选择接力方式、阶段并自动填入 6 套可修改预设交接文案',
        text_en:
          'Redesigned Create/Continue Relay as a 3-step wizard (2 steps for read-only links): Step 1 selects mode & stage and prefills 6 editable stage handoff templates'
      },
      {
        type: 'feat',
        text: '第二步支持手动点击触发本地 Agent 只读识别本轮交付产物，自动置顶勾选并填充 AI 备注供人工核对后再上传，同时支持拖拽补充与未连接引导',
        text_en:
          'Step 2 adds on-demand read-only local agent discovery for deliverables, pinning and pre-selecting items with AI notes for review before upload alongside drag-and-drop'
      },
      {
        type: 'ux',
        text: '第三步将选人列表升级为按部门层级的组织架构树，支持搜索自动展开、整部门勾选、成员归属提示与最近接力快捷选人',
        text_en:
          'Step 3 upgrades recipient selection to a hierarchical department org tree with search auto-expand, whole-department checkboxes, and recent collaborator shortcuts'
      },
      {
        type: 'fix',
        text: '修复删除员工后新建账号可能复用旧 employee_id 导致历史云端会话串号的问题，启用单调递增编号与唯一性约束',
        text_en:
          'Prevented newly created users from reusing deleted employee_ids (which mixed historical cloud sessions) via monotonic ID generation and uniqueness checks'
      }
    ]
  },
  {
    version: '0.2.24',
    date: '2026-12-14',
    tag: 'v0.2.24',
    summary: '团队流转新增「本地 Agent 分析并自动上传本轮移交产物」开关与未连接引导',
    summary_en:
      'Added local-agent deliverable analysis & auto-upload toggle during team relay plus tool setup guidance',
    highlights: [
      {
        type: 'feat',
        text: '发起/继续团队接力时新增「通过本地 Agent 分析并自动上传本轮产物」开关，默认记忆用户偏好并支持选择本地 AI 工具引擎',
        text_en:
          'Added a persistent toggle to analyze and auto-upload deliverables via a selectable local AI CLI engine when creating or continuing a relay'
      },
      {
        type: 'feat',
        text: '流转创建后以只读模式结合交接阶段、会话摘要与工作区文件识别关键交付产物，严格拦截 .env/私钥等敏感文件后自动上传并实时推送进度（支持后台继续）',
        text_en:
          'Analyzes handoff stage, session context, and workspace files in read-only mode, blocks sensitive files like .env/private keys, and uploads deliverables with live SSE progress'
      },
      {
        type: 'ux',
        text: '本地尚未安装或未连接可用 Agent 工具时内联引导安装、一键连接或前往设置，未登录或过期时复用终端登录引导并支持一键重试',
        text_en:
          'Provides inline installation, one-click connect, and terminal re-login prompts with one-click retry when local CLI tools are missing or expired'
      }
    ]
  },
  {
    version: '0.2.23',
    date: '2026-12-14',
    tag: 'v0.2.23',
    summary: 'AI 助手支持自动识别本地 CLI 未登录/凭证过期并一键拉起本地终端引导登录',
    summary_en:
      'AI Assistant automatically detects unauthenticated/expired local CLIs and launches guided terminal login',
    highlights: [
      {
        type: 'feat',
        text: 'AI 助手对话与日/周报执行失败时自动识别未登录、凭证过期或 401 异常，弹出引导窗口并渲染内联登录卡片',
        text_en:
          'Detects unauthenticated, expired, or 401 failures in AI Assistant chats and reports, opening a guided login modal and inline prompt card'
      },
      {
        type: 'feat',
        text: '支持 macOS Terminal.app、Windows Terminal / cmd 及 Linux 桌面终端一键拉起（自动执行 claude auth login / codex login / agy login / cursor-agent login / codebuddy）',
        text_en:
          'Launches macOS Terminal.app, Windows Terminal / cmd, or Linux desktop terminal with claude auth login / codex login / agy login / cursor-agent login / codebuddy'
      },
      {
        type: 'ux',
        text: '工具栏新增直达「终端登录」按钮，未登录 AgentFlow 账号时在 MCP 状态旁补充「去登录账号」快捷入口，登录完成后支持一键原样重试',
        text_en:
          'Added a direct Terminal Login button in the toolbar, quick Sign In shortcut next to MCP status, and one-click retry after login'
      }
    ]
  },
  {
    version: '0.2.22',
    date: '2026-12-14',
    tag: 'v0.2.22',
    summary: '新增 Windows 独立补丁器、客户端逐版本增量差分升级与本地部署后台一键自升级能力',
    summary_en:
      'Added standalone Windows patcher, multi-hop delta client updates, and self-hosted server one-click self-upgrade',
    highlights: [
      {
        type: 'feat',
        text: 'Windows 升级改用独立 agent-flow-patch.exe 替换器：等待主进程优雅退出后执行原子替换并同步 GUI/CLI 二进制，异常时自动回滚并拉起原版本',
        text_en:
          'Windows updates now use standalone agent-flow-patch.exe to wait for exit, atomically replace GUI/CLI binaries, and auto-rollback on error'
      },
      {
        type: 'feat',
        text: '新增纯 Go AFD1 单步差分引擎与客户端多跳链式增量升级（逐跳 SHA-256 严格校验，体积超阈值或断链时自动降级全量包）',
        text_en:
          'Introduced pure-Go AFD1 binary delta engine and chained multi-hop client updates with strict per-hop SHA-256 verification and automatic full-package fallback'
      },
      {
        type: 'feat',
        text: '私有化/本地部署后端新增自升级机制（launcher.js 守护切换、SQLite VACUUM INTO 一致性热备、健康检查失败自动回滚）',
        text_en:
          'Added self-upgrade engine for self-hosted servers (launcher.js cutover, SQLite VACUUM INTO hot backups, automatic rollback on failed health checks)'
      },
      {
        type: 'ux',
        text: '管理员后台顶部栏为平台超管新增直达「升级」按钮（自动检测新版本并亮起角标），支持在线一键升级、内网离线 .tar.gz 包上传升级、同步客户端下载包及版本回滚',
        text_en:
          'Added an Upgrade button with update badge in the admin topbar for super admins, supporting online upgrade, offline .tar.gz upload, client bundle sync, and rollback'
      }
    ]
  },
  {
    version: '0.2.21',
    date: '2026-12-09',
    tag: 'v0.2.21',
    summary: '修复会话同步状态与项目策略徽标不一致问题，官网导航栏支持一键直链下载',
    summary_en:
      'Fixed session sync status vs. project policy badge inconsistencies and added OS-detected navbar download',
    highlights: [
      {
        type: 'fix',
        text: '分离真实已同步轮数（synced_turns）与本地解析游标，被忽略、待确认或已删除远端的会话不再误报「已同步」，并准确展示「已忽略」徽标',
        text_en:
          'Separated synced_turns from local parser cursors so ignored, pending, or remotely deleted sessions accurately display Ignored instead of Synced'
      },
      {
        type: 'fix',
        text: '修复单条会话的忽略策略泄露到整个项目标题栏的问题，项目头仅反映显式配置的目录规则',
        text_en:
          'Fixed single-session ignore rules leaking onto project headers so project headers only reflect explicit directory rules'
      },
      {
        type: 'ux',
        text: 'Web 首页右上角「立即下载」按钮改为自动识别访客系统并直接触发对应平台安装包下载',
        text_en:
          'Landing navbar Download button now auto-detects the visitor OS and starts the matching installer download directly'
      }
    ]
  },
  {
    version: '0.2.20',
    date: '2026-12-09',
    tag: 'v0.2.20',
    summary: '全链路零配置上手体验升级：一步登录、Deeplink 自动回跳、自动扫连工具与更新日志预览',
    summary_en:
      'Zero-config onboarding overhaul: one-step browser login, deeplink callback, auto tool connection & changelog preview',
    highlights: [
      {
        type: 'feat',
        text: '登录后自动扫描并连接本地已安装 AI 工具；手动断开的工具不再出现在本地会话扫描与刷新列表中（保留远端已同步记录）',
        text_en:
          'Automatically scans and connects installed local AI tools after login; manually disconnected tools are excluded from local session scans while keeping cloud records'
      },
      {
        type: 'feat',
        text: '新安装客户端默认启用自动同步，首次引导精简为一步登录，支持网页登录自动确认、agentflow:// Deeplink 拉回客户端与一次性授权码兜底',
        text_en:
          'Defaults fresh installs to auto-sync, streamlines onboarding to one-step browser login with agentflow:// deeplink return and one-time exchange code fallback'
      },
      {
        type: 'feat',
        text: '设置页新增「系统桌面通知」开关、同步策略去重、空离线队列自动收起、目录选择器与新工具一键连接横幅',
        text_en:
          'Settings adds System Notifications toggle, deduplicated sync modes, collapsible empty queue, native folder picker, and newly detected tool banner'
      },
      {
        type: 'ux',
        text: 'AI 助手定时日/周报开关切换即自动保存并智能优选可用引擎，接力空态新增快捷引导与侧边栏账号状态胶囊',
        text_en:
          'Auto-saves scheduled report toggles with smart engine selection, adds relay empty-state onboarding, and shows sidebar account status pill'
      },
      {
        type: 'feat',
        text: 'Web 首页与桌面端设置页新增「更新日志」时间线及升级更新摘要预览',
        text_en:
          'Added Changelog timeline modal on Web landing page and upgrade release-notes preview in Desktop Settings'
      }
    ]
  },
  {
    version: '0.2.19',
    date: '2026-12-09',
    tag: 'v0.2.19',
    summary: '修复 Antigravity 会话项目名被识别为通用名称的问题，准确还原真实工作区名称',
    summary_en:
      'Fixed Antigravity sessions resolving to generic project names instead of the real workspace name',
    highlights: [
      {
        type: 'fix',
        text: '精准解析 Antigravity 会话绑定的工作区目录名，解决项目中大量会话显示为 CLI Project 的问题',
        text_en:
          'Accurately resolves workspace folder names for Antigravity conversations so sessions no longer collapse into generic "CLI Project"'
      },
      {
        type: 'ux',
        text: '优化本地会话树与接力选择列表的项目分组识别准确度',
        text_en: 'Improved project grouping accuracy in the local session tree and relay picker'
      }
    ]
  },
  {
    version: '0.2.18',
    date: '2026-12-09',
    tag: 'v0.2.18',
    summary: '控制中心全面体验升级：全局快捷键、SSE 断线横幅、接力多选与账号切换',
    summary_en:
      'Control Center UX upgrade: global shortcuts, SSE reconnect banner, multi-select relay & account switching',
    highlights: [
      {
        type: 'feat',
        text: '新增全局快捷键 Cmd+1..5 快速切 Tab、Cmd+K 聚焦搜索与统一 Esc 关闭弹窗支持',
        text_en:
          'Added Cmd/Ctrl+1..5 tab switching shortcuts, Cmd/Ctrl+K search focus, and Esc to close modals/drawers'
      },
      {
        type: 'feat',
        text: '支持账号退出登录 / 切换账号，并在设置页提供一键打开团队控制台入口',
        text_en:
          'Added sign-out / account switching support and one-click Team Dashboard shortcut in Settings'
      },
      {
        type: 'ux',
        text: '团队接力选择器按项目分组并支持全项目整包一键接力与批量多选',
        text_en:
          'Grouped relay picker by project with whole-project handoff and multi-session selection'
      },
      {
        type: 'ux',
        text: '统一高危操作确认弹窗、AI 助手记忆引擎与权限模式，新增 SSE 断线重连提示',
        text_en:
          'Unified destructive confirmation dialogs, AI Assistant engine/permission persistence, and SSE disconnect banner'
      },
      {
        type: 'perf',
        text: '会话搜索防抖与筛选空态一键重置，长列表过滤更流畅',
        text_en: 'Added debounced session search and one-click filter reset for smoother filtering'
      }
    ]
  },
  {
    version: '0.2.17',
    date: '2026-12-09',
    tag: 'v0.2.17',
    summary: '接力交互闭环、AI 引擎安装引导、自定义服务端地址与 macOS 托盘加固',
    summary_en:
      'Relay interaction loop, AI engine install guide, custom server URL & macOS tray hardening',
    highlights: [
      {
        type: 'feat',
        text: '发起接力支持从空态直接选择本地会话，并优化创建成功后的跳转反馈',
        text_en: 'Added direct session selection from relay empty state and improved post-create feedback'
      },
      {
        type: 'feat',
        text: 'AI 助手检测到所选本地 CLI 未安装时，弹出安装命令与引导面板',
        text_en: 'Shows an install command and setup guide modal when a selected local CLI is missing'
      },
      {
        type: 'feat',
        text: '支持在设置与首次引导中自定义私有部署服务端地址并恢复官方默认',
        text_en: 'Supports custom self-hosted server URLs and one-click reset to default in Settings and Onboarding'
      },
      {
        type: 'fix',
        text: '加固 macOS 原生菜单栏托盘生命周期与单实例窗口唤起可靠性',
        text_en: 'Hardened macOS menu bar tray lifecycle and single-instance window activation'
      }
    ]
  },
  {
    version: '0.2.14',
    date: '2026-12-07',
    tag: 'v0.2.14',
    summary: '独立「接力」工作台、统一本地/云端「会话」树与 Antigravity 参数修复',
    summary_en:
      'Dedicated Relay workspace, unified local/cloud Session tree & Antigravity CLI fix',
    highlights: [
      {
        type: 'feat',
        text: '新增独立「接力」主视图，集中管理待接力、我发起的与只读外链',
        text_en: 'Added dedicated Relay tab to manage received handoffs, sent relays, and read-only links'
      },
      {
        type: 'feat',
        text: '统一「会话」视图合并本地待同步记录与云端已上报会话树',
        text_en: 'Unified local unsynced/pending sessions with synced cloud sessions in a single Session tree'
      },
      {
        type: 'fix',
        text: '修复 Antigravity 启动参数解析与托盘 2 项精简菜单交互',
        text_en: 'Fixed Antigravity argument parsing and streamlined the 2-item tray menu'
      }
    ]
  },
  {
    version: '0.2.13',
    date: '2026-12-07',
    tag: 'v0.2.13',
    summary: '升级品牌为 AgentFlow，内置本地 CLI AI 助手、只读 MCP、定时日/周报与客户端内自动更新',
    summary_en:
      'Rebranded to AgentFlow with built-in AI Assistant, read-only MCP, scheduled reports & in-app self-update',
    highlights: [
      {
        type: 'feat',
        text: '内置只读「AI 助手」工作台，支持调用本地 Claude/Codex/Antigravity/Cursor/WorkBuddy CLI 并自动挂载 MCP',
        text_en:
          'Built-in read-only AI Assistant workbench invoking local Claude/Codex/Antigravity/Cursor/WorkBuddy CLIs with auto-mounted MCP'
      },
      {
        type: 'feat',
        text: '支持配置每日日报、每周周报自动生成计划与一键立即生成',
        text_en: 'Supports scheduled daily & weekly report generation plus instant on-demand runs'
      },
      {
        type: 'feat',
        text: '客户端设置页支持检查版本更新、查看进度并一键应用升级重启',
        text_en: 'Desktop Settings supports update checks, progress tracking, and one-click upgrade & restart'
      }
    ]
  },
  {
    version: '0.2.12',
    date: '2026-12-07',
    tag: 'v0.2.12',
    summary: '临时会话目录规则隔离，防止父级规则误覆盖未绑定项目的会话',
    summary_en:
      'Isolated temporary session directory rules to prevent ancestor rules from leaking onto unbound sessions',
    highlights: [
      {
        type: 'fix',
        text: '阻止用户主目录与上层祖先目录规则级联应用到临时/未绑定目录会话，保障隐私边界',
        text_en:
          'Prevents home/ancestor directory allow rules from cascading onto unbound temporary sessions'
      }
    ]
  },
  {
    version: '0.2.11',
    date: '2026-12-07',
    tag: 'v0.2.11',
    summary: '新增本地会话交付产物发现上传与 get_shared_artifact MCP 工具',
    summary_en:
      'Added local session artifact discovery/upload and get_shared_artifact MCP tool',
    highlights: [
      {
        type: 'feat',
        text: '接力时支持自动扫描并附带本地会话关联交付产物，上游产出可随接力链传递',
        text_en:
          'Auto-discovers and attaches local session deliverables during relay so artifacts flow down the chain'
      },
      {
        type: 'feat',
        text: '服务端 MCP 新增 get_shared_artifact 工具与产物流感知接力提示词',
        text_en:
          'Added get_shared_artifact MCP tool and artifact-aware handoff prompts on the server'
      }
    ]
  },
  {
    version: '0.2.10',
    date: '2026-12-07',
    tag: 'v0.2.10',
    summary: '新增 Codex 会话监听器、自动启用 Codex hooks 并消除 Windows 控制台弹窗闪烁',
    summary_en:
      'Added Codex session watcher, auto-enabled Codex hooks, and eliminated Windows console window flashes',
    highlights: [
      {
        type: 'feat',
        text: '支持 Codex 后台会话自动监听增量同步与 hooks 特性开关自动启用',
        text_en: 'Supports background Codex session watching for incremental sync and auto-enabling hooks flag'
      },
      {
        type: 'fix',
        text: '隐藏 Windows 后台子进程命令行黑框闪烁问题',
        text_en: 'Hidden background child console window flashes on Windows'
      }
    ]
  },
  {
    version: '0.2.9',
    date: '2026-12-07',
    tag: 'v0.2.9',
    summary: '连接前智能检测本地工具、支持 WorkBuddy 国际版目录与桌面角落轻确认卡片',
    summary_en:
      'Smart pre-connect local tool detection, WorkBuddy International support & corner consent card',
    highlights: [
      {
        type: 'feat',
        text: '新增 WorkBuddy 国际版配置检测与自定义路径配置抽屉',
        text_en: 'Added WorkBuddy International config detection and custom path drawer'
      },
      {
        type: 'ux',
        text: '使用桌面角落轻提示卡片替代阻塞弹窗进行新项目上传确认',
        text_en: 'Replaced blocking dialogs with a lightweight corner consent popup for new project upload confirmation'
      }
    ]
  },
  {
    version: '0.2.8',
    date: '2026-12-07',
    tag: 'v0.2.8',
    summary: '推出 AgentFlow 桌面控制中心、团队接力交付物与跨平台托盘体验',
    summary_en:
      'Launched AgentFlow Desktop Control Center, team relay deliverables & cross-platform tray',
    highlights: [
      {
        type: 'feat',
        text: '上线图形化桌面控制中心，内置本地隐私脱敏、离线队列与企业团队协作同步',
        text_en:
          'Released GUI Desktop Control Center with local secret redaction, offline queue & enterprise team sync'
      }
    ]
  }
];

export function normalizeReleaseVersion(version) {
  return String(version || '').trim().replace(/^v/i, '');
}

export function getReleaseNotesPayload(latestVersion, lang = getCurrentLang()) {
  const isEn = lang === 'en';
  const releases = RELEASE_NOTES.map((item) => ({
    version: item.version,
    date: item.date,
    tag: item.tag,
    summary: isEn && item.summary_en ? item.summary_en : item.summary,
    highlights: Array.isArray(item.highlights)
      ? item.highlights.map((h) => ({
          type: h.type,
          text: isEn && h.text_en ? h.text_en : h.text
        }))
      : []
  }));
  return {
    latest_version: normalizeReleaseVersion(latestVersion) || RELEASE_NOTES[0]?.version || '0.3.0',
    releases
  };
}
