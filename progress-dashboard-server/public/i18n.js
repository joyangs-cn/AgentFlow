const STORAGE_LANG_KEY = 'af_lang';
const listeners = new Set();

export function normalizeLang(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/_/g, '-');
  if (!s) return '';
  if (s === 'zh' || s.startsWith('zh-')) return 'zh-CN';
  if (s === 'en' || s.startsWith('en-')) return 'en';
  return '';
}

export function detectBrowserLang() {
  if (typeof navigator === 'undefined') return 'zh-CN';
  const list =
    Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? navigator.languages
      : [navigator.language || navigator.userLanguage || ''];
  for (const item of list) {
    const clean = String(item || '').trim().toLowerCase();
    if (!clean) continue;
    if (clean === 'zh' || clean.startsWith('zh-') || clean.startsWith('zh_')) {
      return 'zh-CN';
    }
    return 'en';
  }
  return 'zh-CN';
}

function detectInitialLang() {
  try {
    const params = new URLSearchParams(window.location.search);
    const queryLang = normalizeLang(params.get('lang'));
    if (queryLang) {
      localStorage.setItem(STORAGE_LANG_KEY, queryLang);
      return queryLang;
    }
  } catch {
    // Ignore URL / localStorage errors
  }
  try {
    const saved = normalizeLang(localStorage.getItem(STORAGE_LANG_KEY));
    if (saved) return saved;
  } catch {
    // Ignore localStorage errors
  }
  return detectBrowserLang();
}

let currentLang = detectInitialLang();

export function getLang() {
  return currentLang;
}

export function getLocale() {
  return currentLang === 'en' ? 'en-US' : 'zh-CN';
}

export function setLang(nextLang) {
  const normalized = normalizeLang(nextLang) || detectBrowserLang();
  currentLang = normalized;
  try {
    localStorage.setItem(STORAGE_LANG_KEY, normalized);
  } catch {
    // Ignore storage errors
  }
  applyDomI18n();
  for (const fn of listeners) {
    try {
      fn(normalized);
    } catch {
      // Ignore listener errors
    }
  }
  return normalized;
}

export function toggleLang() {
  return setLang(currentLang === 'en' ? 'zh-CN' : 'en');
}

export function onLangChange(fn) {
  if (typeof fn === 'function') listeners.add(fn);
  return () => listeners.delete(fn);
}

export function tr(zhText, enText) {
  return currentLang === 'en' ? enText : zhText;
}

export function tf(zhTpl, enTpl, vars = {}) {
  const tpl = currentLang === 'en' ? enTpl : zhTpl;
  return String(tpl).replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k) =>
    vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : ''
  );
}

export function translateDepartment(dept) {
  const clean = String(dept || '').trim();
  if (!clean || clean === '未分组' || clean === '未分配部门') {
    return tr('未分配部门', 'Unassigned');
  }
  return clean;
}

export function translateEnterpriseName(ent) {
  if (!ent) return tr('当前企业', 'Current Enterprise');
  if (ent.id === 'ent-default' && ent.name === '默认企业') {
    return tr('默认企业', 'Default Enterprise');
  }
  return ent.name || tr('当前企业', 'Current Enterprise');
}

export function translateWorkSummary(summary) {
  const s = String(summary || '').trim();
  if (!s) return '';
  if (currentLang !== 'en') {
    if (s === 'Submitted prompt') return '提交提示词';
    if (s === 'Completed agent turn') return '完成一轮交互';
    if (s === 'Session ended') return '会话结束';
    if (s.startsWith('Used tools: ')) return `调用工具: ${s.slice('Used tools: '.length)}`;
  }
  return s;
}

const STATIC_DICT = {
  // Titles & Nav
  'page.title.landing': {
    zh: 'AgentFlow · 跨 AI 编程工具的会话协作与分享桌面端',
    en: 'AgentFlow · Cross-Agent AI Coding Collaboration & Sharing'
  },
  'page.title.workspace': {
    zh: 'AgentFlow · 团队协作空间',
    en: 'AgentFlow · Team Collaboration Workspace'
  },
  'nav.aria': { zh: '首页导航', en: 'Landing navigation' },
  'nav.features': { zh: '协作能力', en: 'Features' },
  'nav.agents': { zh: '支持工具', en: 'Agents' },
  'nav.downloads': { zh: '下载客户端', en: 'Download' },
  'nav.releaseNotes': { zh: '更新日志', en: 'Changelog' },
  'nav.releaseNotesTitle': { zh: '查看更新日志', en: 'View changelog' },
  'nav.workspace': { zh: '团队空间', en: 'Workspace' },
  'nav.downloadNow': { zh: '立即下载', en: 'Download' },
  'nav.downloadNowTitle': {
    zh: '下载对应系统的 AgentFlow 客户端',
    en: 'Download AgentFlow for your OS'
  },

  // Hero
  'hero.eyebrow': {
    zh: 'AgentFlow Desktop · 跨 AI 编程工具的上下文协作、分享与 AI 助手桌面端',
    en: 'AgentFlow Desktop · Cross-Agent Context Collaboration, Sharing & AI Assistant'
  },
  'hero.titleHtml': {
    zh: 'AI 编程上下文，<br /><span class="lp-hero-title-accent">团队一键流转与分享</span>',
    en: 'AI Coding Context,<br /><span class="lp-hero-title-accent">Seamless Team Relay &amp; Sharing</span>'
  },
  'hero.sub': {
    zh: '告别把长对话截图贴进群聊。支持 Claude Code、Codex、Antigravity、Cursor 与 WorkBuddy，内置独立「接力」工作台、本地+云端统一「会话」树、只读 MCP 本地「AI 助手」与定时日/周报，并按项目规则本地脱敏后再同步。',
    en: 'Stop pasting long chat screenshots into group chats. Built for Claude Code, Codex, Antigravity, Cursor, and WorkBuddy—featuring a dedicated Relay workbench, unified local + cloud Session tree, read-only MCP AI Assistant, scheduled reports, and project-scoped secret redaction before sync.'
  },
  'hero.primaryDownload': { zh: '下载 macOS 客户端 (.dmg)', en: 'Download for macOS (.dmg)' },
  'hero.enterWorkspace': { zh: '进入团队空间', en: 'Open Workspace' },
  'hero.tryDemo': { zh: '一键生成体验账号', en: 'Try Live Demo' },
  'hero.primaryMeta': {
    zh: 'Universal 通用镜像 · Apple Silicon & Intel',
    en: 'Universal Image · Apple Silicon & Intel'
  },

  // Showcase window
  'showcase.aria': { zh: 'AgentFlow 桌面客户端界面预览', en: 'AgentFlow Desktop Control Center preview' },
  'showcase.windowTitle': { zh: 'AgentFlow Desktop · 控制中心', en: 'AgentFlow Desktop · Control Center' },
  'showcase.tabsAria': { zh: '客户端界面预览切换', en: 'Showcase preview tabs' },
  'showcase.tab.relay': { zh: '接力', en: 'Relay' },
  'showcase.tab.sessions': { zh: '会话', en: 'Sessions' },
  'showcase.tab.overview': { zh: '概览', en: 'Overview' },
  'showcase.tab.assistant': { zh: 'AI 助手', en: 'Assistant' },
  'showcase.tab.settings': { zh: '设置', en: 'Settings' },

  'showcase.relay.pill1': { zh: '待我接力 (2)', en: 'Inbox (2)' },
  'showcase.relay.pill2': { zh: '我发起的', en: 'Sent' },
  'showcase.relay.pill3': { zh: '外链分享', en: 'Links' },
  'showcase.relay.cta': { zh: '+ 发起接力', en: '+ New Relay' },
  'showcase.relay.stage1': { zh: '研发', en: 'Dev' },
  'showcase.relay.title1': {
    zh: 'order-center · 支付超时重试幂等设计',
    en: 'order-center · Payment retry idempotency lock design'
  },
  'showcase.relay.meta1a': {
    zh: 'PM 需求 → Claude Code 设计 · 14 轮对话',
    en: 'PM Spec -> Claude Code Design · 14 turns'
  },
  'showcase.relay.meta1bHtml': {
    zh: '随附 <code>design.md</code>',
    en: 'Attached <code>design.md</code>'
  },
  'showcase.relay.meta1c': { zh: '外链阅读 12 次', en: '12 link views' },
  'showcase.relay.badge1': { zh: '/s/k9x4m · 7天有效', en: '/s/k9x4m · 7d TTL' },
  'showcase.relay.stage2': { zh: 'QA', en: 'QA' },
  'showcase.relay.title2': {
    zh: 'checkout-ui · 收银台键盘无障碍导航改造',
    en: 'checkout-ui · Keyboard accessibility navigation refactor'
  },
  'showcase.relay.meta2a': { zh: 'Cursor → 分享至测试组', en: 'Cursor -> Shared with QA' },
  'showcase.relay.meta2b': { zh: '一键复制 MCP 接力提示词', en: 'One-click MCP handoff prompt' },
  'showcase.relay.meta2c': { zh: '已脱敏', en: 'Redacted' },
  'showcase.relay.badge2': { zh: '复制 MCP 提示词', en: 'Copy MCP Prompt' },
  'showcase.relay.stage3': { zh: '架构', en: 'Arch' },
  'showcase.relay.title3': {
    zh: 'gateway-core · 限流中间件压测与调优记录',
    en: 'gateway-core · Rate limiter load test & tuning notes'
  },
  'showcase.relay.meta3a': {
    zh: 'Antigravity · 21 轮完整推理轨迹',
    en: 'Antigravity · 21 full reasoning turns'
  },
  'showcase.relay.meta3bHtml': {
    zh: '随附 <code>bench-report.png</code>',
    en: 'Attached <code>bench-report.png</code>'
  },
  'showcase.relay.badge3': { zh: '生成只读外链', en: 'Create Share Link' },

  'showcase.sess.pill1': { zh: '近 7 天', en: 'Last 7d' },
  'showcase.sess.pill2': { zh: '全部工具', en: 'All Agents' },
  'showcase.sess.pill3': { zh: '本地 + 云端', en: 'Local + Cloud' },
  'showcase.sess.sub': { zh: '工具 → 项目目录 → 会话', en: 'Agent -> Folder -> Session' },
  'showcase.sess.row1Tag': { zh: '18 个统一会话', en: '18 unified sessions' },
  'showcase.sess.row2Tag': { zh: '已授权 · 本地 + 云端', en: 'Allowed · Local + Cloud' },
  'showcase.sess.row3': {
    zh: '☑ 支付超时重试幂等锁重构 · 14 轮',
    en: '☑ Payment retry idempotency refactor · 14 turns'
  },
  'showcase.sess.row3Tag': { zh: '已同步 · 可接力 / 外链', en: 'Synced · Ready to share' },
  'showcase.sess.row4': {
    zh: '☑ 结算页并发单测补全 · 8 轮',
    en: '☑ Checkout concurrency unit tests · 8 turns'
  },
  'showcase.sess.row4Tag': { zh: '仅本地 · 脱敏后上传', en: 'Local only · Redact on sync' },
  'showcase.sess.row5Tag': { zh: '仅保留本地', en: 'Ignored (local only)' },

  'showcase.ov.title': { zh: 'AI 消耗与占比看板', en: 'AI Usage & Breakdown' },
  'showcase.ov.p1': { zh: '今天', en: 'Today' },
  'showcase.ov.p2': { zh: '近 7 天', en: '7 Days' },
  'showcase.ov.p3': { zh: '近 30 天', en: '30 Days' },
  'showcase.ov.k1': { zh: '总 Token 消耗', en: 'Total Tokens' },
  'showcase.ov.k1s': { zh: '含缓存命中统计', en: 'Includes cache hits' },
  'showcase.ov.k2': { zh: '预估费用 (USD)', en: 'Estimated Cost (USD)' },
  'showcase.ov.k2s': { zh: '按模型单价实时估算', en: 'Live model pricing' },
  'showcase.ov.k3': { zh: '活跃项目与会话', en: 'Active Projects / Sessions' },
  'showcase.ov.k3s': { zh: '云端已归档会话', en: 'Cloud archived' },
  'showcase.ov.k4': { zh: '近 7 天本地会话', en: '7d Local Sessions' },
  'showcase.ov.k4s': { zh: '统一三层树可追溯', en: '3-tier unified tree' },
  'showcase.ov.trendTitle': { zh: '每日消耗趋势', en: 'Daily Usage Trend' },
  'showcase.ov.trendSub': { zh: 'Token 用量', en: 'Token Volume' },
  'showcase.ov.agentTitle': { zh: 'AI 工具消耗占比', en: 'Usage by Agent' },
  'showcase.ov.agentSub': { zh: '5 端互通', en: '5 Agents' },

  'showcase.asst.p1': { zh: '对话', en: 'Chat' },
  'showcase.asst.p2': { zh: '定时报告', en: 'Schedules' },
  'showcase.asst.p3': { zh: '历史报告', en: 'History' },
  'showcase.asst.sub': { zh: '内置只读 MCP · 本地 CLI 引擎', en: 'Built-in Read-Only MCP · Local CLI' },
  'showcase.asst.item1Title': { zh: '本周研发进度复盘', en: 'Weekly Engineering Review' },
  'showcase.asst.item1Sub': { zh: '刚刚 · 2 次 MCP 调用', en: 'Just now · 2 MCP calls' },
  'showcase.asst.item2Title': { zh: '每日 18:30 自动日报', en: 'Daily Report @ 18:30' },
  'showcase.asst.item2Sub': { zh: '已开启 · 定时推送', en: 'Enabled · Scheduled' },
  'showcase.asst.item3Title': { zh: '每周五 17:30 自动周报', en: 'Weekly Report · Fri 17:30' },
  'showcase.asst.item3Sub': { zh: '已开启 · 可导出 Markdown', en: 'Enabled · Markdown export' },
  'showcase.asst.userMsg': {
    zh: '帮我总结本周 order-center 与 checkout-ui 的核心进展与待办。',
    en: 'Summarize key progress and next steps for order-center and checkout-ui this week.'
  },
  'showcase.asst.aiHead': {
    zh: '本周项目进展摘要（已关联 14 条会话）：',
    en: 'Weekly Project Progress Summary (14 linked sessions):'
  },
  'showcase.asst.aiLi1Html': {
    zh: '<code>order-center</code> 完成支付超时重试幂等锁方案（已随附 <code>design.md</code>）。',
    en: '<code>order-center</code> completed payment retry idempotency lock design (<code>design.md</code> attached).'
  },
  'showcase.asst.aiLi2Html': {
    zh: '<code>checkout-ui</code> 无障碍改造已移交 QA 接力，建议今日完成键盘焦点回归验证。',
    en: '<code>checkout-ui</code> accessibility refactor handed off to QA; ready for keyboard focus regression.'
  },

  'showcase.set.c1Title': { zh: '账号与服务端连接', en: 'Account & Server' },
  'showcase.set.c1Badge': { zh: '在线已连接', en: 'Connected' },
  'showcase.set.c1Val': { zh: '团队空间 · 已连接 4 / 5 工具', en: 'Workspace · 4 / 5 tools connected' },
  'showcase.set.c2Title': { zh: '实时连接上传模式', en: 'Real-time Sync Mode' },
  'showcase.set.c2Badge': { zh: '询问模式', en: 'Ask Mode' },
  'showcase.set.c2Val': { zh: '每次询问 / 自动同步 / 仅手动', en: 'Ask / Auto / Manual' },
  'showcase.set.c3Title': { zh: '本地离线上传队列', en: 'Offline Queue' },
  'showcase.set.c3Val': { zh: '立即上传 · 清空队列', en: 'Flush Now · Clear Queue' },
  'showcase.set.foldTitle': {
    zh: '▸ 项目文件夹规则与自定义脱敏（默认折叠）',
    en: '▸ Project Rules & Custom Redaction (Collapsed)'
  },
  'showcase.set.foldTag': { zh: '4 条规则 · 3 条敏感词', en: '4 rules · 3 patterns' },
  'showcase.set.bot1Html': {
    zh: '开机自启动：<strong style="color:#059669;">默认开启</strong>',
    en: 'Launch at Login: <strong style="color:#059669;">Enabled</strong>'
  },
  'showcase.set.bot2Html': {
    zh: '版本号：<strong class="lp-mono-inline" data-lp-version>v0.2.32</strong> · 检查更新',
    en: 'Version: <strong class="lp-mono-inline" data-lp-version>v0.2.32</strong> · Check Updates'
  },
  'showcase.set.bot3': { zh: '退出客户端', en: 'Quit Client' },
  'showcase.set.swClaude': { zh: '切换 Claude Code 连接', en: 'Toggle Claude Code hook' },
  'showcase.set.swCodex': { zh: '切换 Codex 连接', en: 'Toggle Codex hook' },
  'showcase.set.swAntigravity': { zh: '切换 Antigravity 连接', en: 'Toggle Antigravity hook' },
  'showcase.set.swCursor': { zh: '切换 Cursor 连接', en: 'Toggle Cursor hook' },
  'showcase.set.swWorkbuddy': { zh: '切换 WorkBuddy 连接', en: 'Toggle WorkBuddy hook' },

  // Consent demo toast
  'consentDemo.aria': { zh: '按项目加入云端协作的隐私授权演示', en: 'Per-project privacy consent popup demo' },
  'consentDemo.badge': { zh: '隐私授权', en: 'Privacy' },
  'consentDemo.title': { zh: '是否加入云端协作？', en: 'Join Cloud Collaboration?' },
  'consentDemo.pathHtml': {
    zh: '项目目录：<code>~/git/checkout-service</code>',
    en: 'Project: <code>~/git/checkout-service</code>'
  },
  'consentDemo.prompt': {
    zh: '仅在您授权的项目目录内归档以便分享与接力，个人临时对话默认留在本地。',
    en: 'Only sessions under authorized folders are archived for sharing. Unbound temporary chats stay local by default.'
  },
  'consentDemo.check': {
    zh: '允许此项目后续对话自动归档以便分享',
    en: 'Always allow sessions in this project to auto-sync'
  },
  'consentDemo.skip': { zh: '留在本地', en: 'Keep Local' },
  'consentDemo.allow': { zh: '允许并归档', en: 'Allow & Sync' },
  'consentDemo.feedbackHtml': {
    zh: '<strong>✓ 已加入协作项目</strong> · 后续可随时生成外链或接力',
    en: '<strong>✓ Added to workspace</strong> · Ready to share or hand off'
  },
  'consentDemo.reset': { zh: '重新演示', en: 'Replay' },

  // Metrics strip
  'metrics.aria': { zh: '协作核心特性', en: 'Core capabilities' },
  'metrics.m1Title': { zh: '独立接力工作台', en: 'Dedicated Relay Desk' },
  'metrics.m1Desc': {
    zh: '待我接力 / 我发起的 / 外链分享，交付物与 MCP 提示词一键交接',
    en: 'Inbox, Sent, and Share Links with deliverables and one-click MCP prompts'
  },
  'metrics.m2Title': { zh: '本地 + 云端统一会话', en: 'Unified Local + Cloud' },
  'metrics.m2Desc': {
    zh: '工具 → 目录 → 会话三层归并，5 大工具上下文自由流转',
    en: 'Agent -> Folder -> Session 3-tier tree across all 5 coding agents'
  },
  'metrics.m3Title': { zh: '内置 AI 助手与日/周报', en: 'AI Assistant & Reports' },
  'metrics.m3Desc': {
    zh: '本地 CLI 引擎配合只读 MCP，支持每日/每周自动总结归档',
    en: 'Local CLI runners + read-only MCP for automated daily & weekly summaries'
  },
  'metrics.m4Title': { zh: '隐私边界与极简常驻', en: 'Privacy & Lightweight Tray' },
  'metrics.m4Desc': {
    zh: '项目规则弹窗确认 + 自定义脱敏，开机自启与一键在线更新',
    en: 'Project consent popups, custom redaction, autostart & one-click updates'
  },

  // Bento features
  'feat.title': {
    zh: '从个人 AI 编程沉淀，到团队接力与日常复盘',
    en: 'From Personal AI Workflows to Seamless Team Handoffs'
  },
  'feat.sub': {
    zh: '统一接管 5 大 AI 工具的工作区会话、交付产物、团队接力流与内置 AI 助手，边界由你掌控，开箱即用。',
    en: 'Unify workspace sessions, deliverables, relay handoffs, and an in-app AI Assistant across 5 coding agents—with privacy strictly under your control.'
  },
  'feat.b1.r1aHtml': { zh: '待我接力 · <code>https://…/s/k9x4m</code>', en: 'Inbox · <code>https://…/s/k9x4m</code>' },
  'feat.b1.r1b': { zh: '免登录只读 · 7天有效', en: 'No-login read-only · 7d' },
  'feat.b1.r2aHtml': { zh: '交付物附件 · <code>design.md</code>', en: 'Deliverable · <code>design.md</code>' },
  'feat.b1.r2b': { zh: '复制 MCP 提示词', en: 'Copy MCP Prompt' },
  'feat.b1.r3b': { zh: '✓ 跨工具接力', en: '✓ Cross-Agent Relay' },
  'feat.b1.num': { zh: '01 · 团队接力与只读外链', en: '01 · TEAM RELAY & SHARE LINKS' },
  'feat.b1.title': {
    zh: '独立「接力」工作台，一键交接上下文与产物',
    en: 'Dedicated Relay Workbench for Context & Deliverables'
  },
  'feat.b1.desc': {
    zh: '将完整的 AI 排查轨迹与交付文件打包发起团队接力或生成免登录只读外链，下游同事在自己的 AI 工具中通过 MCP 直接继承前序记忆。',
    en: 'Package full AI debugging traces and deliverable artifacts into a team relay or read-only link so teammates inherit working memory right inside their preferred coding agent via MCP.'
  },
  'feat.b2.r1b': { zh: '5 端统一视图', en: '5-Agent Tree' },
  'feat.b2.r2aHtml': { zh: '<code>~/git/order-center</code> · 14 轮对话', en: '<code>~/git/order-center</code> · 14 turns' },
  'feat.b2.r2b': { zh: '已同步可分享', en: 'Synced & Shareable' },
  'feat.b2.r3a': { zh: '未同步本地会话 · 一键补传或预览', en: 'Unsynced local chats · Backfill or preview' },
  'feat.b2.r3b': { zh: '本地 + 云端合一', en: 'Local + Cloud' },
  'feat.b2.num': { zh: '02 · 统一会话三层视图', en: '02 · UNIFIED 3-TIER SESSION TREE' },
  'feat.b2.title': { zh: '本地会话与云端归档合并管理', en: 'Manage Local & Cloud Sessions Together' },
  'feat.b2.desc': {
    zh: '按「工具 → 项目目录 → 会话」三层树聚合本地与云端记录，支持时间范围筛选、批量补传与子代理折叠，清晰追溯每次交互细节。',
    en: 'Aggregates local and synced sessions by Agent -> Project Folder -> Session with date filters, selective batch backfill, and subagent folding.'
  },
  'feat.b3.r1a': { zh: '内置 AI 助手 · 本地 CLI 引擎', en: 'Built-in AI Assistant · Local CLI' },
  'feat.b3.r1b': { zh: '只读 MCP 查询', en: 'Read-Only MCP' },
  'feat.b3.r2a': { zh: '每日 18:30 日报 · 每周五 17:30 周报', en: 'Daily 18:30 & Weekly Fri 17:30 Reports' },
  'feat.b3.r2b': { zh: '自动生成归档', en: 'Auto-Scheduled' },
  'feat.b3.r3a': { zh: '实时流式问答 · 导出 Markdown 报告', en: 'Streaming Chat · Markdown Export' },
  'feat.b3.r3b': { zh: '✓ 零额外配置', en: '✓ Zero Setup' },
  'feat.b3.num': { zh: '03 · 内置本地 AI 助手与日/周报', en: '03 · LOCAL AI ASSISTANT & REPORTS' },
  'feat.b3.title': {
    zh: '直接调用本机 CLI 与团队 MCP 的智能助手',
    en: 'In-App Assistant Powered by Your Local CLIs & MCP'
  },
  'feat.b3.desc': {
    zh: '自动检测本机已登录的 Claude / Codex / WorkBuddy 等引擎，以只读 MCP 检索项目与会话进度，支持多轮对话与定时日报、周报自动生成。',
    en: 'Detects your signed-in Claude, Codex, Antigravity, Cursor, or WorkBuddy CLI and attaches read-only MCP to answer team questions or generate daily & weekly reports.'
  },
  'feat.b4.r1b': { zh: '白名单自动同步', en: 'Auto-Sync Allowed' },
  'feat.b4.r2b': { zh: '留在本地不上传', en: 'Local Only (Ignored)' },
  'feat.b4.r3aHtml': {
    zh: '密钥 / 内网域名 / 自定义 <code>re:</code> 词库',
    en: 'Secrets / Internal Hosts / Custom <code>re:</code> Rules'
  },
  'feat.b4.r3b': { zh: '上传前本地脱敏', en: 'Redacted Locally' },
  'feat.b4.num': { zh: '04 · 隐私边界与自定义脱敏', en: '04 · PRIVACY & SECRET REDACTION' },
  'feat.b4.title': {
    zh: '新项目弹窗确认 + 本地规则与词库脱敏',
    en: 'Per-Project Consent + Local Secret Redaction'
  },
  'feat.b4.desc': {
    zh: '支持「每次询问 / 自动同步 / 仅手动」模式与项目文件夹规则（允许 / 询问 / 忽略），上传前自动擦除敏感密钥并支持自定义正则实时测试。',
    en: 'Supports Ask / Auto / Manual sync modes and folder rules (Allow / Ask / Ignore), stripping API keys and custom regex patterns locally before upload.'
  },
  'feat.b5.r1a': { zh: '个人投入 · 1.48M Tokens', en: 'Usage · 1.48M Tokens' },
  'feat.b5.r1b': { zh: '$14.20 估算', en: '$14.20 Est.' },
  'feat.b5.num': { zh: '05 · 个人与团队 AI 消耗看板', en: '05 · PERSONAL & TEAM ANALYTICS' },
  'feat.b5.title': {
    zh: '概览直接聚焦 Token 趋势与工具占比',
    en: 'Clear Token Trends, Costs & Agent Breakdown'
  },
  'feat.b5.desc': {
    zh: '概览页直达 AI 消耗看板，一目了然掌握每日 Token 用量、预估费用、活跃项目会话以及 5 大工具和各模型的分布排行。',
    en: 'Track daily token consumption, estimated USD cost, active projects, and top agents & models at a glance.'
  },
  'feat.b6.r1a': { zh: '左侧导航窄屏自动收起为图标栏', en: 'Responsive sidebar collapses to icons' },
  'feat.b6.r1b': { zh: '响应式布局', en: 'Responsive' },
  'feat.b6.r2a': { zh: '默认开机静默自启 · 托盘唤醒记住窗口尺寸', en: 'Silent launch at login · Remembered window bounds' },
  'feat.b6.r3a': { zh: '设置页一键检查并应用服务端新版', en: 'One-click in-app delta & full updates' },
  'feat.b6.r3b': { zh: '✓ 在线更新', en: '✓ Auto-Update' },
  'feat.b6.num': { zh: '06 · 智能窗口与一键在线更新', en: '06 · NATIVE TRAY & SELF-UPDATE' },
  'feat.b6.title': {
    zh: '默认开机常驻、窗口记忆与内置升级',
    en: 'Launch at Login, Window Memory & Built-in Updates'
  },
  'feat.b6.desc': {
    zh: '安装后默认开启静默自启动，macOS 与 Windows 均支持托盘快速唤起与窗口尺寸记忆；左侧导航窄屏自动图标化，设置底栏即可检查更新。',
    en: 'Runs silently in your macOS menu bar or Windows system tray, remembers window size, and checks for incremental client updates directly from Settings.'
  },

  // Agents Section
  'agents.title': {
    zh: '各用各的 AI 工具，上下文依然可以自由流转',
    en: 'Everyone Uses Their Own Agent—Context Flows Freely'
  },
  'agents.sub': {
    zh: '无论团队成员偏好 Claude Code、Codex、Antigravity、WorkBuddy 还是 Cursor，桌面端拨动开关即可加入协作流。',
    en: 'Whether teammates prefer Claude Code, Codex, Antigravity, WorkBuddy, or Cursor, toggle a switch in the desktop app to join the workflow.'
  },
  'agents.claude': {
    zh: '完整沉淀提示词、子代理协作轨迹与产出文件，随时打包分享给队友。',
    en: 'Captures prompts, subagent traces, and outputs ready to package and share with teammates.'
  },
  'agents.codex': {
    zh: '一键接入本地与云端会话树，代码代理的排查步骤与修改结论清晰可复用。',
    en: 'Integrates local and cloud sessions with exact incremental token accounting and reusable reasoning steps.'
  },
  'agents.antigravity': {
    zh: '多步骤规划与并行子代理对话自动归并到主会话，一键接力给下游同事。',
    en: 'Automatically folds multi-step plans and parallel subagents into parent conversations for clean handoffs.'
  },
  'agents.workbuddy': {
    zh: '兼容国内版与国际版 WorkBuddy / CodeBuddy，研发与产品协作会话一键互通。',
    en: 'Supports both International and CN editions of WorkBuddy / CodeBuddy across product and engineering.'
  },
  'agents.cursor': {
    zh: '编辑器内编码问答按项目归档，本地脱敏后即可生成免登录分享外链。',
    en: 'Archives in-editor coding Q&A by project with local secret redaction before generating share links.'
  },

  // Downloads Section
  'dl.title': { zh: '选择您的系统，三步开启协作流', en: 'Pick Your Platform, Start Collaborating in 3 Steps' },
  'dl.sub': {
    zh: 'macOS 与 Windows 提供开箱即用的原生桌面客户端；无桌面环境的 Linux 服务器提供单文件 CLI。',
    en: 'Native desktop apps for macOS and Windows; single-binary CLI for headless Linux workstations and servers.'
  },
  'dl.s1Title': { zh: '下载并运行客户端', en: 'Download & Launch' },
  'dl.s1DescHtml': {
    zh: 'macOS 打开 <code>.dmg</code> 拖入「应用程序」，Windows 双击 <code>.exe</code> 即可常驻菜单栏与托盘。',
    en: 'Drag the <code>.dmg</code> app into Applications on macOS, or run the <code>.exe</code> on Windows to stay in your tray.'
  },
  'dl.s2Title': { zh: '浏览器一键授权登录', en: 'One-Click Browser Login' },
  'dl.s2Desc': {
    zh: '点击客户端内「登录」跳转到团队空间确认授权码，您的身份与个人密钥自动写回本机。',
    en: 'Click Sign In inside the desktop app to approve in your browser—your identity and personal API key sync back automatically.'
  },
  'dl.s3Title': { zh: '按项目归档、分享与接力', en: 'Archive, Share & Relay' },
  'dl.s3Desc': {
    zh: '开启需要的 AI 工具开关，挑选要分享的项目会话，一键生成外链或向队友发起 AI 接力。',
    en: 'Enable hooks for your AI tools, pick any project or session, and generate read-only links or AI team relays.'
  },
  'dl.recBadge': { zh: '推荐当前系统', en: 'Recommended' },
  'dl.macTitle': { zh: 'macOS 客户端', en: 'macOS App' },
  'dl.macDesc': {
    zh: '原生 Cocoa 菜单栏桌面端，集成接力工作台、统一会话树、本地 AI 助手与定时日/周报，默认开机静默常驻并支持应用内一键更新。',
    en: 'Native Cocoa menu bar app with Relay Workbench, Unified Session Tree, AI Assistant, scheduled reports, launch at login, and in-app updates.'
  },
  'dl.macBtn': { zh: '下载 AgentFlow-macos.dmg', en: 'Download AgentFlow-macos.dmg' },
  'dl.winTitle': { zh: 'Windows 客户端', en: 'Windows App' },
  'dl.winDesc': {
    zh: '单文件原生桌面应用，常驻系统托盘并自动记忆窗口尺寸，零命令行即可完成接力分享、本地 AI 助手问答与在线更新。',
    en: 'Standalone Windows tray app with remembered window bounds, relay sharing, local AI Assistant, and zero-CLI updates.'
  },
  'dl.winBtn': { zh: '下载 AgentFlow-windows-amd64.exe', en: 'Download AgentFlow-windows-amd64.exe' },
  'dl.linuxTitle': { zh: 'Linux CLI', en: 'Linux CLI' },
  'dl.linuxArch': { zh: 'Linux x86_64 · 无桌面环境', en: 'Linux x86_64 · Headless & Desktop' },
  'dl.linuxDesc': {
    zh: '面向远程开发机与容器环境的零依赖二进制，支持浏览器授权登录与会话分享管理。',
    en: 'Zero-dependency static binary for remote dev machines and containers with browser login and session sync.'
  },
  'dl.linuxBtn': { zh: '下载二进制', en: 'Download Binary' },
  'dl.copyCmd': { zh: '复制命令', en: 'Copy Command' },
  'lp.footerTagline': {
    zh: '跨 5 大 AI 编程工具的协作与分享平台',
    en: 'AI Context Collaboration & Sharing Across 5 Coding Agents'
  },

  // Public share header
  'pub.pill': { zh: '只读外链分享', en: 'Read-Only Share Link' },
  'pub.openWorkspace': { zh: '打开工作台', en: 'Open Workspace' },
  'pub.loading': { zh: '正在加载分享会话内容...', en: 'Loading shared session...' },

  // Topbar & Workspace
  'ws.healthTitle': { zh: '服务连接状态', en: 'Server connection status' },
  'ws.healthChecking': { zh: '检查中...', en: 'Checking...' },
  'ws.scopeLoading': { zh: '正在加载权限范围...', en: 'Loading scope...' },
  'ws.tabsAria': { zh: '主功能视图', en: 'Main workspace views' },
  'ws.tabOverview': { zh: '团队概览', en: 'Overview' },
  'ws.tabOrg': { zh: '组织架构', en: 'Organization' },
  'ws.tabGuide': { zh: '客户端下载', en: 'Downloads' },
  'ws.switchEntLabel': { zh: '切换企业视角', en: 'Switch enterprise' },
  'ws.allEnterprises': { zh: '全部企业', en: 'All Enterprises' },
  'ws.refresh': { zh: '刷新', en: 'Refresh' },
  'ws.refreshTitle': { zh: '刷新当前视图数据', en: 'Refresh current view' },
  'ws.upgrade': { zh: '升级', en: 'Upgrade' },
  'ws.upgradeNew': { zh: '新', en: 'New' },
  'ws.upgradeTitle': { zh: '检查或执行系统一键升级', en: 'Check or run server self-upgrade' },
  'ws.auth': { zh: '密钥', en: 'API Key' },
  'ws.authTitle': { zh: '配置管理访问密钥', en: 'Configure Admin API Key' },
  'ws.changePwd': { zh: '修改密码', en: 'Change Password' },
  'ws.sysUpgrade': { zh: '系统升级', en: 'System Upgrade' },
  'ws.logout': { zh: '退出登录', en: 'Sign Out' },

  // Banners
  'ws.errDefault': { zh: '无法加载看板数据', en: 'Unable to load dashboard data' },
  'ws.errConfigKey': { zh: '配置访问密钥', en: 'Set API Key' },
  'ws.retry': { zh: '重试', en: 'Retry' },
  'ws.pwdWarnText': {
    zh: '安全提示：您当前仍在使用初始默认密码，建议立即修改密码以保障数据安全。',
    en: 'Security notice: You are still using the default password. Please change it right away.'
  },
  'ws.pwdWarnNow': { zh: '立即修改密码', en: 'Change Password' },
  'ws.pwdWarnDismiss': { zh: '暂不提醒', en: 'Dismiss' },

  // Overview view
  'ov.noticeAria': { zh: '桌面客户端提示', en: 'Desktop client notice' },
  'ov.noticeBadge': { zh: '桌面端', en: 'Desktop' },
  'ov.noticeText': {
    zh: '日常同步、弹窗授权与分享外链请在桌面客户端操作',
    en: 'Use the AgentFlow Desktop client for daily sync, consent prompts, and creating share links'
  },
  'ov.downloadClient': { zh: '下载客户端', en: 'Download Client' },
  'ov.filterAria': { zh: '概览筛选', en: 'Overview filters' },
  'ov.filterHeading': { zh: '筛选', en: 'Filters' },
  'ov.deptMember': { zh: '部门/成员', en: 'Dept / Member' },
  'ov.allDeptMember': { zh: '全部部门 / 成员', en: 'All Depts / Members' },
  'ov.pickerAria': { zh: '选择部门或成员', en: 'Select department or member' },
  'ov.pickerPlaceholder': { zh: '搜索部门或成员...', en: 'Search dept or member...' },
  'ov.pickerClearHint': { zh: '清除组织筛选', en: 'Clear filter' },
  'ov.pickerLoading': { zh: '正在加载组织架构...', en: 'Loading organization...' },
  'ov.date': { zh: '日期', en: 'Date' },
  'ov.datePresetsAria': { zh: '快捷日期范围', en: 'Quick date presets' },
  'ov.preset.today': { zh: '今天', en: 'Today' },
  'ov.preset.yesterday': { zh: '昨天', en: 'Yesterday' },
  'ov.preset.this_week': { zh: '本周', en: 'This Week' },
  'ov.preset.this_month': { zh: '本月', en: 'This Month' },
  'ov.preset.last_month': { zh: '上月', en: 'Last Month' },
  'ov.startDateAria': { zh: '开始日期', en: 'Start date' },
  'ov.endDateAria': { zh: '结束日期', en: 'End date' },
  'ov.dateSep': { zh: '至', en: 'to' },
  'ov.modelLabel': { zh: '模型用量', en: 'Model' },
  'ov.allModels': { zh: '全部模型', en: 'All Models' },
  'ov.reset': { zh: '重置', en: 'Reset' },
  'ov.onboardingAria': { zh: '快速上手引导', en: 'Quickstart guide' },
  'ov.onboardingTitle': { zh: '当前权限范围内暂无 AI 协作上报记录', en: 'No AI activity records in this scope yet' },
  'ov.onboardingDescHtml': {
    zh: '当前时间窗口内尚无协作归档记录。您可以切换时间窗口，或下载 <strong>AgentFlow 桌面客户端</strong>跟随向导一键登录并按项目开启协作分享。',
    en: 'No synced records found in this date range. Try expanding to 30 days or download <strong>AgentFlow Desktop</strong> to sign in and enable project sync.'
  },
  'ov.switch30d': { zh: '切换至近 30 天', en: 'Switch to Last 30 Days' },
  'ov.kpiAria': { zh: '核心指标总览', en: 'Key metrics overview' },
  'ov.kpiTokens': { zh: '总 Token 消耗', en: 'Total Tokens' },
  'ov.kpiTokensSubDefault': { zh: '输入 -- · 输出 -- · 缓存 --', en: 'In -- · Out -- · Cache --' },
  'ov.kpiCost': { zh: '预估费用 (USD)', en: 'Estimated Cost (USD)' },
  'ov.kpiCostSubDefault': { zh: '按模型官方单价实时估算', en: 'Estimated using model pricing' },
  'ov.kpiProjects': { zh: '活跃项目数', en: 'Active Projects' },
  'ov.kpiProjectsSubDefault': { zh: '统计周期内有推进记录的仓库', en: 'Projects with activity in range' },
  'ov.kpiEmployees': { zh: '活跃员工与交互轮次', en: 'Active Members & Turns' },
  'ov.kpiEmployeesSubDefault': { zh: '-- 次交互 · -- 个会话', en: '-- turns · -- sessions' },
  'ov.chartsAria': { zh: '效能趋势与分布图表', en: 'Usage trend and breakdown charts' },
  'ov.trendTitle': { zh: '每日 Token 消耗趋势', en: 'Daily Token Trend' },
  'ov.trendSub': { zh: '按天统计权限范围内 AI Token 用量与交互活跃度', en: 'Daily token consumption and turn activity within your scope' },
  'ov.trendToggleAria': { zh: '趋势指标切换', en: 'Trend metric switch' },
  'ov.trendTokens': { zh: 'Token 用量', en: 'Tokens' },
  'ov.trendEvents': { zh: '交互轮次', en: 'Turns' },
  'ov.trendCost': { zh: '预估费用', en: 'Est. Cost' },
  'ov.trendLoading': { zh: '加载趋势图...', en: 'Loading trend chart...' },
  'ov.agentTitle': { zh: '各智能体使用占比', en: 'Usage by Agent' },
  'ov.agentDesc': { zh: '五大 AI 编程工具 Token 分布', en: 'Token share across 5 AI coding agents' },
  'ov.agentLoading': { zh: '加载分布图...', en: 'Loading breakdown...' },
  'ov.modelTitle': { zh: '模型分布 Top 排行', en: 'Top Models' },
  'ov.modelDesc': { zh: '各底层大模型的 Token 与费用占比', en: 'Token & cost share by foundation model' },
  'ov.modelLoading': { zh: '加载模型分布...', en: 'Loading models...' },
  'ov.empPanelTitle': { zh: '员工动态面板', en: 'Member Activity' },
  'ov.empPanelDesc': {
    zh: '查看当前筛选范围内成员 AI 使用偏好、参与项目数与最新工作摘要，点击查看详细轨迹',
    en: 'View member agent preferences, active projects, and latest work summaries; click any row for details'
  },
  'ov.empLoading': { zh: '正在加载员工动态...', en: 'Loading member activity...' },

  // Org view
  'org.superAria': { zh: '平台企业管理', en: 'Platform enterprises' },
  'org.superTitle': { zh: '平台企业列表', en: 'Enterprises' },
  'org.superDesc': {
    zh: '选择任意企业查看并管理其树形组织架构、成员权限与上报密钥',
    en: 'Select an enterprise to view and manage its org tree, member roles, and ingest key'
  },
  'org.newEnterprise': { zh: '+ 新建企业', en: '+ New Enterprise' },
  'org.cardAria': { zh: '当前企业与组织操作', en: 'Current enterprise actions' },
  'org.treeTitleDefault': { zh: '组织架构树', en: 'Organization Tree' },
  'org.readonly': { zh: '只读视角', en: 'Read-Only' },
  'org.loading': { zh: '加载中...', en: 'Loading...' },
  'org.expandAll': { zh: '全部展开', en: 'Expand All' },
  'org.collapseAll': { zh: '全部收起', en: 'Collapse All' },
  'org.newDept': { zh: '+ 新建部门', en: '+ New Dept' },
  'org.newMember': { zh: '+ 新增成员', en: '+ New Member' },
  'org.treeSectionAria': { zh: '部门与成员树形结构', en: 'Departments and members tree' },
  'org.treeSubtitleTitle': { zh: '部门与成员组织树', en: 'Departments & Members' },
  'org.treeSubtitle': {
    zh: '支持展开/收起各级部门节点，查看各部门人员规模、邮箱与 RBAC 角色标签',
    en: 'Expand or collapse department nodes to inspect headcount, emails, and RBAC roles'
  },
  'org.treeLoading': { zh: '正在加载组织架构树...', en: 'Loading organization tree...' },
  'org.unassignedTitle': { zh: '未分配部门成员', en: 'Unassigned Members' },
  'org.unassignedDesc': {
    zh: '尚未挂载到具体部门的成员账号，管理员可点击编辑为其分配部门',
    en: 'Members not yet assigned to a department; admins can edit to assign one'
  },

  // Guide view
  'guide.aria': { zh: 'AgentFlow 客户端下载', en: 'AgentFlow client downloads' },
  'guide.title': { zh: '下载 AgentFlow 客户端', en: 'Download AgentFlow Client' },
  'guide.desc': {
    zh: '日常会话管理、本地工具 Switch 开关、按项目隐私授权与只读分享外链均在客户端内一站式完成',
    en: 'Manage daily sessions, toggle agent hooks, configure project privacy rules, and create share links inside the client'
  },
  'guide.macBadge': { zh: 'macOS 桌面客户端（推荐）', en: 'macOS Desktop (Recommended)' },
  'guide.universal': { zh: '通用安装包', en: 'Universal' },
  'guide.macDesc': {
    zh: '包含图形化菜单栏协作工作台与内置同步引擎。拖拽安装后点击「浏览器一键登录」即可自动接入团队空间。',
    en: 'Native menu bar workbench with built-in sync engine. Drag to Applications and sign in via browser in one click.'
  },
  'guide.macLi1': { zh: '支持 macOS 12+（Apple Silicon & Intel）', en: 'macOS 12+ (Apple Silicon & Intel)' },
  'guide.macLi2': { zh: '自动配置 CLI 并开启 5 大 AI 工具开关', en: 'Auto-configures hooks for all 5 AI coding agents' },
  'guide.macLi3': { zh: '内置个人复盘、云端会话整理与外链分享', en: 'Built-in AI Assistant, session tree, and share links' },
  'guide.winBadge': { zh: 'Windows 桌面端', en: 'Windows Desktop' },
  'guide.winDesc': {
    zh: '独立桌面程序，双击运行并驻留系统托盘。自动整理本机 Claude Code、Codex、Cursor、WorkBuddy 与 Antigravity 会话。',
    en: 'Standalone Windows tray app organizing local Claude Code, Codex, Cursor, WorkBuddy, and Antigravity sessions.'
  },
  'guide.winLi1': { zh: '支持 Windows 10 / Windows 11 (x64)', en: 'Windows 10 / Windows 11 (x64)' },
  'guide.winLi2': { zh: '新项目目录弹窗确认隐私归档边界', en: 'Per-project privacy consent popups' },
  'guide.winLi3': { zh: '支持按目录批量补传历史会话以便分享', en: 'Selective batch sync of historical sessions' },
  'guide.linuxTitle': { zh: 'Linux 命令行客户端', en: 'Linux CLI Client' },
  'guide.linuxDesc': {
    zh: '面向 Linux 工作站、远程开发机与无图形界面环境，提供完整本地同步、工具接入与外链管理命令。',
    en: 'For Linux workstations, remote dev servers, and containers—full sync, hook setup, and sharing CLI.'
  },
  'guide.linuxBtn': { zh: '下载 agent-flow-linux-amd64', en: 'Download agent-flow-linux-amd64' },
  'guide.step1Title': { zh: '下载并启动客户端', en: 'Download & Launch' },
  'guide.step1DescHtml': {
    zh: 'macOS 打开 <code>.dmg</code> 拖入「应用程序」；Windows 直接运行 <code>.exe</code>，首次启动将自动展开设置向导。',
    en: 'On macOS, drag from <code>.dmg</code> to Applications; on Windows, run <code>.exe</code> to launch the onboarding wizard.'
  },
  'guide.step2Title': { zh: '浏览器一键授权绑定账号', en: 'Authorize via Browser' },
  'guide.step2Desc': {
    zh: '在客户端内点击「登录」，跳转到团队空间确认授权码后，您的身份与个人密钥会自动写回客户端。',
    en: 'Click Sign In in the client and approve in your browser to automatically sync your credentials and org scope.'
  },
  'guide.step3Title': { zh: '开启工具 Switch 与生成分享外链', en: 'Enable Hooks & Share Sessions' },
  'guide.step3Desc': {
    zh: '按需打开 Claude Code / Codex / Cursor 等工具开关，在客户端内即可按项目归档并生成免登录分享外链。',
    en: 'Toggle hooks for Claude Code / Codex / Cursor, archive sessions by project, and create read-only share links.'
  },

  // Footer & Drawer
  'ws.footer': {
    zh: 'AgentFlow Workspace · 多企业树形 RBAC · 纯原生离线构建',
    en: 'AgentFlow Workspace · Multi-Enterprise RBAC · Zero-Dependency Build'
  },
  'drawer.kicker': { zh: '详情', en: 'Details' },
  'drawer.closeAria': { zh: '关闭详情抽屉', en: 'Close details drawer' },

  // Modals
  'login.title': { zh: '登录 AgentFlow 团队空间', en: 'Sign In to AgentFlow Workspace' },
  'login.subtitle': {
    zh: '登录后将按您所属企业与组织树权限自动隔离展示数据',
    en: 'Data visibility is scoped automatically by your enterprise and org role'
  },
  'login.closeAria': { zh: '关闭登录弹窗', en: 'Close sign in dialog' },
  'login.cliNoticeHtml': {
    zh: '正在为 <code>AgentFlow 客户端</code> 授权（确认码：<strong id="cli-login-notice-code">--</strong>），登录后将自动完成授权。',
    en: 'Authorizing <code>AgentFlow Client</code> (Confirm Code: <strong id="cli-login-notice-code">--</strong>). Sign in to complete authorization.'
  },
  'login.usernameLabel': { zh: '登录邮箱 / 用户名', en: 'Email or Username' },
  'login.usernamePlaceholder': { zh: '请输入企业邮箱或用户名', en: 'Enter work email or username' },
  'login.passwordLabel': { zh: '登录密码', en: 'Password' },
  'login.passwordPlaceholder': { zh: '请输入登录密码', en: 'Enter password' },
  'login.submit': { zh: '登录管理看板', en: 'Sign In' },
  'login.tryDemoHint': {
    zh: '没有团队账号？可一键生成完全隔离的体验沙盒账号（含示例会话，7 天无操作自动清理）。',
    en: 'No team account yet? Provision an isolated sandbox account with starter sessions (auto-cleaned after 7 days of inactivity).'
  },
  'login.tryDemo': { zh: '一键创建体验账号并登录', en: 'Create Demo Account & Sign In' },
  'demo.creating': { zh: '正在生成体验账号...', en: 'Creating demo account...' },
  'demo.bannerText': {
    zh: '体验沙盒模式（与生产团队数据完全隔离）：当前账号 {username}，密码 {password}。',
    en: 'Demo Sandbox Mode (isolated from production teams): Username {username}, Password {password}.'
  },
  'demo.bannerTextNoCreds': {
    zh: '体验沙盒模式：当前账号 {username} 与其他体验访客及生产团队数据完全隔离。',
    en: 'Demo Sandbox Mode: Account {username} is isolated from other demo visitors and production teams.'
  },
  'demo.copyCreds': { zh: '复制账号密码', en: 'Copy Credentials' },
  'demo.copied': { zh: '已复制体验账号与密码', en: 'Demo credentials copied' },
  'demo.dismiss': { zh: '关闭', en: 'Dismiss' },
  'login.toggleApiKey': { zh: '使用 ADMIN_API_KEY 密钥访问', en: 'Sign in with ADMIN_API_KEY' },
  'login.apiKeyPlaceholder': { zh: '输入 ADMIN_API_KEY...', en: 'Enter ADMIN_API_KEY...' },
  'login.apiKeySubmit': { zh: '验证进入', en: 'Verify & Enter' },

  'auth.title': { zh: '配置管理员访问密钥', en: 'Configure Admin API Key' },
  'auth.subtitle': {
    zh: '当前服务端已启用鉴权（ADMIN_API_KEY），请输入 Bearer Token 以访问看板数据。',
    en: 'Server authentication (ADMIN_API_KEY) is enabled. Enter your Bearer token to access workspace data.'
  },
  'auth.closeAria': { zh: '关闭密钥弹窗', en: 'Close API key modal' },
  'auth.clear': { zh: '清除', en: 'Clear' },
  'auth.save': { zh: '保存并加载', en: 'Save & Load' },

  'pwd.title': { zh: '修改登录密码', en: 'Change Password' },
  'pwd.subtitle': {
    zh: '修改成功后其他端已有会话将自动失效，请妥善保管新密码。',
    en: 'Other active sessions will be signed out once your password is updated.'
  },
  'pwd.closeAria': { zh: '关闭修改密码弹窗', en: 'Close change password modal' },
  'pwd.currentLabel': { zh: '当前密码', en: 'Current Password' },
  'pwd.currentPlaceholder': { zh: '输入当前密码...', en: 'Enter current password...' },
  'pwd.nextLabel': { zh: '新密码（至少 6 位）', en: 'New Password (min 6 chars)' },
  'pwd.nextPlaceholder': { zh: '输入新密码...', en: 'Enter new password...' },
  'pwd.confirmLabel': { zh: '确认新密码', en: 'Confirm New Password' },
  'pwd.confirmPlaceholder': { zh: '再次输入新密码...', en: 'Re-enter new password...' },
  'common.cancel': { zh: '取消', en: 'Cancel' },
  'common.save': { zh: '保存', en: 'Save' },
  'pwd.submit': { zh: '确认修改', en: 'Update Password' },

  'orgModal.title': { zh: '组织管理', en: 'Organization' },
  'orgModal.closeAria': { zh: '关闭组织管理弹窗', en: 'Close organization modal' },

  'cliAuth.title': { zh: '授权 AgentFlow 客户端接入', en: 'Authorize AgentFlow Client' },
  'cliAuth.subtitleHtml': {
    zh: '确认后将签发个人协作 API Key 并自动同步到您的 <code>AgentFlow 客户端</code>。',
    en: 'Approving issues a personal collaboration API key and sends it to your <code>AgentFlow Client</code>.'
  },
  'cliAuth.closeAria': { zh: '关闭客户端授权弹窗', en: 'Close client auth modal' },
  'cliAuth.codeLabel': { zh: '客户端确认码', en: 'Confirmation Code' },
  'cliAuth.hint': {
    zh: '请核对 AgentFlow 客户端显示的 Confirm Code 是否一致。点击确认后，客户端会自动完成配置导入并绑定您的组织权限。',
    en: 'Verify that this code matches the Confirm Code shown in your AgentFlow client, then approve to import credentials automatically.'
  },
  'cliAuth.approve': { zh: '确认授权并导入 API Key', en: 'Approve & Import API Key' },
  'cliAuth.successBadge': { zh: '授权成功', en: 'Authorized' },
  'cliAuth.successHint': {
    zh: '已签发个人 API Key 并尝试自动跳回 AgentFlow 客户端。若未自动拉起应用，可点击下方按钮或复制授权码粘贴回客户端引导页。',
    en: 'Personal API key issued and callback sent to AgentFlow Client. If the app did not open automatically, click below or copy the code.'
  },
  'cliAuth.exchangeLabel': {
    zh: '一次性客户端授权码（5 分钟有效）',
    en: 'One-Time Exchange Code (valid for 5 min)'
  },
  'cliAuth.copyExchange': { zh: '复制授权码', en: 'Copy Code' },
  'cliAuth.openApp': { zh: '重新打开 AgentFlow 客户端', en: 'Re-open AgentFlow Client' },
  'cliAuth.done': { zh: '进入团队空间', en: 'Enter Workspace' },

  'rn.title': { zh: 'AgentFlow 更新日志', en: 'AgentFlow Changelog' },
  'rn.subtitle': { zh: '桌面客户端与协作平台历史版本演进记录', en: 'Release history for desktop client and server' },
  'rn.closeAria': { zh: '关闭更新日志', en: 'Close changelog' },
  'rn.loading': { zh: '正在加载更新日志...', en: 'Loading changelog...' },
  'rn.downloadLatest': { zh: '下载最新版客户端', en: 'Download Latest Client' },

  'upg.title': { zh: '系统升级与版本运维', en: 'System Upgrade & Maintenance' },
  'upg.subtitle': {
    zh: '仅平台超管（super_admin）可用 · 支持在线检查升级、内网离线包升级、数据库热备份与版本回滚',
    en: 'Super admin only · Online update check, offline bundle upload, SQLite hot backup & rollback'
  },
  'upg.closeAria': { zh: '关闭系统升级弹窗', en: 'Close system upgrade modal' },
  'upg.restarting': { zh: '服务正在重启，正在等待恢复...', en: 'Server is restarting, waiting for recovery...' },
  'upg.recheck': { zh: '重新检测', en: 'Recheck Health' },
  'upg.reloadNow': { zh: '立即刷新', en: 'Reload Now' },
  'upg.capabilityDefault': {
    zh: '当前部署模式不支持网页热升级，请通过容器镜像重建或主机升级脚本完成升级。',
    en: 'Hot web upgrade is unavailable in this deployment mode; rebuild the container or run the host upgrade script.'
  },
  'upg.secRuntime': { zh: '运行环境与版本状态', en: 'Runtime & Version Status' },
  'upg.refreshStatus': { zh: '刷新状态', en: 'Refresh Status' },
  'upg.curVer': { zh: '当前版本', en: 'Current Version' },
  'upg.nodeRuntime': { zh: 'Node 运行时', en: 'Node Runtime' },
  'upg.deployMode': { zh: '部署模式', en: 'Deployment Mode' },
  'upg.dlPerm': { zh: 'Downloads 目录权限', en: 'Downloads Directory' },
  'upg.releaseDir': { zh: '当前发布目录', en: 'Active Release Dir' },
  'upg.lastUpgrade': { zh: '最近升级记录', en: 'Last Upgrade' },
  'upg.noRecord': { zh: '暂无升级记录', en: 'No upgrade history' },
  'upg.secOnline': { zh: '在线检查与一键升级', en: 'Online Check & One-Click Upgrade' },
  'upg.sourceLabel': { zh: '上游升级源地址', en: 'Upstream Source URL' },
  'upg.checkBtn': { zh: '检查更新', en: 'Check for Updates' },
  'upg.syncDownloads': {
    zh: '同步更新本地客户端下载包与增量补丁',
    en: 'Sync client download binaries & delta patches'
  },
  'upg.syncHint': {
    zh: '（当前 downloads 只读，将自动跳过）',
    en: '(downloads directory is read-only; will skip)'
  },
  'upg.applyBtn': { zh: '一键在线升级', en: 'Upgrade Now' },
  'upg.secOffline': { zh: '内网离线包升级', en: 'Offline Bundle Upgrade' },
  'upg.offlineHint': { zh: '上传 .tar.gz 服务端发布包（最大 64 MB）', en: 'Upload .tar.gz server bundle (max 64 MB)' },
  'upg.fileLabel': { zh: '离线发布包 (.tar.gz)', en: 'Release Bundle (.tar.gz)' },
  'upg.shaLabel': { zh: 'SHA-256 校验值（可选）', en: 'SHA-256 Checksum (optional)' },
  'upg.shaPlaceholder': { zh: '可选：64 位十六进制 SHA-256', en: 'Optional: 64-char hex SHA-256' },
  'upg.uploadBtn': { zh: '上传离线包并升级', en: 'Upload & Upgrade' },
  'upg.secRollback': { zh: '数据库备份与版本回滚', en: 'DB Backups & Rollback' },
  'upg.rollbackBtn': { zh: '回滚上一版本', en: 'Rollback Previous' },
  'upg.rollbackHint': {
    zh: '每次升级前会自动执行 SQLite 热备份；若新版本异常可回滚到上一版本。',
    en: 'SQLite hot backup runs automatically before each upgrade; roll back anytime if needed.'
  },
  'upg.loadingBackups': { zh: '正在加载备份列表...', en: 'Loading backups...' }
};

export function t(key) {
  const entry = STATIC_DICT[key];
  if (!entry) return key;
  return currentLang === 'en' ? entry.en : entry.zh;
}

export function applyDomI18n(root = document) {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = currentLang;
  }
  const pick = (key) => {
    const entry = STATIC_DICT[key];
    if (!entry) return null;
    return currentLang === 'en' ? entry.en : entry.zh;
  };
  root.querySelectorAll('[data-i18n]').forEach((node) => {
    const val = pick(node.dataset.i18n);
    if (val !== null) node.textContent = val;
  });
  root.querySelectorAll('[data-i18n-html]').forEach((node) => {
    const val = pick(node.dataset.i18nHtml);
    if (val !== null) node.innerHTML = val;
  });
  root.querySelectorAll('[data-i18n-placeholder]').forEach((node) => {
    const val = pick(node.dataset.i18nPlaceholder);
    if (val !== null) node.setAttribute('placeholder', val);
  });
  root.querySelectorAll('[data-i18n-title]').forEach((node) => {
    const val = pick(node.dataset.i18nTitle);
    if (val !== null) node.setAttribute('title', val);
  });
  root.querySelectorAll('[data-i18n-aria-label]').forEach((node) => {
    const val = pick(node.dataset.i18nAriaLabel);
    if (val !== null) node.setAttribute('aria-label', val);
  });

  const nextToggleLabel = currentLang === 'en' ? '中文' : 'EN';
  const nextToggleTitle = currentLang === 'en' ? '切换为简体中文' : 'Switch to English';
  root.querySelectorAll('[data-lang-toggle]').forEach((btn) => {
    btn.setAttribute('title', nextToggleTitle);
    btn.setAttribute('aria-label', nextToggleTitle);
    const lbl = btn.querySelector('[data-lang-toggle-label]');
    if (lbl) {
      lbl.textContent = nextToggleLabel;
    } else if (btn.classList.contains('lp-footer-login-btn')) {
      btn.textContent = currentLang === 'en' ? '简体中文' : 'English';
    }
  });
}
