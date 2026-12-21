(() => {
  'use strict';

  const STORAGE_KEY = 'af_desktop_lang';
  const RESOLVED_STORAGE_KEY = 'af_desktop_resolved_lang';
  const listeners = new Set();

  function normalize(raw) {
    const s = String(raw || '').trim().toLowerCase().replace(/_/g, '-');
    if (!s || s === 'auto' || s === 'system') return '';
    if (s === 'zh' || s.startsWith('zh-')) return 'zh-CN';
    if (s === 'en' || s.startsWith('en-')) return 'en';
    return '';
  }

  function detectBrowser() {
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

  function detectInitialState() {
    try {
      if (typeof window !== 'undefined' && window.location?.search) {
        const params = new URLSearchParams(window.location.search);
        const qLang = normalize(params.get('lang'));
        if (qLang) {
          try {
            localStorage.setItem(STORAGE_KEY, qLang);
            localStorage.setItem(RESOLVED_STORAGE_KEY, qLang);
          } catch {
            // ignore storage errors
          }
          return { pref: qLang, lang: qLang };
        }
      }
    } catch {
      // ignore URL errors
    }

    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === 'auto') {
        const savedResolved = normalize(localStorage.getItem(RESOLVED_STORAGE_KEY));
        return { pref: 'auto', lang: savedResolved || detectBrowser() };
      }
      const normSaved = normalize(saved);
      if (normSaved) {
        return { pref: normSaved, lang: normSaved };
      }
    } catch {
      // ignore storage errors
    }

    return { pref: 'auto', lang: detectBrowser() };
  }

  const initial = detectInitialState();
  let currentPref = initial.pref; // 'auto' | 'zh-CN' | 'en'
  let currentLang = initial.lang; // 'zh-CN' | 'en'
  let mutationSeq = 0;
  let inFlightRemoteSaves = 0;
  let lastManualChangeAt = 0;
  let notifying = false;

  function getLocalToken() {
    try {
      if (typeof window !== 'undefined' && window.location?.search) {
        const params = new URLSearchParams(window.location.search);
        const urlToken = (params.get('token') || '').trim();
        if (urlToken) return urlToken;
      }
    } catch {
      // ignore
    }
    try {
      if (typeof sessionStorage !== 'undefined') {
        return sessionStorage.getItem('mr_local_token') || '';
      }
    } catch {
      // ignore
    }
    return '';
  }

  function isConsentMode() {
    try {
      if (typeof document !== 'undefined' && document.body?.classList?.contains('mode-consent')) {
        return true;
      }
      if (typeof window !== 'undefined' && window.location?.search) {
        const params = new URLSearchParams(window.location.search);
        const view = (params.get('view') || '').trim();
        const mode = (params.get('mode') || '').trim();
        if (view === 'consent' || mode === 'consent') return true;
      }
    } catch {
      // ignore
    }
    return false;
  }

  function getPref() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === 'auto') return 'auto';
      const norm = normalize(saved);
      if (norm) return norm;
    } catch {
      // ignore storage errors
    }
    return currentPref;
  }

  function getLang() {
    return currentLang;
  }

  function getLocale() {
    return currentLang === 'en' ? 'en-US' : 'zh-CN';
  }

  function getMutationSeq() {
    return mutationSeq;
  }

  function tr(zhText, enText) {
    return currentLang === 'en' ? enText : zhText;
  }

  function interpolate(tpl, paramsOrVars) {
    const str = String(tpl ?? '');
    if (paramsOrVars === undefined || paramsOrVars === null) return str;
    if (Array.isArray(paramsOrVars)) {
      return str.replace(/\{(\d+)\}/g, (match, idx) => {
        const v = paramsOrVars[Number(idx)];
        return v !== undefined && v !== null ? String(v) : match;
      });
    }
    if (typeof paramsOrVars === 'object') {
      return str.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, k) => {
        if (!Object.prototype.hasOwnProperty.call(paramsOrVars, k)) return match;
        const v = paramsOrVars[k];
        return v !== undefined && v !== null ? String(v) : '';
      });
    }
    return str;
  }

  function tf(zhTpl, enTpl, paramsOrVars) {
    const tpl = currentLang === 'en' ? enTpl : zhTpl;
    return interpolate(tpl, paramsOrVars);
  }

  function notifyListeners() {
    if (notifying) return;
    notifying = true;
    try {
      for (const fn of listeners) {
        try {
          fn(currentLang, currentPref);
        } catch {
          // ignore listener errors
        }
      }
    } finally {
      notifying = false;
    }
  }

  function onChange(fn) {
    if (typeof fn === 'function') listeners.add(fn);
    return () => listeners.delete(fn);
  }

  const MODE_HINTS_DICT = {
    ask: {
      zh: '未配置规则的项目将弹出确认卡片，避免隐私会话误上传。',
      en: 'Projects without a rule show a confirmation popup to prevent accidental uploads.',
    },
    auto: {
      zh: '除明确设为“忽略”的项目外，捕获的会话将自动脱敏并加入上传队列。',
      en: 'Captured sessions (except ignored projects) are automatically redacted and queued for sync.',
    },
    manual: {
      zh: '已关闭实时连接自动/弹窗上报，仅通过“本地历史扫描同步”手动上传。',
      en: 'Real-time auto and prompt sync are off. Sessions upload only when synced manually.',
    },
  };

  const MODE_LABELS_DICT = {
    ask: { zh: '询问模式', en: 'Ask Mode' },
    auto: { zh: '自动模式', en: 'Auto Mode' },
    manual: { zh: '仅手动', en: 'Manual Only' },
  };

  const STAGE_DICT = {
    general: { zh: '通用协作', en: 'General' },
    product: { zh: '产品规划', en: 'Product' },
    design: { zh: '设计出图', en: 'Design' },
    dev: { zh: '开发实现', en: 'Development' },
    qa: { zh: '测试验收', en: 'QA' },
    ops: { zh: '发布运维', en: 'Operations' },
    planning: { zh: '需求规划', en: 'Planning' },
    implementing: { zh: '功能实现', en: 'Implementing' },
    reviewing: { zh: '代码评审', en: 'Reviewing' },
  };

  const ZH_TO_STAGE_KEY = {
    '通用协作': 'general',
    '通用': 'general',
    '产品规划': 'product',
    '产品': 'product',
    '设计出图': 'design',
    '设计': 'design',
    '开发实现': 'dev',
    '开发': 'dev',
    '研发': 'dev',
    '测试验收': 'qa',
    '测试': 'qa',
    '发布运维': 'ops',
    '运维': 'ops',
    '需求规划': 'planning',
    '功能实现': 'implementing',
    '代码评审': 'reviewing',
  };

  function translateModeHint(mode) {
    const entry = MODE_HINTS_DICT[String(mode || '').trim()];
    if (!entry) return '';
    return currentLang === 'en' ? entry.en : entry.zh;
  }

  function translateModeLabel(mode) {
    const key = String(mode || '').trim();
    const entry = MODE_LABELS_DICT[key];
    if (!entry) return key;
    return currentLang === 'en' ? entry.en : entry.zh;
  }

  function translateStageLabel(stage, explicitLabel) {
    const rawStage = String(stage || '').trim().toLowerCase();
    const cleanExplicit = String(explicitLabel || '').trim();
    const key = rawStage || ZH_TO_STAGE_KEY[cleanExplicit] || '';
    if (key && STAGE_DICT[key]) {
      return currentLang === 'en' ? STAGE_DICT[key].en : STAGE_DICT[key].zh;
    }
    if (cleanExplicit) {
      const mapped = ZH_TO_STAGE_KEY[cleanExplicit];
      if (mapped && STAGE_DICT[mapped]) {
        return currentLang === 'en' ? STAGE_DICT[mapped].en : STAGE_DICT[mapped].zh;
      }
      return cleanExplicit;
    }
    return stage ? String(stage) : tr('协作', 'Collaboration');
  }

  function translateWorkSummary(summary) {
    const s = String(summary || '').trim();
    if (!s) return '';
    if (currentLang !== 'en') {
      if (s === 'Submitted prompt') return '提交提示词';
      if (s === 'Completed agent turn') return '完成一轮交互';
      if (s === 'Session ended') return '会话结束';
      if (s.startsWith('Used tools: ')) return `调用工具: ${s.slice('Used tools: '.length)}`;
      return s;
    }
    if (s === '提交提示词') return 'Submitted prompt';
    if (s === '完成一轮交互') return 'Completed agent turn';
    if (s === '会话结束') return 'Session ended';
    if (s.startsWith('调用工具: ') || s.startsWith('调用工具：')) {
      return `Used tools: ${s.slice(5).trim()}`;
    }
    return s;
  }

  function translateProjectName(name) {
    const s = String(name || '').trim();
    if (!s) return '';
    if (s === '临时会话') return tr('临时会话', 'Temp Session');
    if (s === '临时会话（未绑定目录）') return tr('临时会话（未绑定目录）', 'Temp Session (Unbound)');
    if (s === '未命名项目') return tr('未命名项目', 'Untitled Project');
    if (s === '未分配部门' || s === '未分组') return tr('未分配部门', 'Unassigned');
    return s;
  }

  function translateDecision(decision) {
    if (decision === 'allow') return tr('允许自动同步', 'Allow Auto-Sync');
    if (decision === 'deny') return tr('一律忽略', 'Always Ignore');
    return tr('每次询问', 'Ask Every Time');
  }

  function translateScopeLabel(label) {
    const s = String(label || '').trim();
    if (!s) return tr('未登录', 'Signed Out');
    if (currentLang !== 'en') return s;
    const map = {
      '未登录': 'Signed Out',
      '个人可见': 'Personal Only',
      '个人数据': 'Personal Only',
      '仅个人': 'Personal Only',
      '个人': 'Personal',
      '部门可见': 'Department Scope',
      '本部门': 'Department Scope',
      '全团队可见': 'Entire Team',
      '团队可见': 'Team Scope',
      '全企业可见': 'Entire Organization',
      '全企业': 'Entire Organization',
    };
    return map[s] || s;
  }

  function translateArtifactSource(item) {
    const label = String(item?.source_label || '').trim();
    if (currentLang !== 'en') {
      return label || (item?.source === 'session_artifact' ? '会话产物' : '变更文件');
    }
    if (!label || label === '会话产物') {
      return item?.source === 'session_artifact' ? 'Session Artifact' : 'Modified File';
    }
    if (label === '变更文件') return 'Modified File';
    return label;
  }

  const STATIC_DICT = {
    // Common
    'common.loading': { zh: '加载中...', en: 'Loading...' },
    'common.refresh': { zh: '刷新', en: 'Refresh' },
    'common.close': { zh: '关闭', en: 'Close' },
    'common.cancel': { zh: '取消', en: 'Cancel' },
    'common.confirm': { zh: '确认', en: 'Confirm' },
    'common.save': { zh: '保存', en: 'Save' },
    'common.default': { zh: '默认', en: 'Default' },
    'common.delete': { zh: '删除', en: 'Delete' },
    'common.expandAll': { zh: '展开全部', en: 'Expand All' },
    'common.collapseAll': { zh: '折叠全部', en: 'Collapse All' },
    'common.clear': { zh: '清空', en: 'Clear' },
    'common.to': { zh: '至', en: 'to' },
    'common.unknown': { zh: '未知', en: 'Unknown' },

    // Consent Popup
    'consent.aria': { zh: '会话同步确认弹窗', en: 'Session sync consent popup' },
    'consent.heading': { zh: '是否加入云端协作？', en: 'Join Cloud Sync?' },
    'consent.sub': {
      zh: '选择是否将此项目会话归档到 AgentFlow，便于后续只读分享与团队接力',
      en: 'Choose whether to archive this project session to AgentFlow for sharing and team relay',
    },
    'consent.moreInitial': { zh: '还有 0 个', en: '+0 more' },
    'consent.labelSession': { zh: '当前会话', en: 'Session' },
    'consent.initialEventBadge': { zh: '第 1 条提示词', en: 'Prompt #1' },
    'consent.labelProject': { zh: '项目目录', en: 'Project' },
    'consent.allowProject': {
      zh: '允许此项目后续会话自动同步',
      en: 'Auto-sync future sessions in this project',
    },
    'consent.btnAllow': { zh: '同步会话', en: 'Sync' },
    'consent.btnSkip': { zh: '本次跳过', en: 'Skip' },
    'consent.btnDenyProject': { zh: '忽略项目', en: 'Ignore' },
    'consent.btnDenySession': { zh: '忽略会话', en: 'Ignore' },
    'consent.btnLater': { zh: '稍后', en: 'Later' },
    'consent.empty': { zh: '当前没有待确认的会话。', en: 'No pending sessions to confirm.' },
    'consent.openMain': { zh: '打开控制中心', en: 'Open Control Center' },

    // Sidebar & Navigation
    'nav.aria': { zh: '主导航', en: 'Primary navigation' },
    'nav.relay': { zh: '接力', en: 'Relay' },
    'nav.relay.title': { zh: '接力 (⌘1)', en: 'Relay (⌘1)' },
    'nav.sessions': { zh: '会话', en: 'Sessions' },
    'nav.sessions.title': { zh: '会话 (⌘2)', en: 'Sessions (⌘2)' },
    'nav.overview': { zh: '概览', en: 'Overview' },
    'nav.overview.title': { zh: '概览 (⌘4)', en: 'Overview (⌘4)' },
    'nav.queueBadgeTitle': { zh: '待发送队列: 0', en: 'Pending queue: 0' },
    'nav.assistant': { zh: 'AI 助手', en: 'Assistant' },
    'nav.assistant.title': { zh: 'AI 助手 (⌘5)', en: 'AI Assistant (⌘5)' },
    'nav.account.aria': { zh: '账号状态', en: 'Account status' },
    'nav.account.login': { zh: '点击登录', en: 'Sign In' },
    'nav.account.loginTitle': { zh: '点击登录团队账号', en: 'Sign in to team account' },
    'nav.settings': { zh: '设置', en: 'Settings' },
    'nav.settings.title': { zh: '设置 (⌘6)', en: 'Settings (⌘6)' },
    'nav.updateNew': { zh: '新', en: 'New' },

    // SSE Banner
    'sse.disconnected': {
      zh: '与本地后台实时连接已断开，正在尝试自动重连...',
      en: 'Real-time connection to local daemon lost. Reconnecting...',
    },
    'sse.reconnect': { zh: '立即重连', en: 'Reconnect' },

    // Auth buttons
    'auth.browserLoginBtn': { zh: '通过浏览器一键授权', en: 'Sign In via Browser' },

    // Tab 1: Relay
    'relay.tabsAria': { zh: '接力分类', en: 'Relay categories' },
    'relay.tab.received': { zh: '他人发起', en: 'Inbox' },
    'relay.tab.sent': { zh: '我发起的', en: 'Sent' },
    'relay.tab.links': { zh: '只读外链', en: 'Share Links' },
    'relay.searchPlaceholder': {
      zh: '搜索标题、说明、同事或项目...',
      en: 'Search title, note, teammate, or project...',
    },
    'relay.searchAria': { zh: '搜索接力', en: 'Search relays' },
    'relay.stageFilterAria': { zh: '按阶段筛选', en: 'Filter by stage' },
    'relay.stage.all': { zh: '全部阶段', en: 'All Stages' },
    'relay.newBtn': { zh: '+ 发起接力', en: '+ New Relay' },
    'relay.statusTabsAria': { zh: '他人发起接力状态', en: 'Inbox relay status' },
    'relay.status.pending': { zh: '待接力', en: 'Pending' },
    'relay.status.acknowledged': { zh: '已接力', en: 'Accepted' },
    'relay.status.handed_off': { zh: '已移交', en: 'Handed Off' },
    'relay.status.ignored': { zh: '已忽略', en: 'Ignored' },
    'relay.offlineBanner': {
      zh: '登录后即可查看同事发起的接力任务、发起新的团队接力与管理只读外链。',
      en: 'Sign in to view relays from teammates, start new team handoffs, and manage read-only share links.',
    },

    // Stages
    'stage.general': { zh: '通用协作', en: 'General' },
    'stage.product': { zh: '产品规划', en: 'Product' },
    'stage.design': { zh: '设计出图', en: 'Design' },
    'stage.dev': { zh: '开发实现', en: 'Development' },
    'stage.qa': { zh: '测试验收', en: 'QA' },
    'stage.ops': { zh: '发布运维', en: 'Operations' },
    'stage.short.general': { zh: '通用', en: 'General' },
    'stage.short.product': { zh: '产品', en: 'Product' },
    'stage.short.design': { zh: '设计', en: 'Design' },
    'stage.short.dev': { zh: '开发', en: 'Dev' },
    'stage.short.qa': { zh: '测试', en: 'QA' },
    'stage.short.ops': { zh: '运维', en: 'Ops' },
    'stage.opt.general': { zh: '通用协作 (general)', en: 'General (general)' },
    'stage.opt.product': { zh: '产品规划 (product)', en: 'Product (product)' },
    'stage.opt.design': { zh: '设计出图 (design)', en: 'Design (design)' },
    'stage.opt.dev': { zh: '开发实现 (dev)', en: 'Development (dev)' },
    'stage.opt.qa': { zh: '测试验收 (qa)', en: 'QA (qa)' },
    'stage.opt.ops': { zh: '发布运维 (ops)', en: 'Operations (ops)' },

    // Tab 3: Overview
    'overview.pausedDefault': { zh: '同步已暂停', en: 'Sync paused' },
    'overview.resumeNow': { zh: '立即恢复', en: 'Resume' },
    'overview.setup.badge': { zh: '快捷登录', en: 'Quick Sign-In' },
    'overview.setup.title': { zh: '尚未完成团队账号登录', en: 'Team account not signed in' },
    'overview.setup.desc': {
      zh: '登录后将自动扫描连接本机已安装的 AI 工具，并默认开启本地脱敏自动同步。',
      en: 'Sign in to auto-detect local AI coding tools and enable redacted auto-sync.',
    },
    'overview.setup.btn': { zh: '立即登录授权', en: 'Sign In Now' },
    'overview.pending.title': { zh: '待确认会话', en: 'Pending Sessions' },
    'overview.pending.desc': {
      zh: '来自尚未加入项目规则目录的实时编码会话，确认后才会加入上传队列',
      en: 'Live sessions from folders without a saved rule. Confirmed sessions enter the upload queue.',
    },
    'overview.analytics.title': { zh: 'AI 消耗与占比看板', en: 'AI Usage & Breakdown' },
    'overview.analytics.subtitleDefault': {
      zh: '近7天 · 个人消耗统计与多端占比分析',
      en: 'Last 7 days · Personal usage & multi-agent breakdown',
    },
    'overview.analytics.scopeAria': { zh: '看板统计范围', en: 'Analytics scope' },
    'overview.analytics.scopeMine': { zh: '我的消耗', en: 'My Usage' },
    'overview.analytics.scopeTeam': { zh: '团队全局', en: 'Team' },
    'overview.analytics.presetsAria': { zh: '统计周期', en: 'Time range' },
    'overview.preset.1d': { zh: '今天', en: 'Today' },
    'overview.preset.7d': { zh: '近7天', en: '7 Days' },
    'overview.preset.30d': { zh: '近30天', en: '30 Days' },
    'overview.analytics.offline': {
      zh: '登录后即可查看云端 Token 消耗趋势、AI 工具占比与模型费用分布。',
      en: 'Sign in to view cloud token usage trends, tool share, and model cost distribution.',
    },
    'overview.kpi.tokens': { zh: '总 Token 消耗', en: 'Total Tokens' },
    'overview.kpi.tokensWait': { zh: '等待加载...', en: 'Waiting to load...' },
    'overview.kpi.cost': { zh: '预估费用 (USD)', en: 'Estimated Cost (USD)' },
    'overview.kpi.costSub': { zh: '按模型官方单价实时估算', en: 'Estimated at official model rates' },
    'overview.kpi.projects': { zh: '活跃项目与会话', en: 'Active Projects & Sessions' },
    'overview.kpi.local': { zh: '近 7 天本地会话', en: '7-Day Local Sessions' },
    'overview.kpi.localScanning': { zh: '正在扫描本地目录...', en: 'Scanning local directories...' },
    'overview.chart.trend': { zh: '每日消耗趋势', en: 'Daily Usage Trend' },
    'overview.chart.metricAria': { zh: '趋势指标', en: 'Trend metric' },
    'overview.chart.metricTokens': { zh: 'Token 用量', en: 'Tokens' },
    'overview.chart.metricEvents': { zh: '交互轮次', en: 'Turns' },
    'overview.chart.metricCost': { zh: '预估费用', en: 'Est. Cost' },
    'overview.chart.agent': { zh: 'AI 工具消耗占比', en: 'Usage by AI Tool' },
    'overview.chart.model': { zh: '模型消耗与占比排行', en: 'Usage by Model' },

    // Tab 2: Sessions
    'sessions.preset.1d': { zh: '今天', en: 'Today' },
    'sessions.preset.3d': { zh: '近3天', en: '3d' },
    'sessions.preset.7d': { zh: '近7天', en: '7d' },
    'sessions.preset.14d': { zh: '近14天', en: '14d' },
    'sessions.preset.30d': { zh: '近30天', en: '30d' },
    'sessions.preset.90d': { zh: '近90天', en: '90d' },
    'sessions.startDateAria': { zh: '开始日期', en: 'Start date' },
    'sessions.endDateAria': { zh: '结束日期', en: 'End date' },
    'sessions.scopeAria': { zh: '会话视角', en: 'Session scope' },
    'sessions.scopeMine': { zh: '我的会话', en: 'My Sessions' },
    'sessions.scopeTeam': { zh: '团队全部', en: 'All Team' },
    'sessions.agentFilterAria': { zh: '按 AI 工具筛选', en: 'Filter by AI tool' },
    'sessions.allAgents': { zh: '全部 AI 工具', en: 'All AI Tools' },
    'sessions.projectFilterAria': { zh: '按项目筛选', en: 'Filter by project' },
    'sessions.allProjects': { zh: '全部项目', en: 'All Projects' },
    'sessions.statusFilterAria': { zh: '按状态筛选', en: 'Filter by status' },
    'sessions.statusAll': { zh: '全部状态', en: 'All Status' },
    'sessions.statusSynced': { zh: '已同步', en: 'Synced' },
    'sessions.statusPartial': { zh: '有更新', en: 'Updated' },
    'sessions.statusUnsynced': { zh: '未同步', en: 'Unsynced' },
    'sessions.searchPlaceholder': {
      zh: '搜索会话标题、提示词、项目名、路径或成员...',
      en: 'Search title, prompt, project, path, or member...',
    },
    'sessions.selectAll': { zh: '全选', en: 'Select All' },
    'sessions.selectPending': { zh: '仅选待同步', en: 'Select Pending' },
    'sessions.summaryDefault': { zh: '共 0 个会话 · 0 已同步', en: '0 sessions · 0 synced' },
    'sessions.selectedDefault': { zh: '已选 0 个会话', en: '0 sessions selected' },
    'sessions.batchSyncDefault': { zh: '同步到云端 (0)', en: 'Sync to Cloud (0)' },
    'sessions.batchDeleteDefault': { zh: '删除云端 (0)', en: 'Delete Cloud (0)' },

    // Tab 4: Assistant
    'asst.tab.chat': { zh: '对话工作台', en: 'Chat Workbench' },
    'asst.tab.reports': { zh: '定时日/周报', en: 'Scheduled Reports' },
    'asst.scopeLoading': { zh: '数据范围加载中', en: 'Loading scope' },
    'asst.mcpUnchecked': { zh: 'MCP 未检测', en: 'MCP Unchecked' },
    'asst.mcpSyncBtn': { zh: '检测 / 同步 MCP', en: 'Check / Sync MCP' },
    'asst.localEngine': { zh: '本地引擎', en: 'Local Engine' },
    'asst.engineLoginBtn': { zh: '终端登录', en: 'Terminal Sign-In' },
    'asst.engineLoginTitle': {
      zh: '打开本地终端登录当前 AI 引擎',
      en: 'Open local terminal to sign in to the selected AI engine',
    },
    'asst.permissionLabel': { zh: '执行权限', en: 'Permissions' },
    'asst.permAria': { zh: '助手执行权限', en: 'Assistant permissions' },
    'asst.permReadOnly': { zh: '只读 + MCP', en: 'Read-Only + MCP' },
    'asst.permFull': { zh: '允许执行/编辑', en: 'Allow Exec / Edit' },
    'asst.mcpBuiltin': { zh: '内置 AgentFlow MCP', en: 'Built-in AgentFlow MCP' },
    'asst.goLoginBtn': { zh: '去登录账号', en: 'Sign In' },
    'asst.chatHistory': { zh: '对话记录', en: 'Conversations' },
    'asst.newChatBtn': { zh: '+ 新建对话', en: '+ New Chat' },
    'asst.newChatTitle': { zh: '新对话', en: 'New Chat' },
    'asst.saveTplBtn': { zh: '+ 存为常用提示词', en: '+ Save as Prompt Template' },
    'asst.emptyHeroTitle': {
      zh: '直接调用本地 AI 工具 + 内置 AgentFlow MCP',
      en: 'Invoke Local AI CLI Tools + Built-in AgentFlow MCP',
    },
    'asst.emptyHeroDesc': {
      zh: '支持自由提问，或点击下方常用提示词快速查询项目进展、个人与团队日/周报、协作接力上下文。',
      en: 'Ask freely or pick a saved template below to query project progress, daily/weekly reports, or relay context.',
    },
    'asst.chatInputPlaceholder': {
      zh: '输入问题或固定指令，例如：请通过 MCP 查询我今天的工作进展并生成日报（Enter 发送，Shift+Enter 换行）',
      en: 'Ask a question or instruction, e.g. Query my progress today via MCP and draft a daily report (Enter to send, Shift+Enter for newline)',
    },
    'asst.sendBtn': { zh: '发送', en: 'Send' },
    'asst.abortBtn': { zh: '停止', en: 'Stop' },
    'asst.reportScopeLoading': {
      zh: '正在加载账号权限与可见范围...',
      en: 'Loading account permissions and data scope...',
    },
    'asst.daily.title': { zh: '定时日报', en: 'Scheduled Daily Report' },
    'asst.daily.desc': {
      zh: '每天定时汇总今日进展（管理员自动合并「个人 + 团队可见范围」）',
      en: 'Auto-summarize daily progress (admins combine personal + team scope automatically)',
    },
    'asst.daily.switchAria': { zh: '启用定时日报', en: 'Enable daily report schedule' },
    'asst.report.timeLabel': { zh: '生成时间', en: 'Run Time' },
    'asst.report.engineLabel': { zh: '执行引擎', en: 'Engine' },
    'asst.daily.workdays': {
      zh: '仅工作日（周一至周五）自动生成',
      en: 'Weekdays only (Mon–Fri)',
    },
    'asst.daily.promptHeadHtml': {
      zh: '固定提示词（支持变量 <code>{{date}}</code> <code>{{employee_name}}</code> <code>{{scope_label}}</code>，留空使用默认）',
      en: 'Prompt template (supports <code>{{date}}</code> <code>{{employee_name}}</code> <code>{{scope_label}}</code>; leave blank for default)',
    },
    'asst.report.resetBtn': { zh: '恢复默认', en: 'Reset Default' },
    'asst.report.notRunYet': { zh: '尚未定时生成', en: 'Not run yet' },
    'asst.daily.runBtn': { zh: '立即生成日报', en: 'Run Daily Now' },
    'asst.weekly.title': { zh: '定时周报', en: 'Scheduled Weekly Report' },
    'asst.weekly.desc': {
      zh: '每周固定时间生成本周总结（错过时间将在下次打开客户端时自动补跑）',
      en: 'Weekly summary on schedule (missed runs catch up automatically on next launch)',
    },
    'asst.weekly.switchAria': { zh: '启用定时周报', en: 'Enable weekly report schedule' },
    'asst.weekly.weekdayLabel': { zh: '星期', en: 'Day' },
    'asst.weekday.1': { zh: '每周一', en: 'Monday' },
    'asst.weekday.2': { zh: '每周二', en: 'Tuesday' },
    'asst.weekday.3': { zh: '每周三', en: 'Wednesday' },
    'asst.weekday.4': { zh: '每周四', en: 'Thursday' },
    'asst.weekday.5': { zh: '每周五', en: 'Friday' },
    'asst.weekday.6': { zh: '每周六', en: 'Saturday' },
    'asst.weekday.0': { zh: '每周日', en: 'Sunday' },
    'asst.weekly.promptHeadHtml': {
      zh: '固定提示词（支持变量 <code>{{week_range}}</code> <code>{{employee_name}}</code> <code>{{scope_label}}</code>，留空使用默认）',
      en: 'Prompt template (supports <code>{{week_range}}</code> <code>{{employee_name}}</code> <code>{{scope_label}}</code>; leave blank for default)',
    },
    'asst.weekly.runBtn': { zh: '立即生成周报', en: 'Run Weekly Now' },
    'asst.reports.readOnlyNoteHtml': {
      zh: '所有定时与手动报告均以「只读 + MCP 查询」模式运行，结果本地保存在 <code>~/.model-reporter/reports/</code>。',
      en: 'Scheduled and manual reports run in Read-Only + MCP mode and are saved locally under <code>~/.model-reporter/reports/</code>.',
    },
    'asst.saveScheduleBtn': { zh: '保存定时配置', en: 'Save Schedule' },
    'asst.history.title': { zh: '历史日 / 周报', en: 'Report History' },
    'asst.history.desc': {
      zh: '查看、复制或导出 Markdown 报告',
      en: 'View, copy, or export Markdown reports',
    },
    'asst.history.all': { zh: '全部', en: 'All' },
    'asst.history.daily': { zh: '日报', en: 'Daily' },
    'asst.history.weekly': { zh: '周报', en: 'Weekly' },
    'asst.history.copyMd': { zh: '复制 Markdown', en: 'Copy Markdown' },
    'asst.history.exportMd': { zh: '导出 .md', en: 'Export .md' },
    'asst.history.emptyPreview': {
      zh: '选择左侧一条报告预览详情，或点击上方「立即生成日报 / 周报」。',
      en: 'Select a report on the left to preview, or click Run Daily/Weekly Now above.',
    },

    // Tab 5: Settings
    'settings.account.title': { zh: '账号与服务端连接', en: 'Account & Server' },
    'settings.conn.checking': { zh: '检查中', en: 'Checking' },
    'settings.server.label': { zh: '服务地址', en: 'Server URL' },
    'settings.server.resetTitle': { zh: '恢复默认官方服务地址', en: 'Reset to default official server URL' },
    'settings.server.aria': { zh: '远端服务地址', en: 'Remote server URL' },
    'settings.account.org': { zh: '企业 / 组织', en: 'Organization' },
    'settings.account.identity': { zh: '汇报身份', en: 'Identity' },
    'settings.account.tools': { zh: '已连接工具', en: 'Connected Tools' },
    'settings.account.loginPending': {
      zh: '已在浏览器打开授权页面，请在网页中确认登录...',
      en: 'Authorization opened in your browser. Please confirm sign-in on the web page...',
    },
    'settings.account.openWebConsole': { zh: '打开团队控制台 ↗', en: 'Open Web Console ↗' },
    'settings.account.logout': { zh: '退出登录', en: 'Sign Out' },

    'settings.policy.title': { zh: '默认同步策略', en: 'Default Sync Policy' },
    'settings.policy.modeAskBadge': { zh: '询问模式', en: 'Ask Mode' },
    'settings.policy.switchAria': { zh: '上传模式', en: 'Upload mode' },
    'settings.policy.ask': { zh: '每次询问', en: 'Ask Every Time' },
    'settings.policy.auto': { zh: '自动同步', en: 'Auto Sync' },
    'settings.policy.manual': { zh: '仅手动', en: 'Manual Only' },
    'settings.policy.hintAsk': {
      zh: '未配置规则的项目将弹出确认卡片，避免隐私会话误上传。',
      en: 'Projects without a rule show a confirmation popup to prevent accidental uploads.',
    },
    'settings.policy.defaultAllowAsk': {
      zh: '弹窗询问时默认勾选「允许当前项目自动同步」',
      en: 'Pre-check "Auto-sync future sessions" in consent popups',
    },
    'settings.policy.pause1h': { zh: '暂停 1 小时', en: 'Pause 1h' },
    'settings.policy.resume': { zh: '恢复同步', en: 'Resume Sync' },

    'settings.queue.title': { zh: '本地离线上传队列', en: 'Local Offline Queue' },
    'settings.queue.desc': {
      zh: '网络波动或暂停恢复后，待发送事件将按序安全上传至服务端。',
      en: 'Queued events are uploaded safely in order once connectivity or sync resumes.',
    },
    'settings.queue.flush': { zh: '立即上传', en: 'Upload Now' },
    'settings.queue.clear': { zh: '清空队列', en: 'Clear Queue' },

    'settings.hooks.title': { zh: 'AI 工具连接管理', en: 'AI Tool Connections' },
    'settings.hooks.desc': {
      zh: '先检测本地 AI 编程助手安装与配置位置，再开启连接（支持国际版目录与自定义配置路径，新开终端/IDE 会话后生效）',
      en: 'Detect installed AI coding tools and config paths, then toggle hooks on (takes effect in new terminal/IDE sessions).',
    },
    'settings.hooks.scanBtn': { zh: '全盘扫描检测', en: 'Scan Machine' },
    'settings.hooks.connectAllBtn': { zh: '一键全部连接', en: 'Connect All' },

    'settings.privacy.title': {
      zh: '项目文件夹规则与自定义脱敏',
      en: 'Project Folder Rules & Custom Redaction',
    },
    'settings.privacy.desc': {
      zh: '白名单 / 询问 / 忽略目录规则、自定义敏感词库与脱敏实时测试',
      en: 'Allow / Ask / Ignore folder rules, custom sensitive terms, and live redaction testing',
    },
    'settings.privacy.rulesCountInit': { zh: '0 条规则', en: '0 rules' },
    'settings.privacy.termsCountInit': { zh: '0 条敏感词', en: '0 terms' },
    'settings.privacy.rulesTitle': {
      zh: '项目文件夹规则（白名单 / 询问 / 忽略）',
      en: 'Project Folder Rules (Allow / Ask / Ignore)',
    },
    'settings.privacy.rulesDesc': {
      zh: '按工作区路径前缀或项目 Key 匹配，精确控制每个仓库是否允许自动同步',
      en: 'Match by workspace path prefix or project key to control auto-sync per repository',
    },
    'settings.privacy.rulePathPlaceholder': {
      zh: '项目文件夹路径，例如 /Users/you/work/secret-repo',
      en: 'Project folder path, e.g. /Users/you/work/secret-repo',
    },
    'settings.privacy.browseBtn': { zh: '浏览...', en: 'Browse...' },
    'settings.privacy.ruleNamePlaceholder': {
      zh: '显示名称（可选）',
      en: 'Display name (optional)',
    },
    'settings.privacy.optAllow': { zh: '允许自动同步', en: 'Allow Auto-Sync' },
    'settings.privacy.optAsk': { zh: '每次询问', en: 'Ask Every Time' },
    'settings.privacy.optDeny': { zh: '一律忽略', en: 'Always Ignore' },
    'settings.privacy.addRuleBtn': { zh: '添加规则', en: 'Add Rule' },
    'settings.privacy.redactTitle': {
      zh: '自定义脱敏词库与实时测试',
      en: 'Custom Redaction Terms & Live Test',
    },
    'settings.privacy.redactDescHtml': {
      zh: '在内置 Token/密钥脱敏基础上，补充公司内网域名、客户名称或正则规则（前缀 <code>re:</code>）',
      en: 'Extend built-in secret redaction with internal domains, client names, or regex rules (prefix with <code>re:</code>)',
    },
    'settings.privacy.saveTermsBtn': { zh: '保存脱敏词库', en: 'Save Terms' },
    'settings.privacy.termsLabelHtml': {
      zh: '自定义敏感词（每行一条，正则请以 <code>re:</code> 开头）',
      en: 'Custom sensitive terms (one per line; prefix regex with <code>re:</code>)',
    },
    'settings.privacy.termsPlaceholder': {
      zh: '示例：\ninternal.secret.local\nACME-CORP-CONFIDENTIAL\nre:sk-[a-zA-Z0-9]{16,}',
      en: 'Examples:\ninternal.secret.local\nACME-CORP-CONFIDENTIAL\nre:sk-[a-zA-Z0-9]{16,}',
    },
    'settings.privacy.testLabel': { zh: '脱敏效果实时测试', en: 'Live Redaction Preview' },
    'settings.privacy.testInputPlaceholder': {
      zh: '粘贴一段包含密钥、内网域名或敏感词汇的文本...',
      en: 'Paste sample text containing keys, internal domains, or sensitive terms...',
    },
    'settings.privacy.testBtn': { zh: '测试脱敏效果', en: 'Test Redaction' },
    'settings.privacy.testHint': {
      zh: '将实时使用左侧词库预览脱敏结果',
      en: 'Previews redaction live using the terms on the left',
    },
    'settings.privacy.testWait': { zh: '等待测试...', en: 'Ready to test...' },

    // Settings Language + General Rows
    'settings.lang.title': { zh: '界面语言', en: 'Display Language' },
    'settings.lang.desc': {
      zh: '切换桌面控制中心与弹窗的显示语言（保存于本地，不依赖网络）',
      en: 'Choose the language for Control Center and popups (saved locally offline)',
    },
    'settings.lang.aria': { zh: '界面语言', en: 'Display language' },
    'settings.lang.auto': { zh: '跟随系统自动检测', en: 'Auto (Follow System)' },
    'settings.lang.zh': { zh: '简体中文', en: '简体中文' },
    'settings.lang.en': { zh: 'English', en: 'English' },

    'settings.autostart.title': { zh: '开机自启动', en: 'Launch at Login' },
    'settings.autostart.platformPrefix': { zh: '当前运行平台：', en: 'Platform: ' },
    'settings.autostart.descSuffix': {
      zh: ' · 开启后登录系统时将在顶部状态栏 / 右下角托盘静默驻留',
      en: ' · Runs silently in the menu bar / system tray on sign-in',
    },
    'settings.autostart.aria': { zh: '开机自动启动', en: 'Launch at login' },
    'settings.notifications.title': { zh: '系统通知', en: 'System Notifications' },
    'settings.notifications.desc': {
      zh: '收到团队接力、AI 助手回答完成或定时日/周报生成时发送系统桌面通知',
      en: 'Show desktop notifications for new team relays, AI Assistant replies, and scheduled reports',
    },
    'settings.notifications.aria': { zh: '系统桌面通知开关', en: 'Toggle desktop notifications' },
    'settings.version.title': { zh: '版本号', en: 'Version' },
    'settings.version.unchecked': { zh: '未检查', en: 'Not checked' },
    'settings.version.checkHint': {
      zh: '点击「检查更新」获取服务端最新发布版本',
      en: 'Click "Check Updates" to check the latest server release',
    },
    'settings.version.platformLabel': { zh: '平台：', en: 'Platform: ' },
    'settings.version.checkBtn': { zh: '检查更新', en: 'Check Updates' },
    'settings.version.applyBtn': { zh: '立即更新并重启', en: 'Update & Restart' },
    'settings.version.downloadBtn': { zh: '浏览器下载', en: 'Download in Browser' },
    'settings.version.releaseNotes': { zh: '更新日志 ↗', en: 'Changelog ↗' },
    'settings.version.preparing': { zh: '准备中...', en: 'Preparing...' },
    'settings.quit.title': { zh: '退出客户端', en: 'Quit Client' },
    'settings.quit.desc': {
      zh: '完全退出后台常驻与实时监控，随时可重新打开应用',
      en: 'Quit the background tray agent and real-time monitor completely',
    },
    'settings.quit.btn': { zh: '退出客户端', en: 'Quit Client' },

    // Drawer
    'drawer.kickerDefault': { zh: '会话详情', en: 'Session Detail' },
    'drawer.closeAria': { zh: '关闭抽屉', en: 'Close drawer' },

    // Share / Relay Wizard Modal
    'share.titleDefault': { zh: '发起接力', en: 'New Relay' },
    'share.stepperAria': { zh: '接力步骤', en: 'Relay wizard steps' },
    'share.step1': { zh: '方式与说明', en: 'Mode & Notes' },
    'share.step2': { zh: '识别与上传产物', en: 'Artifacts' },
    'share.step3': { zh: '选择目标人员', en: 'Recipients' },
    'share.picker.label': { zh: '选择要接力的项目或会话', en: 'Select project or sessions to relay' },
    'share.picker.placeholder': {
      zh: '搜索项目、工具、路径或会话标题...',
      en: 'Search project, agent, path, or session title...',
    },
    'share.upstreamSelectLabel': {
      zh: '本轮关联会话（沿用上游或选择我已同步的会话）',
      en: 'Linked session (keep upstream or choose one of your synced sessions)',
    },
    'share.modeLabel': { zh: '接力方式', en: 'Share Mode' },
    'share.modeAria': { zh: '接力方式', en: 'Share mode' },
    'share.modeRelayTitle': { zh: '团队 MCP 接力', en: 'Team MCP Relay' },
    'share.modeRelayBadge': { zh: '3 步', en: '3 steps' },
    'share.modeRelayDesc': {
      zh: '定向移交同事或部门，生成 MCP 接力提示词继承完整上下文',
      en: 'Hand off to teammates or departments with an MCP prompt carrying full context',
    },
    'share.modeLinkTitle': { zh: '免登录只读外链', en: 'Read-Only Share Link' },
    'share.modeLinkBadge': { zh: '2 步', en: '2 steps' },
    'share.modeLinkDesc': {
      zh: '生成脱敏只读分享链接，无需选人，确认产物后直接生成',
      en: 'Create a redacted read-only link without picking recipients',
    },
    'share.expiryLabel': { zh: '外链有效期', en: 'Link Expiration' },
    'share.expiry.24': { zh: '24 小时', en: '24 hours' },
    'share.expiry.168': { zh: '7 天', en: '7 days' },
    'share.expiry.720': { zh: '30 天', en: '30 days' },
    'share.expiry.0': { zh: '永久有效', en: 'Never expires' },
    'share.stageLabel': { zh: '接力阶段', en: 'Handoff Stage' },
    'share.stageAria': { zh: '交接阶段', en: 'Handoff stage' },
    'share.titleFieldLabel': { zh: '标题', en: 'Title' },
    'share.titleFieldPlaceholder': {
      zh: '简要描述当前进展或待接力问题',
      en: 'Briefly describe current progress or handoff goal',
    },
    'share.noteFieldLabel': {
      zh: '接力描述（已按阶段预设，可自由修改）',
      en: 'Handoff Notes (pre-filled per stage; editable)',
    },
    'share.resetTemplateBtn': { zh: '重置为当前阶段预设模板', en: 'Reset to Stage Template' },
    'share.noteFieldPlaceholder': {
      zh: '向接力同事或 AI 说明已完成部分、待接力事项与重点关注点...',
      en: 'Describe completed work, pending tasks, and key caveats for teammates or AI...',
    },
    'share.existingLinksLabel': {
      zh: '该会话已生成的有效外链',
      en: 'Active Share Links for This Session',
    },
    'share.analyze.title': {
      zh: '本地 Agent 智能识别本轮产物',
      en: 'Detect Deliverables with Local Agent',
    },
    'share.analyze.desc': {
      zh: '点击后以只读模式分析本轮阶段、说明与会话内容，自动勾选关键交付物并填写备注供您确认（不会直接发起流转）。',
      en: 'Analyzes session context in read-only mode to pre-select key deliverables and draft notes for your review.',
    },
    'share.analyze.engineAria': { zh: '选择本地 Agent 工具', en: 'Select local Agent CLI' },
    'share.analyze.btn': { zh: '⚡ 智能识别本轮产物', en: '⚡ Detect Deliverables' },
    'share.analyze.loginBtn': { zh: '终端登录', en: 'Terminal Sign-In' },
    'share.analyze.loginTitle': {
      zh: '打开本地终端登录所选 Agent',
      en: 'Open local terminal to sign in to selected Agent',
    },
    'share.analyze.progressDefault': {
      zh: '正在分析本轮会话与工作区产物...',
      en: 'Analyzing session context and workspace files...',
    },
    'share.analyze.abortBtn': { zh: '停止识别', en: 'Stop' },
    'share.localArtifacts.title': {
      zh: '本地候选产物（可勾选、修改备注或补充）',
      en: 'Local Artifact Candidates (check, edit notes, or add files)',
    },
    'share.localArtifacts.selectAll': { zh: '全选可用', en: 'Select All' },
    'share.localArtifacts.rescan': { zh: '重新扫描', en: 'Rescan' },
    'share.localArtifacts.scanning': {
      zh: '正在扫描当前会话关联产物...',
      en: 'Scanning local artifacts for this session...',
    },
    'share.dropzoneAria': { zh: '选择或拖拽其他本地文件', en: 'Select or drop local files' },
    'share.dropzoneHtml': {
      zh: '或拖拽其他本地文件到此处，或 <span class="link-like">点击选择文件</span>（支持多文件，单个 ≤ 50MB）',
      en: 'Drag and drop additional files here, or <span class="link-like">browse files</span> (≤ 50MB each)',
    },
    'share.recipients.noneSelected': {
      zh: '未指定对象（留空默认全团队可见）',
      en: 'No specific recipients (visible to entire team by default)',
    },
    'share.recipients.filterPlaceholder': {
      zh: '搜索同事姓名、邮箱或部门...',
      en: 'Search teammate name, email, or department...',
    },
    'share.recipients.loadingOrg': {
      zh: '加载组织架构与同事列表中...',
      en: 'Loading organization directory...',
    },
    'share.wizard.prev': { zh: '← 上一步', en: '← Back' },
    'share.wizard.next': { zh: '下一步 →', en: 'Next →' },
    'share.wizard.submitRelay': { zh: '发起团队接力', en: 'Send Team Relay' },

    // Delete Modal
    'deleteModal.title': { zh: '确认删除云端会话', en: 'Confirm Cloud Session Deletion' },
    'deleteModal.warning': {
      zh: '删除后将永久清除服务端该会话的所有事件记录，自动撤销关联的团队分享与只读外链，并标记本地策略避免再次自动重复上报。',
      en: 'Permanently removes all server events for this session, revokes linked team shares & read-only links, and marks the local policy to prevent re-uploading.',
    },
    'deleteModal.confirm': { zh: '确认永久删除', en: 'Delete Permanently' },

    // Onboarding Modal
    'ob.title': { zh: '欢迎使用 AgentFlow', en: 'Welcome to AgentFlow' },
    'ob.subtitle': {
      zh: '一步完成团队账号登录 · 自动连接本机 AI 工具并开启本地脱敏自动同步',
      en: 'One-step team sign-in · Auto-connect local AI tools with redacted auto-sync',
    },
    'ob.closeAria': { zh: '关闭登录引导', en: 'Close onboarding' },
    'ob.serverLabel': { zh: '服务端：', en: 'Server:' },
    'ob.step1BadgePending': { zh: '待授权', en: 'Pending' },
    'ob.editBtn': { zh: '修改', en: 'Edit' },
    'ob.saveAndTestBtn': { zh: '保存并测试', en: 'Save & Test' },
    'ob.collapseBtn': { zh: '收起', en: 'Hide' },
    'ob.browserLoginBtn': { zh: '打开浏览器一键授权登录', en: 'Sign In via Browser' },
    'ob.loginPendingHint': {
      zh: '浏览器授权页面已打开，请在网页完成登录；授权后将自动跳回并关闭本窗口，若未自动跳转可将网页授权码粘贴下方：',
      en: 'Browser sign-in page opened. Complete authorization there; this window closes automatically, or paste the one-time code below:',
    },
    'ob.toggleExchangeBtn': {
      zh: '已有网页授权码？手动输入',
      en: 'Have a web authorization code? Enter manually',
    },
    'ob.exchangePlaceholder': {
      zh: '粘贴网页授权码，例如 AF-XXXX-XXXX',
      en: 'Paste authorization code, e.g. AF-XXXX-XXXX',
    },
    'ob.exchangeAria': { zh: '网页一次性授权码', en: 'One-time web authorization code' },
    'ob.exchangeConfirmBtn': { zh: '确认授权', en: 'Verify Code' },
    'ob.quietNote': {
      zh: '默认启用本地敏感词脱敏、自动同步与后台托盘驻留，随时可在「设置」调整或忽略单个项目。',
      en: 'Local redaction, auto-sync, and tray mode are enabled by default. Adjust or ignore projects anytime in Settings.',
    },

    // Engine Install Modal
    'engInstall.title': { zh: '需要安装本地 AI 工具', en: 'Local AI Tool Installation Required' },
    'engInstall.subtitle': {
      zh: '安装并完成登录后，点击「重新检测」即可继续执行。',
      en: 'After installing and signing in, click "Re-detect" to continue.',
    },
    'engInstall.tabsAria': { zh: '切换本地引擎安装指引', en: 'Select local engine install guide' },
    'engInstall.cmdLabel': { zh: '终端安装命令', en: 'Terminal Install Command' },
    'engInstall.copyCmdBtn': { zh: '复制安装命令', en: 'Copy Command' },
    'engInstall.stepsLabel': { zh: '安装与配置步骤', en: 'Setup Instructions' },
    'engInstall.docLink': { zh: '查看官方文档 ↗', en: 'Official Docs ↗' },
    'engInstall.switchLabel': {
      zh: '或者直接切换至本机已安装引擎',
      en: 'Or switch to an installed local engine',
    },
    'engInstall.cancelBtn': { zh: '暂不安装', en: 'Not Now' },
    'engInstall.loginBtn': { zh: '打开终端登录', en: 'Open Terminal Login' },
    'engInstall.recheckBtn': { zh: '重新检测本地引擎', en: 'Re-detect Engines' },

    // Engine Login Modal
    'engLogin.title': { zh: '需要登录本地 AI 工具', en: 'Local AI Tool Sign-In Required' },
    'engLogin.subtitle': {
      zh: '可一键打开本地终端完成交互式登录授权，完成后点击「已完成登录，立即重试」。',
      en: 'Open your local terminal to complete interactive sign-in, then click "Signed In, Retry Now".',
    },
    'engLogin.heroTitle': { zh: '打开本机终端完成登录', en: 'Sign In via Local Terminal' },
    'engLogin.heroDesc': {
      zh: 'AgentFlow 将自动为您打开本地终端窗口并执行登录命令。',
      en: 'AgentFlow will open a terminal window and run the sign-in command.',
    },
    'engLogin.openTerminalBtn': { zh: '打开本地终端登录', en: 'Open Terminal Login' },
    'engLogin.cmdLabel': {
      zh: '终端登录命令（也可手动复制执行）',
      en: 'Terminal Sign-In Command (or copy & run manually)',
    },
    'engLogin.copyCmdBtn': { zh: '复制登录命令', en: 'Copy Command' },
    'engLogin.stepsLabel': { zh: '登录操作指引', en: 'Sign-In Steps' },
    'engLogin.switchLabel': {
      zh: '或者直接切换至其他已安装引擎',
      en: 'Or switch to another installed engine',
    },
    'engLogin.cancelBtn': { zh: '稍后再说', en: 'Later' },
    'engLogin.retryBtn': { zh: '已完成登录，立即重试', en: 'Signed In, Retry Now' },

    // Template Save Modal
    'tplSave.title': { zh: '存为常用提示词', en: 'Save Prompt Template' },
    'tplSave.desc': {
      zh: '保存后可直接在 AI 助手空白页或快捷栏一键复用',
      en: 'Reuse saved prompts from the AI Assistant home screen or quick bar',
    },
    'tplSave.nameLabel': { zh: '模板名称', en: 'Template Name' },
    'tplSave.namePlaceholder': { zh: '例如：今日工作日报汇总', en: 'e.g. Daily Work Summary' },
    'tplSave.descLabel': { zh: '简短说明（可选）', en: 'Short Description (optional)' },
    'tplSave.descPlaceholder': {
      zh: '例如：汇总今天的代码提交与协作进展',
      en: 'e.g. Summarize today’s commits and relay activity',
    },
    'tplSave.promptLabel': { zh: '提示词内容', en: 'Prompt Content' },
    'tplSave.promptPlaceholder': { zh: '输入常用提示词内容...', en: 'Enter prompt text...' },
    'tplSave.saveBtn': { zh: '保存模板', en: 'Save Template' },

    // MCP Auto-Configuration
    'settings.mcp.testBtn': { zh: '测试 MCP 连接', en: 'Test MCP Connection' },
    'settings.mcp.installAllBtn': { zh: '一键配置 MCP', en: 'Install All MCP' },
    'settings.mcp.installBannerBtn': { zh: '一键配置 MCP', en: 'Configure MCP' },
    'mcpPrompt.badge': { zh: '发现本地 AI 工具', en: 'AI Tools Detected' },
    'mcpPrompt.title': { zh: '一键配置 AgentFlow MCP', en: 'One-Click AgentFlow MCP Setup' },
    'mcpPrompt.subtitle': { zh: '检测到以下本地 AI 编程助手尚未配置或需要更新 AgentFlow MCP，勾选后即可自动写入，让助手直接检索团队会话与共享记忆。', en: 'The following local AI coding tools need AgentFlow MCP setup or an update. Select tools to configure so they can query team sessions and shared memory.' },
    'mcpPrompt.note': { zh: '写入前会自动生成 .bak 备份并采用 0600 权限保存；新开终端或重启对应 IDE 后生效。', en: 'Existing files are backed up (.bak) and saved with 0600 permissions. Open a new terminal or restart your IDE for changes to take effect.' },
    'mcpPrompt.laterBtn': { zh: '暂不配置', en: 'Not Now' },
    'mcpPrompt.installBtn': { zh: '一键安装选中项', en: 'Install Selected' },

    // Relay Chain & One-Click Launch
    'relayChain.viewDag': { zh: '图谱', en: 'DAG' },
    'relayChain.viewTimeline': { zh: '时间线', en: 'Timeline' },
    'relayLaunch.badge': { zh: '一键续跑', en: 'One-Click Resume' },
    'relayLaunch.title': { zh: '用目标 AI 工具继续此接力', en: 'Resume Relay in Target AI Tool' },
    'relayLaunch.dirLabel': { zh: '本地项目目录 *', en: 'Local Project Directory *' },
    'relayLaunch.dirPlaceholder': { zh: '请选择或输入目标项目文件夹路径', en: 'Select or enter target project directory' },
    'relayLaunch.createDirCheckbox': { zh: '目标文件夹不存在时自动创建', en: 'Auto-create folder if it does not exist' },
    'relayLaunch.initIdeCheckbox': { zh: '写入 .agentflow/relay-handoff.md（新目录同时执行 git init）', en: 'Write .agentflow/relay-handoff.md (run git init for new folder)' },
    'relayLaunch.browseBtn': { zh: '浏览目录', en: 'Browse' },
    'relayLaunch.agentLabel': { zh: '选择目标 AI 工具', en: 'Choose Target AI Tool' },
    'relayLaunch.ackCheckbox': { zh: '启动时自动确认接收该条接力', en: 'Mark this relay as accepted on launch' },
    'relayLaunch.note': { zh: '接力提示词会自动复制到剪贴板并保存到本地临时文件（0600 权限）；支持直接传入参数的 CLI 将自动注入提示词。', en: 'The relay prompt is auto-copied to your clipboard and saved to a 0600 temp file. Supported CLIs receive it automatically.' },
    'relayLaunch.copyOnlyBtn': { zh: '仅复制提示词', en: 'Copy Prompt Only' },
    'relayLaunch.launchBtn': { zh: '立即打开并续跑', en: 'Launch & Resume' },

    // Team Memory & Global Search
    'nav.memory': { zh: '知识库', en: 'Memory' },
    'nav.memory.title': { zh: '知识库 (⌘3)', en: 'Team Memory (⌘3)' },
    'memory.sub.knowledge': { zh: '团队知识库', en: 'Team Knowledge' },
    'memory.sub.search': { zh: '全局搜索 (FTS5)', en: 'Global Search (FTS5)' },
    'memory.newBtn': { zh: '+ 新建知识', en: '+ New Note' },
    'memory.searchPlaceholder': { zh: '搜索知识、会话摘要、报错信息、文件名或标签...', en: 'Search notes, session summaries, errors, files, or tags...' },
    'memory.cat.all': { zh: '全部分类', en: 'All Categories' },
    'memory.cat.decision': { zh: '架构决策 (ADR)', en: 'Decision (ADR)' },
    'memory.cat.sop': { zh: '排查 SOP', en: 'SOP' },
    'memory.cat.troubleshooting': { zh: '故障复盘', en: 'Troubleshooting' },
    'memory.cat.pattern': { zh: '最佳实践', en: 'Pattern' },
    'memory.cat.note': { zh: '经验笔记', en: 'Note' },
    'memory.agent.all': { zh: '全部工具', en: 'All Agents' },
    'memory.days.7': { zh: '最近 7 天', en: 'Last 7 days' },
    'memory.days.30': { zh: '最近 30 天', en: 'Last 30 days' },
    'memory.days.90': { zh: '最近 90 天', en: 'Last 90 days' },
    'memory.days.365': { zh: '最近 1 年', en: 'Last year' },
    'memory.searchBtn': { zh: '搜索', en: 'Search' },
    'memory.scopeLabel': { zh: '范围：', en: 'Scope:' },
    'memory.scope.knowledge': { zh: '团队知识', en: 'Knowledge' },
    'memory.scope.events': { zh: '会话记录', en: 'Work Logs' },
    'memory.scope.shares': { zh: '协作接力', en: 'Relays' },
    'memory.ownerScopeAria': { zh: '搜索视角', en: 'Search Scope' },
    'memory.ownerScopeMine': { zh: '我的', en: 'Mine' },
    'memory.ownerScopeTeam': { zh: '团队全部', en: 'Team All' },
    'memory.modal.badge': { zh: 'Team Memory', en: 'Team Memory' },
    'memory.modal.createTitle': { zh: '沉淀团队知识', en: 'Save Team Knowledge' },
    'memory.form.title': { zh: '标题 *', en: 'Title *' },
    'memory.form.titlePlaceholder': { zh: '例如：SQLite FTS5 中文检索方案', en: 'e.g. SQLite FTS5 CJK search strategy' },
    'memory.form.category': { zh: '分类', en: 'Category' },
    'memory.form.project': { zh: '关联项目', en: 'Project' },
    'memory.form.tags': { zh: '标签（逗号分隔）', en: 'Tags (comma-separated)' },
    'memory.form.summary': { zh: '一句话摘要', en: 'One-line Summary' },
    'memory.form.summaryPlaceholder': { zh: '留空将自动从正文提取摘要', en: 'Leave blank to auto-extract from content' },
    'memory.form.visibility': { zh: '可见范围', en: 'Visibility' },
    'memory.vis.enterprise': { zh: '全企业可见', en: 'Entire Enterprise' },
    'memory.vis.department': { zh: '仅本部门可见', en: 'My Department Only' },
    'memory.vis.share': { zh: '仅该接力参与人可见', en: 'Relay Participants Only' },
    'memory.vis.private': { zh: '仅自己可见', en: 'Private (Only Me)' },
    'memory.form.content': { zh: '正文内容（支持 Markdown）', en: 'Content (Markdown supported)' },
    'memory.form.contentPlaceholder': { zh: '记录背景、核心决策、排查步骤或关键结论...', en: 'Record context, decisions, runbook steps, or key takeaways...' },
    'memory.form.pin': { zh: '置顶到团队知识库顶部', en: 'Pin to top of Team Memory' },
    'memory.form.saveBtn': { zh: '保存到知识库', en: 'Save Note' },
    'memory.detail.openShare': { zh: '查看关联接力', en: 'Open Linked Relay' },
    'memory.detail.copyPrompt': { zh: '复制 MCP 提示词', en: 'Copy MCP Prompt' },
    'common.edit': { zh: '编辑', en: 'Edit' },

    // Confirm Modal
    'confirmModal.title': { zh: '确认操作', en: 'Confirm Action' },
  };

  function t(key, vars) {
    const entry = STATIC_DICT[key];
    if (!entry) return key;
    const tpl = currentLang === 'en' ? (entry.en ?? entry.zh ?? key) : (entry.zh ?? entry.en ?? key);
    return vars ? interpolate(tpl, vars) : tpl;
  }

  function applyDomI18n(root) {
    const doc = typeof document !== 'undefined' ? document : null;
    const scope = root || doc;

    if (doc) {
      if (doc.documentElement) {
        doc.documentElement.lang = currentLang;
      }
      doc.title = isConsentMode()
        ? (currentLang === 'en' ? 'AgentFlow · Session Sync Consent' : 'AgentFlow · 会话同步确认')
        : (currentLang === 'en'
            ? 'AgentFlow Desktop · Auto Sync & Smart Workspace'
            : 'AgentFlow 桌面端 · 无感同步与智能协作');
    }

    if (!scope || typeof scope.querySelectorAll !== 'function') return;

    const pick = (key) => {
      const entry = STATIC_DICT[key];
      if (!entry) return null;
      return currentLang === 'en' ? (entry.en ?? entry.zh ?? null) : (entry.zh ?? entry.en ?? null);
    };

    scope.querySelectorAll('[data-i18n]').forEach((node) => {
      const val = pick(node.dataset.i18n);
      if (val !== null) node.textContent = val;
    });
    scope.querySelectorAll('[data-i18n-html]').forEach((node) => {
      const val = pick(node.dataset.i18nHtml);
      if (val !== null) node.innerHTML = val;
    });
    scope.querySelectorAll('[data-i18n-placeholder]').forEach((node) => {
      const val = pick(node.dataset.i18nPlaceholder);
      if (val !== null) node.setAttribute('placeholder', val);
    });
    scope.querySelectorAll('[data-i18n-title]').forEach((node) => {
      const val = pick(node.dataset.i18nTitle);
      if (val !== null) node.setAttribute('title', val);
    });
    scope.querySelectorAll('[data-i18n-aria-label]').forEach((node) => {
      const val = pick(node.dataset.i18nAriaLabel);
      if (val !== null) node.setAttribute('aria-label', val);
    });

    const nextToggleLabel = currentLang === 'en' ? '中文' : 'EN';
    const nextToggleTitle = currentLang === 'en' ? '切换为简体中文' : 'Switch to English';
    scope.querySelectorAll('[data-lang-toggle]').forEach((btn) => {
      btn.setAttribute('title', nextToggleTitle);
      btn.setAttribute('aria-label', nextToggleTitle);
      const lbl = btn.querySelector('[data-lang-toggle-label]');
      if (lbl) {
        lbl.textContent = nextToggleLabel;
      }
    });

    const langSelect =
      typeof scope.getElementById === 'function'
        ? scope.getElementById('set-language-select')
        : scope.querySelector?.('#set-language-select');
    if (langSelect) {
      langSelect.value = currentPref;
    }
  }

  function syncFromBackend(payload, opts = {}) {
    if (!payload || typeof payload !== 'object') return currentLang;

    if (!opts.fromRemoteSave) {
      if (inFlightRemoteSaves > 0) return currentLang;
      if (opts.mutationSeq !== undefined && opts.mutationSeq !== mutationSeq) {
        return currentLang;
      }
      if (Date.now() - lastManualChangeAt < 800 && opts.force !== true) {
        return currentLang;
      }
    }

    const hasLang = Object.prototype.hasOwnProperty.call(payload, 'language');
    const hasResolved = Object.prototype.hasOwnProperty.call(payload, 'resolved_language');
    if (!hasLang && !hasResolved) return currentLang;

    const nextPref = hasLang ? (normalize(payload.language) || 'auto') : currentPref;
    const resolvedFromPayload = hasResolved ? normalize(payload.resolved_language) : '';
    const nextLang =
      resolvedFromPayload ||
      (nextPref === 'zh-CN' || nextPref === 'en' ? nextPref : detectBrowser());

    const changed = nextPref !== currentPref || nextLang !== currentLang;
    currentPref = nextPref;
    currentLang = nextLang;

    try {
      localStorage.setItem(STORAGE_KEY, nextPref);
      localStorage.setItem(RESOLVED_STORAGE_KEY, nextLang);
    } catch {
      // ignore storage errors
    }

    const docLangMismatch =
      typeof document !== 'undefined' && document.documentElement && document.documentElement.lang !== currentLang;
    if (changed || docLangMismatch) {
      applyDomI18n();
    }
    if (changed) {
      notifyListeners();
    }
    return currentLang;
  }

  async function setLanguage(pref, options = {}) {
    const persistRemote = options?.persistRemote !== false;
    const rawStr = String(pref || '').trim().toLowerCase();
    const nextPref = rawStr === 'auto' || rawStr === '' ? 'auto' : (normalize(pref) || 'auto');
    const nextLang = nextPref === 'auto' ? detectBrowser() : nextPref;

    mutationSeq += 1;
    const callSeq = mutationSeq;
    lastManualChangeAt = Date.now();

    const changed = nextPref !== currentPref || nextLang !== currentLang;
    currentPref = nextPref;
    currentLang = nextLang;

    try {
      localStorage.setItem(STORAGE_KEY, nextPref);
      localStorage.setItem(RESOLVED_STORAGE_KEY, nextLang);
    } catch {
      // ignore storage errors
    }

    if (typeof document !== 'undefined') {
      applyDomI18n();
    }
    if (changed) {
      notifyListeners();
    }

    if (!persistRemote || typeof fetch !== 'function') {
      return {
        ok: true,
        language: nextPref === 'auto' ? '' : nextPref,
        resolved_language: nextLang,
      };
    }

    inFlightRemoteSaves += 1;
    try {
      const headers = { 'Content-Type': 'application/json' };
      const token = getLocalToken();
      if (token) headers['X-Local-Token'] = token;

      const res = await fetch('/api/local/language', {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify({ language: nextPref === 'auto' ? 'auto' : nextPref }),
      });
      const text = await res.text();
      let data = {};
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = {};
        }
      }
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          error: data?.error || `HTTP ${res.status}`,
          language: nextPref === 'auto' ? '' : nextPref,
          resolved_language: nextLang,
        };
      }
      if (
        callSeq === mutationSeq &&
        (Object.prototype.hasOwnProperty.call(data, 'language') ||
          Object.prototype.hasOwnProperty.call(data, 'resolved_language'))
      ) {
        syncFromBackend(data, { fromRemoteSave: true, mutationSeq: callSeq });
      }
      return data;
    } catch (err) {
      return {
        ok: false,
        error: err?.message || 'network_error',
        language: nextPref === 'auto' ? '' : nextPref,
        resolved_language: nextLang,
      };
    } finally {
      inFlightRemoteSaves = Math.max(0, inFlightRemoteSaves - 1);
    }
  }

  function setLang(lang, options) {
    return setLanguage(lang, options);
  }

  function toggleLang(options) {
    const next = currentLang === 'en' ? 'zh-CN' : 'en';
    return setLanguage(next, options);
  }

  const api = {
    STORAGE_KEY,
    RESOLVED_STORAGE_KEY,
    STATIC_DICT,
    normalize,
    normalizeLang: normalize,
    detectBrowser,
    detectBrowserLang: detectBrowser,
    getPref,
    getLang,
    getLocale,
    getMutationSeq,
    isConsentMode,
    syncFromBackend,
    setLanguage,
    setLang,
    toggleLang,
    onChange,
    onLangChange: onChange,
    tr,
    tf,
    t,
    applyDomI18n,
    translateWorkSummary,
    translateStageLabel,
    translateModeHint,
    translateModeLabel,
    translateProjectName,
    translateDecision,
    translateScopeLabel,
    translateArtifactSource,
  };

  if (typeof window !== 'undefined') {
    window.AgentFlowI18n = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
