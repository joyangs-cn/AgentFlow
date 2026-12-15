(() => {
  'use strict';

  const AGENTS = [
    { id: 'claude-code', label: 'Claude Code' },
    { id: 'codex', label: 'Codex' },
    { id: 'antigravity', label: 'Antigravity' },
    { id: 'workbuddy', label: 'WorkBuddy' },
    { id: 'cursor', label: 'Cursor' },
  ];

  const AGENT_COLORS = {
    'claude-code': '#ea580c',
    antigravity: '#2563eb',
    codex: '#059669',
    cursor: '#7c3aed',
    workbuddy: '#0891b2',
  };

  const MODEL_COLORS = ['#2563eb', '#4f46e5', '#059669', '#d97706', '#0891b2', '#7c3aed', '#db2777'];

  const AGENT_LABEL_MAP = Object.fromEntries(AGENTS.map((a) => [a.id, a.label]));

  const VALID_TABS = new Set(['relay', 'sessions', 'overview', 'assistant', 'settings']);

  function normalizeTabName(raw) {
    const t = String(raw || '').trim();
    if (t === 'sync' || t === 'remote') return 'sessions';
    if (t === 'shares') return 'relay';
    if (t === 'privacy') return 'privacy';
    return VALID_TABS.has(t) ? t : 'relay';
  }

  const MODE_HINTS = {
    ask: '未配置规则的项目将弹出确认卡片，避免隐私会话误上传。',
    auto: '除明确设为“忽略”的项目外，捕获的会话将自动脱敏并加入上传队列。',
    manual: '已关闭实时连接自动/弹窗上报，仅通过“本地历史扫描同步”手动上传。',
  };

  const STAGE_LABELS = {
    general: '通用协作',
    product: '产品规划',
    design: '设计出图',
    dev: '开发实现',
    qa: '测试验收',
    ops: '发布运维',
  };

  const STAGE_HANDOFF_TEMPLATES = {
    product: [
      '本轮已完成需求梳理与方案定稿，现移交进入下一阶段。',
      '- 已完成：业务目标、核心流程及边界条件已明确',
      '- 待接力：请结合附带 PRD 与会话上下文推进设计 / 技术评审',
      '- 重点关注：核心异常流程与权限范围请优先确认',
    ].join('\n'),
    design: [
      '本轮已完成交互流程与视觉设计方案。',
      '- 已完成：核心页面布局、交互状态与规范说明已输出',
      '- 待接力：请对照设计稿与附带产物进入开发实现',
      '- 重点关注：空态/报错态及关键交互细节',
    ].join('\n'),
    dev: [
      '本轮已完成核心功能开发与本地自测。',
      '- 已完成：主要模块/接口改动与自测验证已收敛',
      '- 待接力：请重点开展联调、测试回归与边界验收',
      '- 重点关注：配置变更、数据结构变动及已知限制',
    ].join('\n'),
    qa: [
      '本轮已完成功能验证与缺陷整理。',
      '- 已完成：主流程与异常场景回归、问题清单已汇总',
      '- 待接力：请开发排查修复阻塞问题，或推进发布准备',
      '- 重点关注：高优问题的复现路径与验收标准',
    ].join('\n'),
    ops: [
      '本轮已完成上线部署 / 运维排查与核验。',
      '- 已完成：变更记录、环境配置与验证结论已整理',
      '- 待接力：请继续跟进线上监控观察或后续优化项',
      '- 重点关注：回滚预案、关键环境变量与告警指标',
    ].join('\n'),
    general: [
      '本轮已完成阶段性调研与处理，现将完整上下文移交继续推进。',
      '- 已完成：当前进展与排查结论见会话记录及附带产物',
      '- 待接力：请基于本轮上下文继续执行下一步工作',
      '- 重点关注：未决事项与阻塞点请优先核对',
    ].join('\n'),
  };

  const RECENT_RELAY_USERS_KEY = 'agentflow_recent_relay_users';

  function formatLocalYMD(dt) {
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const d = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function getLocalTodayYMD() {
    return formatLocalYMD(new Date());
  }

  function shiftLocalYMD(ymd, deltaDays) {
    const [y, m, d] = String(ymd || '').split('-').map(Number);
    const dt =
      Number.isFinite(y) && Number.isFinite(m) && Number.isFinite(d)
        ? new Date(y, m - 1, d)
        : new Date();
    dt.setDate(dt.getDate() + Number(deltaDays || 0));
    return formatLocalYMD(dt);
  }

  function computePresetRange(days) {
    const n = Math.max(1, Number(days || 1));
    const endDate = getLocalTodayYMD();
    const startDate = n === 1 ? endDate : shiftLocalYMD(endDate, -(n - 1));
    return { days: n, startDate, endDate };
  }

  const state = {
    token: '',
    mode: 'control', // 'consent' | 'control'
    activeTab: 'relay',
    consentSessionKey: '',
    consentSession: null,
    status: null,
    policy: null,
    pending: [],
    overview7d: null,
    relay: {
      subTab: 'received', // 'received' | 'sent' | 'links'
      receivedStatusTab: 'pending', // 'pending' | 'acknowledged' | 'handed_off' | 'ignored'
      stageFilter: '',
      query: '',
      receivedShares: [],
      sentShares: [],
      shareLinks: [],
      highlightShareId: '',
      highlightLinkId: '',
      highlightTimer: null,
      unackCount: 0,
      loading: false,
      loadedOnce: false,
      badgeFetching: false,
      autoArtifactJobs: new Map(),
    },
    sessions: {
      days: 7,
      startDate: '',
      endDate: '',
      agentFilter: '',
      projectFilter: '',
      statusFilter: 'all', // 'all' | 'synced' | 'partial' | 'unsynced'
      query: '',
      ownerScope: 'mine', // 'mine' | 'team'
      viewer: null,
      localRaw: [],
      remoteRaw: [],
      merged: [],
      selectedUids: new Set(),
      collapsedNodes: new Set(),
      expandedMembers: new Set(),
      expandedProjectLeaves: new Set(),
      projectNodes: new Map(),
      loading: false,
      loaded: false,
      remoteError: '',
    },
    remote: {
      viewer: null,
      colleagues: null,
    },
    shareModal: {
      step: 1, // 1 | 2 | 3
      mode: 'relay', // 'relay' | 'link'
      pickerMode: false,
      pickerQuery: '',
      pickerSessions: [],
      pickerLoading: false,
      pickedUids: new Set(),
      pickerProjectGroups: new Map(),
      pickerExpandedProjects: new Set(),
      sessionId: '',
      sessionIds: [],
      shareScope: 'session',
      projectKey: '',
      projectName: '',
      agentTypes: [],
      title: '',
      workspacePath: '',
      filesTouched: [],
      parentShare: null,
      upstreamConfig: null,
      mineSessions: [],
      stage: 'general',
      selectedUserIds: new Set(),
      selectedDeptIds: new Set(),
      recipientQuery: '',
      expandedDeptIds: new Set(),
      orgTreeInitDone: false,
      titleEdited: false,
      noteEditedByUser: false,
      localArtifacts: [],
      selectedPaths: new Map(),
      stagedFiles: [],
      analyzeEngine: '',
      analyzeJob: null,
      abortedAnalyzeJobIds: new Set(),
      _analyzeSeq: 0,
      analyzeSummary: '',
      analyzeError: '',
      submitting: false,
    },
    deleteModal: {
      sessionIds: [],
    },
    confirmModal: {
      open: false,
      busy: false,
      onConfirm: null,
    },
    onboarding: {
      dismissed: false,
      autoPrompted: false,
      autoCompletedSent: false,
      showServerEdit: false,
      showExchange: false,
      exchanging: false,
    },
    serverConfig: {
      setDirty: false,
      obDirty: false,
      saving: false,
    },
    analytics: {
      days: 7,
      scope: 'mine', // 'mine' | 'team'
      trendMetric: 'tokens', // 'tokens' | 'events' | 'cost'
      data: null,
      loading: false,
      error: '',
    },
    assistant: {
      initialized: false,
      subTab: 'chat', // 'chat' | 'reports'
      engines: [],
      mcp: null,
      roleContext: null,
      config: null,
      templates: [],
      defaultDailyPrompt: '',
      defaultWeeklyPrompt: '',
      selectedEngine: '',
      userPickedEngine: false,
      permissionMode: 'read-only',
      chats: [],
      activeChat: null,
      autoScroll: true,
      streamingRunId: '',
      streamingChatId: '',
      streamingMessageId: '',
      reports: [],
      reportFilter: 'all',
      activeReport: null,
      unreadReports: 0,
      installModal: {
        open: false,
        activeEngineId: '',
        pendingAction: null,
        checking: false,
        recheckNotice: '',
      },
      loginModal: {
        open: false,
        engineId: '',
        errorDetail: '',
        pendingAction: null,
        launching: false,
        terminalHint: '',
      },
    },
    update: {
      checking: false,
      applying: false,
      check: null,
      releaseNotes: null,
      progress: null,
      checkedOnce: false,
    },
    sse: null,
    sseState: {
      disconnected: false,
      timer: null,
      unloading: false,
    },
  };

  // =========================================================
  // Utilities
  // =========================================================
  function qs(id) {
    return document.getElementById(id);
  }

  function debounce(fn, delayMs = 180) {
    let timer = null;
    return (...args) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        fn(...args);
      }, delayMs);
    };
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function classifyProjectBinding(item) {
    const pk = String(item?.project_key || '').trim();
    const pkLower = pk.toLowerCase();
    const isTempSession = !pkLower || pkLower === 'general' || pkLower.startsWith('general:');
    const ws = String(item?.workspace_path || '').trim();
    const isBoundProject = !isTempSession && Boolean(ws || pk);
    return { isTempSession, isBoundProject };
  }

  function formatNumber(n) {
    return Number(n || 0).toLocaleString('zh-CN');
  }

  function formatCompactTokens(v) {
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n <= 0) return '0';
    if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
    return formatNumber(Math.round(n));
  }

  function formatUsd(v) {
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n <= 0) return '$0.00';
    if (n < 0.01) return `$${n.toFixed(4)}`;
    return `$${n.toFixed(2)}`;
  }

  function formatShortDate(ymd) {
    const parts = String(ymd || '').split('-');
    if (parts.length === 3) return `${Number(parts[1])}/${Number(parts[2])}`;
    return String(ymd || '');
  }

  function formatTime(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function formatFullTime(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('zh-CN', { hour12: false });
  }

  function agentLabel(agentType) {
    return AGENT_LABEL_MAP[agentType] || agentType || 'Unknown';
  }

  function agentBadgeHtml(agentType) {
    const safe = escapeHtml(agentType || 'unknown');
    return `<span class="agent-badge agent-${safe}">${escapeHtml(agentLabel(agentType))}</span>`;
  }

  function syncStatusBadgeHtml(status, policyDecision = '') {
    if (status === 'synced') {
      return '<span class="badge badge-success">已同步</span>';
    }
    if (status === 'partial') {
      return '<span class="badge badge-warn">有更新</span>';
    }
    if (policyDecision === 'deny') {
      return '<span class="badge badge-danger" title="该会话已被忽略或受目录忽略规则保护，不会自动上传；仍可手动同步">已忽略</span>';
    }
    return '<span class="badge badge-muted">未同步</span>';
  }

  function decisionLabel(decision) {
    if (decision === 'allow') return '允许自动同步';
    if (decision === 'deny') return '一律忽略';
    return '每次询问';
  }

  function decisionBadgeHtml(decision) {
    if (decision === 'allow') return '<span class="badge badge-success">允许自动同步</span>';
    if (decision === 'deny') return '<span class="badge badge-danger">一律忽略</span>';
    return '<span class="badge badge-warn">每次询问</span>';
  }

  function showToast(message, type = 'info') {
    const container = qs('toast-container');
    if (!container) return;
    const el = document.createElement('div');
    el.className = `toast ${type === 'success' ? 'toast-success' : type === 'error' ? 'toast-error' : ''}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3400);
  }

  async function copyToClipboard(text, successMsg = '已复制到剪贴板') {
    if (!text) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      showToast(successMsg, 'success');
    } catch (err) {
      showToast(`复制失败: ${err.message}`, 'error');
    }
  }

  function initToken() {
    const params = new URLSearchParams(window.location.search);
    const urlToken = (params.get('token') || '').trim();
    if (urlToken) {
      state.token = urlToken;
      try {
        sessionStorage.setItem('mr_local_token', urlToken);
      } catch {
        // ignore storage errors
      }
    } else {
      try {
        state.token = sessionStorage.getItem('mr_local_token') || '';
      } catch {
        state.token = '';
      }
    }
  }

  async function apiFetch(path, options = {}) {
    const headers = new Headers(options.headers || {});
    if (state.token) {
      headers.set('X-Local-Token', state.token);
    }
    if (options.body && typeof options.body === 'object' && !(options.body instanceof FormData)) {
      headers.set('Content-Type', 'application/json');
    }
    const fetchOpts = {
      method: options.method || 'GET',
      credentials: 'same-origin',
      headers,
      body:
        options.body && typeof options.body === 'object' && !(options.body instanceof FormData)
          ? JSON.stringify(options.body)
          : options.body,
    };
    if (options.signal) {
      fetchOpts.signal = options.signal;
    }

    const res = await fetch(path, fetchOpts);
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }
    if (!res.ok) {
      const msg = (data && (data.error || data.message)) || `请求失败 (${res.status})`;
      const err = new Error(msg);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data || {};
  }

  // =========================================================
  // SSE Real-time Event Stream
  // =========================================================
  function setSSEBannerVisible(visible) {
    state.sseState.disconnected = Boolean(visible);
    const banner = qs('sse-status-banner');
    if (banner) {
      banner.classList.toggle('is-hidden', !visible);
    }
  }

  function connectSSE() {
    if (state.sseState.timer) {
      clearTimeout(state.sseState.timer);
      state.sseState.timer = null;
    }
    if (state.sse) {
      try {
        state.sse.close();
      } catch {
        // ignore
      }
    }
    const sseUrl = state.token
      ? `/api/local/events?token=${encodeURIComponent(state.token)}`
      : '/api/local/events';
    const es = new EventSource(sseUrl);
    state.sse = es;

    es.onopen = () => {
      if (state.sseState.timer) {
        clearTimeout(state.sseState.timer);
        state.sseState.timer = null;
      }
      const wasDisconnected = state.sseState.disconnected;
      setSSEBannerVisible(false);
      if (wasDisconnected && state.mode === 'control') {
        refreshStatusAndPending();
      }
    };

    es.onerror = () => {
      if (state.mode !== 'control' || state.sseState.unloading) return;
      if (!state.sseState.timer && !state.sseState.disconnected) {
        state.sseState.timer = setTimeout(() => {
          state.sseState.timer = null;
          if (!state.sseState.unloading && state.sse === es && es.readyState !== EventSource.OPEN) {
            setSSEBannerVisible(true);
          }
        }, 1500);
      }
    };

    es.addEventListener('state_changed', () => {
      if (state.mode === 'control') {
        refreshStatusAndPending();
      }
    });

    es.addEventListener('consent_requested', (ev) => {
      let payload = {};
      try {
        payload = JSON.parse(ev.data || '{}');
      } catch {
        payload = {};
      }
      if (state.mode === 'consent') {
        if (payload.session_key) {
          state.consentSessionKey = payload.session_key;
          loadConsentSession(payload.session_key);
        }
      } else {
        refreshStatusAndPending();
        if (payload.project_name || payload.title) {
          showToast(`待确认会话：${payload.project_name || payload.title}`, 'info');
        }
      }
    });

    es.addEventListener('consent_resolved', (ev) => {
      let payload = {};
      try {
        payload = JSON.parse(ev.data || '{}');
      } catch {
        payload = {};
      }
      if (state.mode === 'consent') {
        if (!payload.session_key || payload.session_key === state.consentSessionKey) {
          handleConsentFinished();
        }
      } else {
        refreshStatusAndPending();
      }
    });

    es.addEventListener('auth_login_done', (ev) => {
      let payload = {};
      try {
        payload = JSON.parse(ev.data || '{}');
      } catch {
        payload = {};
      }
      const banner = qs('set-login-pending-banner');
      if (banner) banner.classList.add('is-hidden');
      const obHint = qs('ob-login-pending-hint');
      if (obHint) obHint.classList.add('is-hidden');
      if (payload.success === false) {
        showToast(payload.error || '浏览器授权登录失败', 'error');
        refreshStatusAndPending({ refresh: true });
      } else {
        handleAuthCompleted(payload.connected_agents);
      }
    });

    es.addEventListener('initial_sync_started', (ev) => {
      let payload = {};
      try {
        payload = JSON.parse(ev.data || '{}');
      } catch {
        payload = {};
      }
      showToast(`正在自动扫描并同步近 ${payload.days || 30} 天本地会话...`, 'info');
    });

    es.addEventListener('initial_sync_done', (ev) => {
      let payload = {};
      try {
        payload = JSON.parse(ev.data || '{}');
      } catch {
        payload = {};
      }
      if (payload.error) {
        showToast(`首次自动同步部分未完成：${payload.error}`, 'error');
      } else if (Number(payload.sessions_synced || 0) > 0) {
        showToast(`已自动同步近 ${payload.days || 30} 天 ${payload.sessions_synced} 个本地会话（${payload.events_uploaded || payload.events_queued || 0} 轮）`, 'success');
      }
      refreshStatusAndPending({ refresh: true });
      loadOverview7dStats();
      if (state.activeTab === 'sessions' || state.sessions.loaded) {
        loadUnifiedSessions({ quiet: true }).catch(() => {});
      }
      if (state.activeTab === 'overview') {
        loadOverviewAnalytics();
      }
    });

    es.addEventListener('open_window', (ev) => {
      if (state.mode !== 'control') return;
      let payload = {};
      try {
        payload = JSON.parse(ev.data || '{}');
      } catch {
        payload = {};
      }
      if (payload.tab) {
        const mapped = normalizeTabName(payload.tab);
        if (VALID_TABS.has(mapped) || mapped === 'privacy') {
          switchTab(mapped);
        }
      }
    });

    es.addEventListener('assistant_chat_delta', (ev) => {
      let payload = {};
      try {
        payload = JSON.parse(ev.data || '{}');
      } catch {
        payload = {};
      }
      handleAssistantChatDelta(payload);
    });

    es.addEventListener('assistant_chat_done', (ev) => {
      let payload = {};
      try {
        payload = JSON.parse(ev.data || '{}');
      } catch {
        payload = {};
      }
      handleAssistantChatDone(payload);
    });

    es.addEventListener('assistant_report_progress', (ev) => {
      let payload = {};
      try {
        payload = JSON.parse(ev.data || '{}');
      } catch {
        payload = {};
      }
      if (state.activeTab === 'assistant' && state.assistant.subTab === 'reports') {
        loadAssistantReports();
      }
      if (payload.title) {
        showToast(`正在生成：${payload.title}`, 'info');
      }
    });

    es.addEventListener('assistant_report_done', (ev) => {
      let payload = {};
      try {
        payload = JSON.parse(ev.data || '{}');
      } catch {
        payload = {};
      }
      if (payload.status === 'done') {
        showToast(`报告已生成：${payload.title || ''}`, 'success');
        if (state.activeTab !== 'assistant' || state.assistant.subTab !== 'reports') {
          state.assistant.unreadReports += 1;
          updateAssistantNavBadge();
        }
      } else {
        showToast(`报告生成失败：${payload.error || payload.title || ''}`, 'error');
      }
      if (state.assistant.initialized) {
        loadAssistantStatus(false);
        loadAssistantReports(payload.report_id || '');
      }
      if (
        payload.status === 'error' &&
        (payload.auth_required || looksLikeEngineAuthError(payload.error || '')) &&
        payload.triggered_by === 'manual'
      ) {
        openEngineLoginModal(payload.engine || state.assistant.selectedEngine, {
          errorDetail: payload.error || payload.auth_hint?.reason || '',
          pendingAction: {
            action: 'report',
            reportKind: payload.kind || 'daily',
          },
        });
      }
    });

    es.addEventListener('app_update_progress', (ev) => {
      let payload = {};
      try {
        payload = JSON.parse(ev.data || '{}');
      } catch {
        payload = {};
      }
      handleAppUpdateProgress(payload);
    });

    es.addEventListener('relay_analyze_progress', (ev) => {
      let payload = {};
      try {
        payload = JSON.parse(ev.data || '{}');
      } catch {
        payload = {};
      }
      handleRelayAnalyzeProgress(payload);
    });

    es.addEventListener('relay_analyze_done', (ev) => {
      let payload = {};
      try {
        payload = JSON.parse(ev.data || '{}');
      } catch {
        payload = {};
      }
      handleRelayAnalyzeDone(payload);
    });

    es.addEventListener('relay_artifacts_progress', (ev) => {
      let payload = {};
      try {
        payload = JSON.parse(ev.data || '{}');
      } catch {
        payload = {};
      }
      handleRelayArtifactsProgress(payload);
    });

    es.addEventListener('relay_artifacts_done', (ev) => {
      let payload = {};
      try {
        payload = JSON.parse(ev.data || '{}');
      } catch {
        payload = {};
      }
      handleRelayArtifactsDone(payload);
    });

    es.addEventListener('relay_received', (ev) => {
      let payload = {};
      try {
        payload = JSON.parse(ev.data || '{}');
      } catch {
        payload = {};
      }
      if (typeof payload.unacknowledged_count === 'number') {
        state.relay.unackCount = Number(payload.unacknowledged_count || 0);
        updateRelayBadges();
      } else {
        refreshRelayUnreadBadge();
      }
      const from = payload.latest_from ? `${payload.latest_from} 发来` : '收到';
      const title = payload.latest_title ? `：${payload.latest_title}` : '新的团队接力';
      showToast(`${from}接力${title}`, 'info');
      if (state.activeTab === 'relay' && isAccountLoggedIn()) {
        loadRelayReceivedShares(true);
      }
    });
  }

  // =========================================================
  // Consent Popup Mode (?view=consent&session_key=...)
  // =========================================================
  async function loadConsentSession(sessionKey) {
    try {
      const [statusData, pendingData] = await Promise.all([
        apiFetch('/api/local/status').catch(() => null),
        sessionKey
          ? apiFetch(`/api/local/pending/detail?session_key=${encodeURIComponent(sessionKey)}`).catch(() => null)
          : apiFetch('/api/local/pending').catch(() => null),
      ]);

      if (statusData) {
        state.status = statusData;
        state.policy = statusData.policy || state.policy;
      }

      let session = null;
      let totalPending = Number(statusData?.pending_count || 0);

      if (pendingData && pendingData.session) {
        session = pendingData.session;
        if (pendingData.policy) state.policy = pendingData.policy;
      } else if (pendingData && pendingData.session_key) {
        session = pendingData;
      } else if (pendingData && Array.isArray(pendingData.pending)) {
        state.pending = pendingData.pending;
        totalPending = pendingData.pending.length;
        session =
          pendingData.pending.find((item) => item.session_key === sessionKey) ||
          pendingData.pending[0] ||
          null;
      }

      if (!session && sessionKey) {
        // Fallback: check list if detail wasn't found
        const listRes = await apiFetch('/api/local/pending').catch(() => ({ pending: [] }));
        const list = Array.isArray(listRes.pending) ? listRes.pending : [];
        totalPending = list.length;
        session = list.find((item) => item.session_key === sessionKey) || list[0] || null;
      }

      renderConsentCard(session, totalPending);
    } catch (err) {
      showToast(`加载待确认会话失败: ${err.message}`, 'error');
      renderConsentCard(null, 0);
    }
  }

  function renderConsentCard(session, totalPending) {
    state.consentSession = session;
    const bodyEl = document.querySelector('.consent-body');
    const actionsEl = document.querySelector('.consent-actions');
    const emptyEl = qs('consent-empty-state');

    if (!session) {
      if (bodyEl) bodyEl.classList.add('is-hidden');
      if (actionsEl) actionsEl.classList.add('is-hidden');
      if (emptyEl) emptyEl.classList.remove('is-hidden');
      return;
    }

    if (bodyEl) bodyEl.classList.remove('is-hidden');
    if (actionsEl) actionsEl.classList.remove('is-hidden');
    if (emptyEl) emptyEl.classList.add('is-hidden');

    state.consentSessionKey = session.session_key;

    const agentEl = qs('consent-agent-badge');
    agentEl.className = `agent-badge agent-${session.agent_type || 'unknown'}`;
    agentEl.textContent = agentLabel(session.agent_type);

    const moreBadge = qs('consent-more-badge');
    if (totalPending > 1) {
      moreBadge.textContent = `队列中还有 ${totalPending - 1} 个`;
      moreBadge.classList.remove('is-hidden');
    } else {
      moreBadge.classList.add('is-hidden');
    }

    const sessionTitle = session.title || session.session_id || '新 AI 会话';
    qs('consent-session-title').textContent = sessionTitle;
    qs('consent-session-title').title = sessionTitle;
    qs('consent-event-badge').textContent = `第 ${Number(session.event_count || 1)} 条提示词`;

    const { isBoundProject } = classifyProjectBinding(session);

    const checkbox = qs('allow-project-checkbox');
    const checkboxLabel = qs('allow-project-label');
    const denyBtn = qs('consent-btn-deny');

    if (isBoundProject) {
      const folderName = readableProjectLabel(session, '未命名项目');
      qs('consent-project-name').textContent = folderName;
      const pathEl = qs('consent-workspace-path');
      pathEl.textContent = session.workspace_path || session.project_key;
      pathEl.title = session.workspace_path || session.project_key || '';
      if (checkboxLabel) {
        checkboxLabel.textContent = '允许此项目后续会话自动同步';
      }
      if (denyBtn) {
        denyBtn.textContent = '忽略项目';
      }
      checkbox.checked = state.policy ? state.policy.default_allow_project_box !== false : true;
    } else {
      qs('consent-project-name').textContent = readableProjectLabel(session, '临时会话');
      const pathEl = qs('consent-workspace-path');
      pathEl.textContent = '当前会话未关联本地项目文件夹';
      pathEl.title = '';
      if (checkboxLabel) {
        checkboxLabel.textContent = '允许所有临时会话自动同步';
      }
      if (denyBtn) {
        denyBtn.textContent = '忽略会话';
      }
      checkbox.checked = false;
    }
  }

  async function dismissConsentPopup() {
    try {
      await apiFetch('/api/local/pending/dismiss', {
        method: 'POST',
        body: { session_key: state.consentSessionKey || '' },
      });
    } catch {
      // ignore
    }
    try {
      window.webkit?.messageHandlers?.agentFlow?.postMessage({ action: 'closeConsent' });
    } catch {
      // ignore
    }
    try {
      window.close();
    } catch {
      // ignore
    }
  }

  async function resolveConsent(allowSession, projectDecision) {
    if (!state.consentSessionKey) return;
    setConsentButtonsDisabled(true);
    try {
      await apiFetch('/api/local/pending/resolve', {
        method: 'POST',
        body: {
          session_key: state.consentSessionKey,
          allow_session: allowSession,
          project_decision: projectDecision,
        },
      });
      await handleConsentFinished();
    } catch (err) {
      showToast(`提交确认失败: ${err.message}`, 'error');
    } finally {
      setConsentButtonsDisabled(false);
    }
  }

  async function handleConsentFinished() {
    try {
      const res = await apiFetch('/api/local/pending');
      const remaining = Array.isArray(res.pending) ? res.pending : [];
      if (remaining.length > 0) {
        renderConsentCard(remaining[0], remaining.length);
        return;
      }
    } catch {
      // ignore
    }
    await dismissConsentPopup();
    renderConsentCard(null, 0);
  }

  function setConsentButtonsDisabled(disabled) {
    ['consent-btn-allow', 'consent-btn-skip', 'consent-btn-deny', 'consent-btn-later'].forEach((id) => {
      const btn = qs(id);
      if (btn) btn.disabled = disabled;
    });
  }

  function bindConsentActions() {
    qs('consent-btn-allow')?.addEventListener('click', () => {
      const trustProject = qs('allow-project-checkbox')?.checked;
      resolveConsent(true, trustProject ? 'allow' : '');
    });
    qs('consent-btn-skip')?.addEventListener('click', () => {
      resolveConsent(false, '');
    });
    qs('consent-btn-deny')?.addEventListener('click', () => {
      const { isBoundProject } = classifyProjectBinding(state.consentSession);
      const applyProjectDeny = isBoundProject || Boolean(qs('allow-project-checkbox')?.checked);
      resolveConsent(false, applyProjectDeny ? 'deny' : '');
    });
    qs('consent-btn-later')?.addEventListener('click', async () => {
      await dismissConsentPopup();
      showToast('已保留在待确认列表，您可随时在控制中心处理', 'info');
    });
    qs('consent-open-main-btn')?.addEventListener('click', async () => {
      const handler = window.webkit?.messageHandlers?.agentFlow;
      if (handler) {
        try {
          handler.postMessage({ action: 'openMain', tab: 'overview' });
          return;
        } catch {
          // fallback below
        }
      }
      try {
        await apiFetch('/api/local/window/open', {
          method: 'POST',
          body: { tab: 'overview' },
        });
        try {
          window.close();
        } catch {
          // ignore
        }
        return;
      } catch {
        const tokenPart = state.token ? `?token=${encodeURIComponent(state.token)}` : '';
        window.location.href = `/${tokenPart}#overview`;
      }
    });
  }

  // =========================================================
  // Control Center Navigation & Global State
  // =========================================================
  function switchTab(tab) {
    const mapped = normalizeTabName(tab);
    const scrollPrivacy = mapped === 'privacy';
    const nextTab = scrollPrivacy ? 'settings' : mapped;
    state.activeTab = nextTab;

    document.querySelectorAll('.nav-item').forEach((btn) => {
      const active = btn.dataset.tab === nextTab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });

    VALID_TABS.forEach((key) => {
      const panel = qs(`tab-${key}`);
      if (panel) panel.classList.toggle('is-hidden', key !== nextTab);
    });

    try {
      const targetUrl = `${window.location.pathname}${window.location.search}#${scrollPrivacy ? 'privacy' : nextTab}`;
      history.replaceState(null, '', targetUrl);
    } catch {
      // ignore
    }

    if (nextTab === 'relay') {
      loadRelayTab();
    } else if (nextTab === 'sessions') {
      renderSessionsOwnerScopeBar();
      if (!state.sessions.loaded && !state.sessions.loading) {
        loadUnifiedSessions();
      }
    } else if (nextTab === 'overview') {
      refreshStatusAndPending();
      if (!state.overview7d) loadOverview7dStats();
      loadOverviewAnalytics();
    } else if (nextTab === 'assistant') {
      loadAssistantTab();
    } else if (nextTab === 'settings') {
      renderSettingsTab();
      if (scrollPrivacy) {
        const fold = qs('settings-rules-redact-fold');
        if (fold) fold.open = true;
        requestAnimationFrame(() => {
          (fold || qs('settings-privacy-section'))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      }
    }
  }

  async function refreshStatusAndPending(opts = {}) {
    try {
      const statusUrl = opts.refresh ? '/api/local/status?refresh=1' : '/api/local/status';
      const [statusData, pendingData] = await Promise.all([
        apiFetch(statusUrl),
        apiFetch('/api/local/pending').catch(() => ({ pending: [] })),
      ]);
      state.status = statusData;
      state.policy = statusData.policy || {};
      state.pending = Array.isArray(pendingData.pending) ? pendingData.pending : [];
      applyStatusPayload(statusData);
    } catch (err) {
      showToast(`刷新状态失败: ${err.message}`, 'error');
    }
  }

  function applyStatusPayload(st) {
    renderGlobalStatus();
    renderOverviewTab();
    renderOverviewSetupBanner();
    syncOnboardingModalState();
    maybeAutoOpenOnboarding();
    if (isAccountLoggedIn(st) && !state.policy?.onboarding_completed) {
      markOnboardingCompleted();
    }
    refreshRelayUnreadBadge();
    if (state.activeTab === 'relay') {
      const loggedIn = isAccountLoggedIn(st);
      qs('relay-offline-banner')?.classList.toggle('is-hidden', loggedIn);
      if (loggedIn && !state.relay.loadedOnce && !state.relay.loading) {
        loadRelayTab();
      }
    }
    if (state.activeTab === 'sessions') {
      renderSessionsOwnerScopeBar();
    }
    if (state.activeTab === 'overview' && isAccountLoggedIn(st) && !state.analytics.data && !state.analytics.loading) {
      loadOverviewAnalytics();
    }
    if (state.activeTab === 'settings') renderSettingsTab();
  }

  function isAccountLoggedIn(st = state.status) {
    return Boolean(st && (st.connected || st.auth_me?.authenticated));
  }

  function getInstalledHooksCount(st = state.status) {
    const hooks = Array.isArray(st?.hook_targets) ? st.hook_targets : [];
    return hooks.filter((h) => h.installed).length;
  }

  function isSetupNeeded(st = state.status) {
    return !isAccountLoggedIn(st);
  }

  async function markOnboardingCompleted() {
    if (state.policy?.onboarding_completed || state.onboarding.autoCompletedSent) return;
    state.onboarding.autoCompletedSent = true;
    try {
      const res = await apiFetch('/api/local/policy', {
        method: 'PUT',
        body: {
          ...(state.policy || {}),
          onboarding_completed: true,
        },
      });
      if (res && res.policy) {
        state.policy = res.policy;
      } else if (state.policy) {
        state.policy.onboarding_completed = true;
      }
    } catch {
      state.onboarding.autoCompletedSent = false;
    }
  }

  function renderOverviewSetupBanner() {
    const banner = qs('ov-setup-banner');
    if (!banner || !state.status) return;
    const needsSetup = !isAccountLoggedIn();
    banner.classList.toggle('is-hidden', !needsSetup);
    if (!needsSetup) return;

    qs('ov-setup-banner-title').textContent = '尚未完成团队账号登录';
    qs('ov-setup-banner-desc').textContent =
      '登录后将自动扫描连接本机已安装的 AI 工具，并默认开启本地脱敏自动同步。';
  }

  function getHookTargetInfo(target) {
    const hooks = Array.isArray(state.status?.hook_targets) ? state.status.hook_targets : [];
    return hooks.find((h) => h.target === target) || null;
  }

  function agentDefaultPathHint(target) {
    switch (target) {
      case 'workbuddy':
        return '自动识别国内版 ~/.workbuddy/settings.json、WorkBuddy AI 国际版 ~/.workbuddy-ai/settings.json、~/.codebuddy/settings.json，以及环境变量 WORKBUDDY_CONFIG_DIR / CODEBUDDY_CONFIG_DIR。若安装或配置在其他目录，可在下方手动指定。';
      case 'claude-code':
        return '默认配置为 ~/.claude/settings.json（支持环境变量 CLAUDE_CONFIG_DIR）；也可指定 Claude CLI / 扩展所在位置或自定义配置目录。';
      case 'codex':
        return '默认配置为 ~/.codex/hooks.json（支持环境变量 CODEX_HOME）；可指定 Codex 应用或自定义数据目录。';
      case 'antigravity':
        return '默认配置为 ~/.gemini/config/hooks.json（支持环境变量 ANTIGRAVITY_CONFIG_DIR / GEMINI_CONFIG_DIR）。';
      case 'cursor':
        return '默认配置为 ~/.cursor/hooks.json（支持环境变量 CURSOR_CONFIG_DIR）；也可指定 Cursor 安装位置或自定义配置目录。';
      default:
        return '可指定 AI 应用的可执行文件/安装目录，或直接指定配置目录 / JSON 配置文件。';
    }
  }

  function handleAuthCompleted(connectedAgents, { alreadyAuthenticated = false } = {}) {
    const list = Array.isArray(connectedAgents) ? connectedAgents.filter(Boolean) : [];
    const backdrop = qs('onboarding-backdrop');
    if (backdrop && !backdrop.classList.contains('is-hidden')) {
      closeOnboardingModal(true);
    }
    if (qs('ob-exchange-code-input')) qs('ob-exchange-code-input').value = '';
    setServerUrlHint(qs('ob-exchange-error'), '', '');
    qs('ob-login-pending-hint')?.classList.add('is-hidden');
    qs('set-login-pending-banner')?.classList.add('is-hidden');

    if (alreadyAuthenticated) {
      showToast('已确认授权并完成登录', 'success');
    } else if (list.length > 0) {
      showToast(`授权成功，已自动连接 ${list.length} 个 AI 工具`, 'success');
    } else {
      showToast('团队账号授权成功', 'success');
    }

    refreshStatusAndPending({ refresh: true }).then(() => {
      state.sessions.loaded = false;
      loadOverview7dStats();
      if (state.activeTab === 'relay') loadRelayTab();
      else if (state.activeTab === 'sessions') loadUnifiedSessions();
      else if (state.activeTab === 'overview') loadOverviewAnalytics();
      if (state.activeTab !== 'sessions') {
        loadUnifiedSessions({ quiet: true }).catch(() => {});
      }
    });
  }

  function syncOnboardingModalState() {
    const st = state.status;
    if (!st) return;

    const loggedIn = isAccountLoggedIn(st);
    const serverDisplay = qs('ob-server-url-display');
    if (serverDisplay) {
      serverDisplay.textContent = st.server_url || st.default_server_url || 'https://agent-reporter.modelpk.cn';
    }

    const s1Badge = qs('ob-step1-badge');
    if (s1Badge) {
      s1Badge.className = `badge ${loggedIn ? 'badge-success' : 'badge-warn'}`;
      s1Badge.textContent = loggedIn ? '✓ 已授权' : '待授权';
    }

    const loginBtn = qs('ob-browser-login-btn');
    if (loginBtn) {
      loginBtn.textContent = loggedIn ? '重新通过浏览器授权 / 切换账号' : '打开浏览器一键授权登录';
    }

    const summaryEl = qs('ob-login-account-summary');
    if (summaryEl) {
      if (loggedIn) {
        qs('ob-login-pending-hint')?.classList.add('is-hidden');
        const empName = st.employee?.name || st.auth_me?.user?.display_name || '';
        const orgName = st.org || st.auth_me?.user?.enterprise_id || '';
        summaryEl.textContent = `当前已授权：${empName || '团队账号'}${orgName ? ` (${orgName})` : ''}`;
        summaryEl.classList.remove('is-hidden');
      } else {
        summaryEl.textContent = '';
        summaryEl.classList.add('is-hidden');
      }
    }

    qs('ob-server-edit-row')?.classList.toggle('is-hidden', !state.onboarding.showServerEdit);
    qs('ob-exchange-wrap')?.classList.toggle('is-hidden', !state.onboarding.showExchange);

    syncServerUrlInputs(st, false);
  }

  function openOnboardingModal() {
    state.serverConfig.obDirty = false;
    state.onboarding.showServerEdit = false;
    state.onboarding.showExchange = false;
    state.onboarding.exchanging = false;
    setServerUrlHint(qs('ob-exchange-error'), '', '');
    syncOnboardingModalState();
    syncServerUrlInputs(state.status, true);
    const backdrop = qs('onboarding-backdrop');
    if (backdrop) {
      backdrop.classList.remove('is-hidden');
      backdrop.setAttribute('aria-hidden', 'false');
    }
  }

  function closeOnboardingModal(dismissed = false) {
    if (dismissed) {
      state.onboarding.dismissed = true;
      markOnboardingCompleted();
    }
    const backdrop = qs('onboarding-backdrop');
    if (backdrop) {
      backdrop.classList.add('is-hidden');
      backdrop.setAttribute('aria-hidden', 'true');
    }
  }

  async function submitOnboardingExchangeCode() {
    if (state.onboarding.exchanging) return;
    const inputEl = qs('ob-exchange-code-input');
    const errEl = qs('ob-exchange-error');
    const btnEl = qs('ob-exchange-code-btn');
    const rawCode = String(inputEl?.value || '').trim();
    if (!rawCode) {
      setServerUrlHint(errEl, '请输入网页授权成功后显示的授权码', 'error');
      inputEl?.focus();
      return;
    }

    state.onboarding.exchanging = true;
    setServerUrlHint(errEl, '', '');
    const origText = btnEl ? btnEl.textContent : '确认授权';
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = '验证中...';
    }
    try {
      const serverUrl = qs('ob-server-url-input')?.value?.trim() || '';
      const res = await apiFetch('/api/local/auth/exchange', {
        method: 'POST',
        body: {
          exchange_code: rawCode,
          ...(serverUrl ? { server_url: serverUrl } : {}),
        },
      });
      handleAuthCompleted(res?.connected_agents, {
        alreadyAuthenticated: Boolean(res?.already_authenticated),
      });
    } catch (err) {
      setServerUrlHint(errEl, err.message || '授权码验证失败，请核对后重试', 'error');
    } finally {
      state.onboarding.exchanging = false;
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = origText;
      }
    }
  }

  function maybeAutoOpenOnboarding() {
    if (state.mode !== 'control' || !state.status) return;
    if (state.onboarding.autoPrompted || state.onboarding.dismissed) return;
    if (isSetupNeeded(state.status)) {
      state.onboarding.autoPrompted = true;
      openOnboardingModal();
    }
  }

  function setServerUrlHint(hintEl, text = '', kind = '') {
    if (!hintEl) return;
    hintEl.textContent = text;
    hintEl.className = `server-url-hint${kind ? ` is-${kind}` : ''}${text ? '' : ' is-hidden'}`;
  }

  function syncServerUrlInputs(st = state.status, force = false) {
    if (!st) return;
    const serverUrl = String(st.server_url || '');
    const defaultUrl = String(st.default_server_url || 'https://agent-reporter.modelpk.cn');
    const pairs = [
      { el: qs('set-server-url-input'), dirtyKey: 'setDirty', hintEl: qs('set-server-url-hint') },
      { el: qs('ob-server-url-input'), dirtyKey: 'obDirty', hintEl: qs('ob-server-url-hint') },
    ];
    pairs.forEach(({ el, dirtyKey, hintEl }) => {
      if (!el) return;
      el.placeholder = defaultUrl;
      const focused = document.activeElement === el;
      if (force || (!focused && !state.serverConfig[dirtyKey])) {
        el.value = serverUrl;
      }
      if (st.server_url_env_override && hintEl && hintEl.classList.contains('is-hidden')) {
        setServerUrlHint(hintEl, '当前检测到环境变量 MODEL_REPORTER_SERVER_URL 覆盖', 'warn');
      }
    });
  }

  function resetRemoteViewsAfterServerSwitch() {
    state.overview7d = null;
    state.remote = { viewer: null, colleagues: null };
    state.relay.receivedShares = [];
    state.relay.sentShares = [];
    state.relay.shareLinks = [];
    state.relay.highlightShareId = '';
    state.relay.highlightLinkId = '';
    if (state.relay.highlightTimer) {
      clearTimeout(state.relay.highlightTimer);
      state.relay.highlightTimer = null;
    }
    state.relay.unackCount = 0;
    state.relay.loadedOnce = false;
    state.sessions.remoteRaw = [];
    state.sessions.loaded = false;
    state.sessions.remoteError = '';
    state.analytics.data = null;
    state.analytics.error = '';
    state.update.check = null;
    state.update.checkedOnce = false;
  }

  async function saveServerUrl({ inputEl, hintEl, saveBtn, resetDefault = false }) {
    if (state.serverConfig.saving) return;
    const raw = String(inputEl?.value || '').trim();
    if (!resetDefault) {
      if (!raw) {
        setServerUrlHint(hintEl, '请输入远端服务地址（例如 http://10.226.20.229:8787）', 'error');
        showToast('请输入远端服务地址', 'error');
        return;
      }
      if (!/^https?:\/\/\S+$/i.test(raw)) {
        setServerUrlHint(hintEl, '服务地址须以 http:// 或 https:// 开头', 'error');
        showToast('服务地址须以 http:// 或 https:// 开头', 'error');
        return;
      }
    }

    state.serverConfig.saving = true;
    const origText = saveBtn ? saveBtn.textContent : '';
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = '保存中...';
    }
    try {
      const res = await apiFetch('/api/local/auth/config', {
        method: 'POST',
        body: resetDefault ? { reset_default: true } : { server_url: raw },
      });
      state.serverConfig.setDirty = false;
      state.serverConfig.obDirty = false;
      const savedUrl = String(res?.config?.server_url || '');
      if (qs('set-server-url-input')) qs('set-server-url-input').value = savedUrl;
      if (qs('ob-server-url-input')) qs('ob-server-url-input').value = savedUrl;
      if (qs('ob-server-url-display')) qs('ob-server-url-display').textContent = savedUrl || 'https://agent-reporter.modelpk.cn';
      if (state.onboarding.showServerEdit) {
        state.onboarding.showServerEdit = false;
        qs('ob-server-edit-row')?.classList.add('is-hidden');
      }

      const verSuffix = res?.server_version ? ` (v${res.server_version})` : '';
      if (res?.server_reachable) {
        const msg = res.server_changed
          ? `已切换并连通服务端${verSuffix}，请重新授权登录`
          : `已保存并连通服务端${verSuffix}`;
        setServerUrlHint(qs('set-server-url-hint'), msg, 'ok');
        setServerUrlHint(qs('ob-server-url-hint'), msg, 'ok');
        showToast(msg, 'success');
      } else {
        const reason = res?.health_error || '请检查地址与网络';
        const msg = `已保存地址，但暂无法连通：${reason}`;
        setServerUrlHint(qs('set-server-url-hint'), msg, 'warn');
        setServerUrlHint(qs('ob-server-url-hint'), msg, 'warn');
        showToast(msg, 'info');
      }

      if (res?.server_changed) {
        resetRemoteViewsAfterServerSwitch();
      }
      await refreshStatusAndPending({ refresh: true });
      if (res?.server_changed) {
        if (state.activeTab === 'relay') loadRelayTab();
        else if (state.activeTab === 'sessions') loadUnifiedSessions();
        else if (state.activeTab === 'overview') loadOverviewAnalytics();
      }
    } catch (err) {
      setServerUrlHint(hintEl, err.message, 'error');
      showToast(`保存服务地址失败: ${err.message}`, 'error');
    } finally {
      state.serverConfig.saving = false;
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = origText;
      }
    }
  }

  async function triggerBrowserLogin(pendingHintEl, serverUrlOverride = '') {
    const trimmedUrl = String(serverUrlOverride || '').trim();
    if (trimmedUrl && !/^https?:\/\/\S+$/i.test(trimmedUrl)) {
      showToast('服务地址须以 http:// 或 https:// 开头', 'error');
      return;
    }
    try {
      await apiFetch('/api/local/auth/login/start', {
        method: 'POST',
        body: trimmedUrl ? { server_url: trimmedUrl } : {},
      });
      state.serverConfig.setDirty = false;
      state.serverConfig.obDirty = false;
      if (pendingHintEl) pendingHintEl.classList.remove('is-hidden');
      showToast('已在默认浏览器中打开授权页面', 'info');
    } catch (err) {
      showToast(`启动登录失败: ${err.message}`, 'error');
    }
  }

  function onAgentConnectionsChanged() {
    state.sessions.loaded = false;
    loadOverview7dStats();
    if (state.activeTab === 'sessions') {
      loadUnifiedSessions();
    }
  }

  async function toggleHookTarget(target, enabled, checkboxEl) {
    if (!target) return;
    const info = getHookTargetInfo(target);
    if (enabled && (!info || (!info.detected && !info.installed))) {
      if (checkboxEl) checkboxEl.checked = false;
      showToast(`未检测到 ${agentLabel(target)}，请先全盘扫描或手动指定应用/配置位置`, 'info');
      openAgentPathDrawer(target, { connectOnSave: true });
      return;
    }

    if (checkboxEl) checkboxEl.disabled = true;
    try {
      const endpoint = enabled ? '/api/local/hooks/install' : '/api/local/hooks/uninstall';
      await apiFetch(endpoint, {
        method: 'POST',
        body: { targets: [target] },
      });
      showToast(
        enabled
          ? `${agentLabel(target)} 已连接（新开终端/IDE 会话后生效）`
          : `已断开 ${agentLabel(target)} 连接`,
        'success'
      );
      await refreshStatusAndPending();
      onAgentConnectionsChanged();
    } catch (err) {
      if (checkboxEl) checkboxEl.checked = !enabled;
      showToast(`${enabled ? '连接' : '断开'} ${agentLabel(target)} 失败: ${err.message}`, 'error');
    } finally {
      if (checkboxEl) checkboxEl.disabled = false;
    }
  }

  async function runAgentScan(deep = true, btnEl = null) {
    const origText = btnEl ? btnEl.textContent : '';
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = deep ? '正在全盘扫描...' : '正在检测...';
    }
    try {
      const res = await apiFetch('/api/local/agents/detect', {
        method: 'POST',
        body: { deep },
      });
      if (state.status && Array.isArray(res?.hook_targets)) {
        state.status.hook_targets = res.hook_targets;
        applyStatusPayload(state.status);
      } else {
        await refreshStatusAndPending();
      }
      const count = Number(res?.detected_count || 0);
      showToast(`扫描完成：已检测到 ${count} 款本地 AI 工具`, count > 0 ? 'success' : 'info');
    } catch (err) {
      showToast(`扫描检测失败: ${err.message}`, 'error');
    } finally {
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = origText;
      }
    }
  }

  async function resetAgentPath(target) {
    if (!target) return;
    try {
      await apiFetch('/api/local/agents/config', {
        method: 'POST',
        body: { target, reset: true },
      });
      showToast(`已恢复 ${agentLabel(target)} 默认自动检测`, 'success');
      await refreshStatusAndPending();
      onAgentConnectionsChanged();
    } catch (err) {
      showToast(`恢复默认位置失败: ${err.message}`, 'error');
    }
  }

  function openAgentPathDrawer(target, opts = {}) {
    const info = getHookTargetInfo(target) || {};
    const label = agentLabel(target);
    const curApp = info.custom_app_path || info.app_path || '';
    const curCfg = info.custom_config_path || (info.detected ? info.config_path : '') || '';

    const bodyHtml = `
      <div class="info-banner" style="margin-bottom:12px;">
        <div style="flex:1;">${escapeHtml(agentDefaultPathHint(target))}</div>
        <button type="button" id="agent-path-autoscan-btn" class="btn btn-secondary btn-xs" style="flex-shrink:0;">全盘扫描</button>
      </div>

      <div class="form-field" style="margin-bottom:14px;">
        <label for="agent-path-app-input">应用安装位置（可执行文件 / .app / 安装目录）</label>
        <input type="text" id="agent-path-app-input" class="input mono" placeholder="例如: D:\\Software\\WorkBuddy AI\\WorkBuddy AI.exe 或 /Applications/WorkBuddy AI.app" value="${escapeHtml(curApp)}" />
        <div class="row-gap" style="margin-top:6px;">
          <button type="button" class="btn btn-ghost btn-xs" data-pick-kind="app" data-pick-target-input="agent-path-app-input">选择应用文件...</button>
          <button type="button" class="btn btn-ghost btn-xs" data-pick-kind="dir" data-pick-target-input="agent-path-app-input">选择安装目录...</button>
        </div>
      </div>

      <div class="form-field" style="margin-bottom:10px;">
        <label for="agent-path-cfg-input">配置目录或配置文件（.json）</label>
        <input type="text" id="agent-path-cfg-input" class="input mono" placeholder="例如: ${escapeHtml(info.config_path || '~/.workbuddy-ai/settings.json')}" value="${escapeHtml(curCfg)}" />
        <div class="row-gap" style="margin-top:6px;">
          <button type="button" class="btn btn-ghost btn-xs" data-pick-kind="dir" data-pick-target-input="agent-path-cfg-input">选择配置目录...</button>
          <button type="button" class="btn btn-ghost btn-xs" data-pick-kind="file" data-pick-target-input="agent-path-cfg-input">选择配置文件...</button>
        </div>
      </div>

      <div id="agent-path-error" class="info-banner is-hidden" style="background: var(--rose-soft); border-color: #fecaca; color: var(--rose); margin-top:10px;"></div>
    `;

    const footerHtml = `
      <div class="row-between" style="width:100%; gap:8px; flex-wrap:wrap;">
        <div>
          ${info.is_custom ? '<button type="button" id="agent-path-reset-btn" class="btn btn-ghost btn-sm">恢复自动检测</button>' : ''}
        </div>
        <div class="row-gap">
          <button type="button" id="agent-path-cancel-btn" class="btn btn-secondary btn-sm">取消</button>
          <button type="button" id="agent-path-save-btn" class="btn btn-secondary btn-sm">仅保存位置</button>
          <button type="button" id="agent-path-connect-btn" class="btn btn-primary btn-sm">保存并立即连接</button>
        </div>
      </div>
    `;

    openDrawer('工具位置与连接配置', `${label} · 位置检测与连接`, bodyHtml, footerHtml);

    const errBox = qs('agent-path-error');
    const showErr = (msg) => {
      if (!errBox) return;
      errBox.textContent = msg || '';
      errBox.classList.toggle('is-hidden', !msg);
    };

    qs('agent-path-cancel-btn')?.addEventListener('click', closeDrawer);

    qs('agent-path-autoscan-btn')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      await runAgentScan(true, btn);
      const updated = getHookTargetInfo(target);
      if (updated) {
        if (updated.app_path && qs('agent-path-app-input')) {
          qs('agent-path-app-input').value = updated.app_path;
        }
        if (updated.detected && updated.config_path && qs('agent-path-cfg-input')) {
          qs('agent-path-cfg-input').value = updated.config_path;
        }
      }
    });

    qs('drawer-body')?.querySelectorAll('[data-pick-kind]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const kind = btn.dataset.pickKind;
        const inputId = btn.dataset.pickTargetInput;
        const orig = btn.textContent;
        btn.disabled = true;
        btn.textContent = '选择中...';
        showErr('');
        try {
          const res = await apiFetch('/api/local/agents/pick-path', {
            method: 'POST',
            body: { kind, title: `${label} · ${orig.replace(/\.\.\.$/, '')}` },
          });
          if (!res.cancelled && res.path && qs(inputId)) {
            qs(inputId).value = res.path;
          }
        } catch (err) {
          showErr(`打开系统选择器失败，可直接手动粘贴路径: ${err.message}`);
        } finally {
          btn.disabled = false;
          btn.textContent = orig;
        }
      });
    });

    const submitConfig = async (connect, triggerBtn) => {
      const appPath = (qs('agent-path-app-input')?.value || '').trim();
      const cfgPath = (qs('agent-path-cfg-input')?.value || '').trim();
      if (!appPath && !cfgPath) {
        showErr('请至少填写或选择一个应用位置或配置位置');
        return;
      }
      showErr('');
      const orig = triggerBtn ? triggerBtn.textContent : '';
      if (triggerBtn) {
        triggerBtn.disabled = true;
        triggerBtn.textContent = connect ? '连接中...' : '保存中...';
      }
      try {
        await apiFetch('/api/local/agents/config', {
          method: 'POST',
          body: {
            target,
            app_path: appPath,
            config_path: cfgPath,
            connect,
          },
        });
        closeDrawer();
        showToast(
          connect ? `${label} 位置已保存并完成连接（新开会话后生效）` : `${label} 自定义位置已保存`,
          'success'
        );
        await refreshStatusAndPending();
      } catch (err) {
        showErr(err.message);
      } finally {
        if (triggerBtn) {
          triggerBtn.disabled = false;
          triggerBtn.textContent = orig;
        }
      }
    };

    qs('agent-path-save-btn')?.addEventListener('click', (ev) => submitConfig(false, ev.currentTarget));
    qs('agent-path-connect-btn')?.addEventListener('click', (ev) => submitConfig(true, ev.currentTarget));
    qs('agent-path-reset-btn')?.addEventListener('click', async () => {
      await resetAgentPath(target);
      closeDrawer();
    });

    if (opts.connectOnSave) {
      showErr(`未在默认路径发现 ${label}，请先「全盘扫描」或选择应用/配置位置后点击「保存并立即连接」。`);
    }
  }

  async function savePolicyPatch(patch, toastText = '同步策略已更新') {
    try {
      const res = await apiFetch('/api/local/policy', {
        method: 'PUT',
        body: {
          ...(state.policy || {}),
          ...patch,
        },
      });
      if (res && res.policy) {
        state.policy = res.policy;
      }
      if (toastText) showToast(toastText, 'success');
      refreshStatusAndPending();
    } catch (err) {
      showToast(`保存策略失败: ${err.message}`, 'error');
    }
  }

  async function toggleAutostart(enabled, checkboxEl) {
    try {
      await apiFetch('/api/local/autostart', {
        method: 'POST',
        body: { enabled },
      });
      showToast(enabled ? '已开启开机自启动' : '已关闭开机自启动', 'success');
      refreshStatusAndPending();
    } catch (err) {
      if (checkboxEl) checkboxEl.checked = !enabled;
      showToast(`设置自启动失败: ${err.message}`, 'error');
    }
  }

  function isPolicyPaused(policy) {
    if (!policy || !policy.paused_until) return false;
    const t = new Date(policy.paused_until).getTime();
    return !Number.isNaN(t) && t > Date.now();
  }

  function renderGlobalStatus() {
    const st = state.status || {};
    const policy = state.policy || {};
    const paused = isPolicyPaused(policy);
    const pendingCount = state.pending.length || Number(st.pending_count || 0);
    const queueCount = Number(st.queue_count || 0);

    const verEl = qs('sidebar-app-version');
    if (verEl) {
      verEl.textContent = st.version ? `v${st.version}` : 'v-';
    }
    const settingsNavLabel = qs('nav-settings-label');
    if (settingsNavLabel) {
      settingsNavLabel.textContent = st.version ? `设置(${st.version})` : '设置';
    }
    if (!state.update.checkedOnce && st.version) {
      state.update.checkedOnce = true;
      checkAppUpdate(false);
    }

    const acctBtn = qs('sidebar-account-btn');
    const acctDot = qs('sidebar-account-dot');
    const acctLabel = qs('sidebar-account-label');
    if (acctBtn && acctDot && acctLabel) {
      const loggedIn = isAccountLoggedIn(st);
      const authErr = !loggedIn && st.auth_error ? String(st.auth_error) : '';
      const displayName = st.employee?.name || st.org || '已登录';
      acctDot.className = `sidebar-account-dot ${loggedIn ? 'is-online' : authErr ? 'is-error' : 'is-offline'}`;
      acctLabel.textContent = loggedIn ? displayName : authErr ? '连接异常' : '点击登录';
      acctBtn.title = loggedIn
        ? `${displayName}${st.org && st.employee?.name ? ` · ${st.org}` : ''}（点击查看账号设置）`
        : authErr
          ? `连接异常：${authErr}`
          : '点击登录团队账号';
    }

    // Sidebar badges on Overview item
    const navPending = qs('nav-pending-badge');
    if (navPending) {
      if (pendingCount > 0) {
        navPending.textContent = String(pendingCount);
        navPending.classList.remove('is-hidden');
      } else {
        navPending.classList.add('is-hidden');
      }
    }

    const navQueue = qs('nav-queue-badge');
    if (navQueue) {
      if (queueCount > 0) {
        navQueue.textContent = String(queueCount);
        navQueue.title = `待发送队列: ${queueCount}`;
        navQueue.classList.remove('is-hidden');
      } else {
        navQueue.classList.add('is-hidden');
      }
    }

    // Overview pause banner
    const pausedBanner = qs('paused-banner');
    if (pausedBanner) {
      if (paused) {
        qs('paused-until-text').textContent = `已暂停至 ${formatTime(policy.paused_until)}`;
        pausedBanner.classList.remove('is-hidden');
      } else {
        pausedBanner.classList.add('is-hidden');
      }
    }
  }

  // =========================================================
  // Tab 1: Overview
  // =========================================================
  function renderOverviewTab() {
    const st = state.status || {};
    const policy = state.policy || {};
    const connected = Boolean(st.connected);
    const paused = isPolicyPaused(policy);
    const uploadMode = policy.upload_mode || 'ask';

    const authErr = !connected && st.auth_error ? String(st.auth_error) : '';
    const connBadge = qs('ov-conn-badge');
    if (connBadge) {
      connBadge.className = `badge ${connected ? 'badge-success' : authErr ? 'badge-danger' : 'badge-warn'}`;
      connBadge.textContent = connected ? '在线已连接' : authErr ? '连接异常' : '待认证/离线';
      connBadge.title = authErr;
    }

    const authErrBox = qs('ov-auth-error');
    if (authErrBox) {
      if (authErr) {
        authErrBox.textContent = `连接失败：${authErr}`;
        authErrBox.classList.remove('is-hidden');
      } else {
        authErrBox.textContent = '';
        authErrBox.classList.add('is-hidden');
      }
    }

    syncServerUrlInputs(st, false);
    if (qs('ov-org')) qs('ov-org').textContent = st.org || '-';
    if (qs('ov-employee')) {
      qs('ov-employee').textContent = st.employee?.name
        ? `${st.employee.name}${st.employee.department ? ` (${st.employee.department})` : ''}`
        : '未配置';
    }

    const hooks = Array.isArray(st.hook_targets) ? st.hook_targets : [];
    const installedHooks = hooks.filter((h) => h.installed).length;
    if (qs('ov-hooks-summary')) qs('ov-hooks-summary').textContent = `${installedHooks} / ${hooks.length || 5}`;

    // Upload Mode
    const modeLabelMap = { ask: '询问模式', auto: '自动模式', manual: '仅手动' };
    if (qs('ov-mode-badge')) qs('ov-mode-badge').textContent = modeLabelMap[uploadMode] || uploadMode;
    if (qs('ov-mode-hint')) qs('ov-mode-hint').textContent = MODE_HINTS[uploadMode] || '';
    document.querySelectorAll('#ov-mode-switch .seg-btn').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.mode === uploadMode);
    });
    qs('set-ask-remember-row')?.classList.toggle('is-hidden', uploadMode !== 'ask');

    qs('ov-pause-btn')?.classList.toggle('is-hidden', paused);
    qs('ov-resume-btn')?.classList.toggle('is-hidden', !paused);

    // Queue (auto-hide card when queue is empty)
    const queueCount = Number(st.queue_count || 0);
    if (qs('ov-queue-count')) qs('ov-queue-count').textContent = String(queueCount);
    qs('set-queue-card')?.classList.toggle('is-hidden', queueCount <= 0);

    // Pending cards (auto-hide entire card when empty)
    const pendingCard = qs('ov-pending-card');
    if (pendingCard) pendingCard.classList.toggle('is-hidden', state.pending.length === 0);
    if (qs('ov-pending-count-pill')) qs('ov-pending-count-pill').textContent = String(state.pending.length);
    const listEl = qs('ov-pending-list');
    if (!listEl) return;
    if (state.pending.length === 0) {
      listEl.innerHTML = '';
    } else {
      const defaultChecked = policy.default_allow_project_box !== false;
      listEl.innerHTML = state.pending
        .map((item) => {
          const safeKey = escapeHtml(item.session_key);
          const { isBoundProject: isBound } = classifyProjectBinding(item);
          const folder = escapeHtml(
            readableProjectLabel(item, isBound ? '未命名项目' : '临时会话')
          );
          const path = escapeHtml(isBound ? item.workspace_path || '-' : '临时会话');
          const prompt = escapeHtml(item.latest_prompt || item.first_prompt || item.title || '（无提示词预览）');
          const itemChecked = isBound && defaultChecked;
          return `
            <div class="pending-item" data-pending-key="${safeKey}" data-bound="${isBound ? '1' : '0'}">
              <div class="pending-item-top">
                <div class="row-gap">
                  ${agentBadgeHtml(item.agent_type)}
                  <strong>${folder}</strong>
                  ${item.model ? `<span class="model-chip">${escapeHtml(item.model)}</span>` : ''}
                  <span class="muted-meta">${Number(item.event_count || 1)} 条事件 · ${formatTime(item.updated_at || item.created_at)}</span>
                </div>
                <span class="mono muted-meta" title="${path}">${path}</span>
              </div>
              <pre class="pending-prompt">${prompt}</pre>
              <div class="row-between">
                <label class="inline-check">
                  <input type="checkbox" class="ov-pending-trust-cb" ${itemChecked ? 'checked' : ''} />
                  <span>${isBound ? '默认允许此项目自动同步' : '默认允许临时会话自动同步'}</span>
                </label>
                <div class="row-gap">
                  <button type="button" class="btn btn-primary btn-xs" data-ov-resolve="allow" data-key="${safeKey}">同步此会话</button>
                  <button type="button" class="btn btn-secondary btn-xs" data-ov-resolve="skip" data-key="${safeKey}">本次不同步</button>
                  <button type="button" class="btn btn-danger-outline btn-xs" data-ov-resolve="deny" data-key="${safeKey}">${isBound ? '忽略此项目' : '忽略此会话'}</button>
                </div>
              </div>
            </div>
          `;
        })
        .join('');
    }

    renderOverviewAnalytics();
  }

  async function loadOverview7dStats() {
    try {
      const range = computePresetRange(7);
      const res = await apiFetch('/api/local/sync/scan', {
        method: 'POST',
        body: {
          days: range.days,
          start_date: range.startDate,
          end_date: range.endDate,
          tz_offset: new Date().getTimezoneOffset(),
        },
      });
      state.overview7d = res;
      renderOverviewKpis();
    } catch (err) {
      const subEl = qs('ov-kpi-local-sub');
      if (subEl) subEl.textContent = `本地扫描失败：${err.message}`;
    }
  }

  async function loadOverviewAnalytics() {
    renderOverviewAnalyticsScope();
    if (!isAccountLoggedIn()) {
      state.analytics.data = null;
      state.analytics.error = '';
      renderOverviewAnalytics();
      return;
    }
    state.analytics.loading = true;
    state.analytics.error = '';
    try {
      const range = computePresetRange(state.analytics.days);
      const params = new URLSearchParams({
        days: String(range.days),
        start_date: range.startDate,
        end_date: range.endDate,
        tz_offset: String(new Date().getTimezoneOffset()),
        mine_only: state.analytics.scope === 'mine' ? '1' : '0',
      });
      const res = await apiFetch(`/api/local/remote/overview?${params.toString()}`);
      state.analytics.data = res || {};
      if (res?.viewer && !state.remote.viewer) {
        state.remote.viewer = res.viewer;
      }
      renderOverviewAnalytics();
    } catch (err) {
      state.analytics.error = err.message || '加载看板数据失败';
      renderOverviewAnalytics();
    } finally {
      state.analytics.loading = false;
    }
  }

  function renderOverviewAnalyticsScope() {
    const scopeEl = qs('ov-analytics-scope');
    if (!scopeEl) return;
    const admin = isAdminViewer();
    scopeEl.classList.toggle('is-hidden', !admin);
    if (!admin && state.analytics.scope !== 'mine') {
      state.analytics.scope = 'mine';
    }
    scopeEl.querySelectorAll('[data-analytics-scope]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.analyticsScope === state.analytics.scope);
    });
  }

  function renderOverviewAnalytics() {
    renderOverviewAnalyticsScope();
    const loggedIn = isAccountLoggedIn();
    qs('ov-analytics-offline')?.classList.toggle('is-hidden', loggedIn);

    const daysLabel = state.analytics.days === 1 ? '今天' : `近 ${state.analytics.days} 天`;
    const scopeLabel = state.analytics.scope === 'team' && isAdminViewer() ? '团队全局' : '个人消耗';
    const subtitleEl = qs('ov-analytics-subtitle');
    if (subtitleEl) {
      subtitleEl.textContent = `${daysLabel} · ${scopeLabel}统计与多端占比分析`;
    }

    renderOverviewKpis();
    const data = state.analytics.data;
    if (!loggedIn || !data) {
      const emptyMsg = !loggedIn
        ? '登录后展示云端消耗与占比分析'
        : state.analytics.error
          ? `加载失败：${state.analytics.error}`
          : '正在加载消耗统计...';
      if (qs('ov-trend-chart')) qs('ov-trend-chart').innerHTML = `<div class="chart-empty">${escapeHtml(emptyMsg)}</div>`;
      if (qs('ov-agent-chart')) qs('ov-agent-chart').innerHTML = `<div class="chart-empty">${escapeHtml(emptyMsg)}</div>`;
      if (qs('ov-model-chart')) qs('ov-model-chart').innerHTML = `<div class="chart-empty">${escapeHtml(emptyMsg)}</div>`;
      return;
    }

    renderOverviewTrendChart(data.daily_trend);
    renderOverviewAgentChart(data.by_agent);
    renderOverviewModelChart(data.by_model);
  }

  function renderOverviewKpis() {
    const loggedIn = isAccountLoggedIn();
    const s = state.analytics.data?.summary || {};
    const totalTokens = Number(s.total_tokens || 0);
    const inputTokens = Number(s.input_tokens || 0);
    const outputTokens = Number(s.output_tokens || 0);
    const cacheTokens = Number(s.cache_read_tokens || 0) + Number(s.cache_creation_tokens || 0);
    const cost = Number(s.estimated_cost_usd || 0);
    const activeProjects = Number(s.active_projects || 0);
    const totalSessions = Number(s.total_sessions || 0);
    const totalEvents = Number(s.total_events || 0);

    if (loggedIn && state.analytics.data) {
      const tokEl = qs('ov-kpi-tokens');
      tokEl.textContent = formatCompactTokens(totalTokens);
      tokEl.title = `精确总计: ${formatNumber(totalTokens)} tokens`;
      qs('ov-kpi-tokens-sub').textContent =
        `输入 ${formatCompactTokens(inputTokens)} · 输出 ${formatCompactTokens(outputTokens)} · 缓存 ${formatCompactTokens(cacheTokens)}`;

      qs('ov-kpi-cost').textContent = formatUsd(cost);
      qs('ov-kpi-cost-sub').textContent =
        totalEvents > 0 ? `平均每次交互 ${formatUsd(cost / totalEvents)}` : '按模型官方单价实时估算';

      qs('ov-kpi-projects').textContent = `${formatNumber(activeProjects)} 个项目`;
      qs('ov-kpi-projects-sub').textContent = `${formatNumber(totalSessions)} 个云端会话 · ${formatNumber(totalEvents)} 次交互`;
    } else {
      qs('ov-kpi-tokens').textContent = '-';
      qs('ov-kpi-tokens-sub').textContent = loggedIn ? '加载中...' : '未连接团队账号';
      qs('ov-kpi-cost').textContent = '-';
      qs('ov-kpi-cost-sub').textContent = '按模型官方单价实时估算';
      qs('ov-kpi-projects').textContent = '-';
      qs('ov-kpi-projects-sub').textContent = loggedIn ? '加载中...' : '登录后查看活跃项目';
    }

    // KPI #4: 7-day local sessions (always works offline)
    const localSessions = Array.isArray(state.overview7d?.sessions) ? state.overview7d.sessions : null;
    if (localSessions) {
      const localCount = localSessions.length;
      const unsyncedCount = localSessions.filter((item) => item.sync_status !== 'synced').length;
      qs('ov-kpi-local').textContent = `${formatNumber(localCount)} 个会话`;
      const subEl = qs('ov-kpi-local-sub');
      if (unsyncedCount > 0) {
        subEl.innerHTML = `<span>待同步 ${formatNumber(unsyncedCount)} 个</span> <button type="button" class="ov-kpi-link" data-kpi-goto-sync="1">前往同步 →</button>`;
      } else {
        subEl.textContent = '近 7 天会话已全部同步';
      }
    }
  }

  function getTrendMetricVal(item, metric) {
    if (metric === 'events') return Number(item.total_events ?? item.events ?? 0);
    if (metric === 'cost') return Number(item.estimated_cost_usd ?? item.cost_usd ?? 0);
    return Number(item.total_tokens ?? item.tokens ?? 0);
  }

  function formatTrendMetricVal(val, metric) {
    if (metric === 'events') return formatNumber(Math.round(val));
    if (metric === 'cost') return formatUsd(val);
    return formatCompactTokens(val);
  }

  function renderOverviewTrendChart(dailyTrend) {
    const container = qs('ov-trend-chart');
    if (!container) return;
    const list = Array.isArray(dailyTrend) ? dailyTrend : [];
    if (list.length === 0) {
      container.innerHTML = '<div class="chart-empty">当前时间窗口内暂无每日趋势数据</div>';
      return;
    }

    const metric = state.analytics.trendMetric || 'tokens';
    const width = 780;
    const height = 220;
    const pad = { top: 22, right: 18, bottom: 32, left: 56 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;

    const values = list.map((d) => getTrendMetricVal(d, metric));
    const rawMax = Math.max(...values, 0);
    const maxVal = rawMax > 0 ? rawMax * 1.15 : 1;
    const step = plotW / list.length;
    const barW = Math.min(34, Math.max(8, step * 0.54));

    const gridLines = [];
    for (let i = 0; i <= 4; i++) {
      const ratio = i / 4;
      const y = pad.top + plotH - ratio * plotH;
      const tickVal = maxVal * ratio;
      gridLines.push(`
        <line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${width - pad.right}" y2="${y.toFixed(1)}"
          stroke="#e2e8f0" stroke-dasharray="${i === 0 ? 'none' : '3 3'}" />
        <text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#64748b" font-size="11">
          ${escapeHtml(formatTrendMetricVal(tickVal, metric))}
        </text>
      `);
    }

    const linePoints = [];
    const bars = [];
    const labelStride = list.length > 16 ? Math.ceil(list.length / 10) : list.length > 10 ? 2 : 1;

    list.forEach((item, idx) => {
      const val = values[idx];
      const cx = pad.left + step * idx + step / 2;
      const barH = Math.max(val > 0 ? 3 : 0, (val / maxVal) * plotH);
      const x = cx - barW / 2;
      const y = pad.top + plotH - barH;
      linePoints.push(`${cx.toFixed(1)},${y.toFixed(1)}`);

      const showXLabel = idx % labelStride === 0 || idx === list.length - 1;
      const showValLabel = list.length <= 14 && val > 0;
      const dateText = formatShortDate(item.date || item.day);

      bars.push(`
        <g class="trend-bar-group" data-index="${idx}">
          <rect x="${(cx - step / 2).toFixed(1)}" y="${pad.top}" width="${step.toFixed(1)}" height="${plotH}"
            fill="transparent" style="cursor:pointer" />
          <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}"
            rx="4" fill="url(#ov-trend-bar-grad)" opacity="0.88" style="pointer-events:none" />
          <circle cx="${cx.toFixed(1)}" cy="${y.toFixed(1)}" r="3.2" fill="#1d4ed8" stroke="#ffffff" stroke-width="1.5"
            style="pointer-events:none" />
          ${showValLabel ? `<text x="${cx.toFixed(1)}" y="${Math.max(12, y - 7).toFixed(1)}" text-anchor="middle" fill="#334155" font-size="10" font-weight="600" style="pointer-events:none">${escapeHtml(formatTrendMetricVal(val, metric))}</text>` : ''}
          ${showXLabel ? `<text x="${cx.toFixed(1)}" y="${height - 10}" text-anchor="middle" fill="#64748b" font-size="11">${escapeHtml(dateText)}</text>` : ''}
        </g>
      `);
    });

    const polyline =
      list.length > 1
        ? `<polyline fill="none" stroke="#1d4ed8" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${linePoints.join(' ')}" style="pointer-events:none" />`
        : '';

    container.innerHTML = `
      <svg class="svg-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="每日消耗趋势图">
        <defs>
          <linearGradient id="ov-trend-bar-grad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#3b82f6" />
            <stop offset="100%" stop-color="#93c5fd" />
          </linearGradient>
        </defs>
        ${gridLines.join('')}
        ${bars.join('')}
        ${polyline}
      </svg>
      <div class="chart-tooltip is-hidden"></div>
    `;

    const tooltip = container.querySelector('.chart-tooltip');
    const svgEl = container.querySelector('svg');
    container.querySelectorAll('.trend-bar-group').forEach((g) => {
      g.addEventListener('mouseenter', () => {
        const idx = Number(g.dataset.index);
        const item = list[idx];
        if (!item || !tooltip || !svgEl) return;
        const tokens = Number(item.total_tokens ?? item.tokens ?? 0);
        const events = Number(item.total_events ?? item.events ?? 0);
        const cost = Number(item.estimated_cost_usd ?? item.cost_usd ?? 0);
        const dateStr = item.date || item.day || '';

        tooltip.innerHTML = `
          <div class="chart-tooltip-title">${escapeHtml(dateStr)}</div>
          <div>Token：<strong>${escapeHtml(formatNumber(tokens))}</strong></div>
          <div>交互：<strong>${escapeHtml(formatNumber(events))}</strong> 次</div>
          <div>费用：<strong>${escapeHtml(formatUsd(cost))}</strong></div>
        `;

        const rect = svgEl.getBoundingClientRect();
        const cxRatio = (pad.left + step * idx + step / 2) / width;
        const yRatio = (pad.top + plotH - (values[idx] / maxVal) * plotH) / height;
        tooltip.style.left = `${Math.min(Math.max(cxRatio * rect.width, 75), Math.max(75, rect.width - 75))}px`;
        tooltip.style.top = `${Math.max(yRatio * rect.height, 64)}px`;
        tooltip.classList.remove('is-hidden');
      });
      g.addEventListener('mouseleave', () => {
        tooltip?.classList.add('is-hidden');
      });
    });
  }

  function renderOverviewAgentChart(byAgent) {
    const container = qs('ov-agent-chart');
    if (!container) return;
    const list = Array.isArray(byAgent) ? byAgent : [];
    if (list.length === 0) {
      container.innerHTML = '<div class="chart-empty">暂无 AI 工具消耗占比数据</div>';
      return;
    }

    const totalTokens = list.reduce((acc, item) => acc + Number(item.total_tokens ?? item.tokens ?? 0), 0);
    const totalEvents = list.reduce((acc, item) => acc + Number(item.total_events ?? item.events ?? 0), 0);
    const useEvents = totalTokens === 0;
    const total = useEvents ? totalEvents : totalTokens;

    const r = 56;
    const cx = 80;
    const cy = 80;
    const circumference = 2 * Math.PI * r;
    let offset = 0;

    const slices = list.map((item) => {
      const agent = item.agent_type || item.agent;
      const val = Number(useEvents ? (item.total_events ?? item.events ?? 0) : (item.total_tokens ?? item.tokens ?? 0));
      const ratio = total > 0 ? val / total : 0;
      const len = ratio * circumference;
      const color = AGENT_COLORS[agent] || '#64748b';
      const circle = `
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${color}" stroke-width="20"
          stroke-dasharray="${len.toFixed(2)} ${circumference.toFixed(2)}"
          stroke-dashoffset="${(-offset).toFixed(2)}"
          transform="rotate(-90 ${cx} ${cy})" />
      `;
      offset += len;
      return circle;
    });

    const legend = list.map((item) => {
      const agent = item.agent_type || item.agent;
      const color = AGENT_COLORS[agent] || '#64748b';
      const tokens = Number(item.total_tokens ?? item.tokens ?? 0);
      const events = Number(item.total_events ?? item.events ?? 0);
      const val = useEvents ? events : tokens;
      const pct = total > 0 ? ((val / total) * 100).toFixed(1) : '0.0';
      return `
        <div class="legend-item">
          <div class="legend-left">
            <span class="legend-swatch" style="background:${color}"></span>
            ${agentBadgeHtml(agent)}
          </div>
          <div class="legend-right">
            <span>${escapeHtml(formatCompactTokens(tokens))}</span>
            <span>${escapeHtml(formatNumber(events))} 次</span>
            <strong>${pct}%</strong>
          </div>
        </div>
      `;
    });

    container.innerHTML = `
      <div class="donut-layout">
        <div class="donut-wrap">
          <svg width="160" height="160" viewBox="0 0 160 160" role="img" aria-label="AI 工具消耗占比环形图">
            <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#f1f5f9" stroke-width="20" />
            ${slices.join('')}
            <text x="${cx}" y="${cy - 4}" text-anchor="middle" fill="#0f172a" font-size="15" font-weight="700">
              ${escapeHtml(useEvents ? formatNumber(totalEvents) : formatCompactTokens(totalTokens))}
            </text>
            <text x="${cx}" y="${cy + 14}" text-anchor="middle" fill="#64748b" font-size="11">
              ${useEvents ? '总交互' : '总 Token'}
            </text>
          </svg>
        </div>
        <div class="legend-list">${legend.join('')}</div>
      </div>
    `;
  }

  function renderOverviewModelChart(byModel) {
    const container = qs('ov-model-chart');
    if (!container) return;
    const list = Array.isArray(byModel) ? byModel.slice(0, 6) : [];
    if (list.length === 0) {
      container.innerHTML = '<div class="chart-empty">暂无模型消耗占比数据</div>';
      return;
    }

    const maxTokens = Math.max(...list.map((m) => Number(m.total_tokens ?? m.tokens ?? 0)), 1);
    const totalTokens = list.reduce((acc, m) => acc + Number(m.total_tokens ?? m.tokens ?? 0), 0);

    const rows = list.map((item, idx) => {
      const modelName = item.model || 'unknown';
      const tokens = Number(item.total_tokens ?? item.tokens ?? 0);
      const cost = Number(item.estimated_cost_usd ?? item.cost_usd ?? 0);
      const widthPct = Math.max(4, (tokens / maxTokens) * 100);
      const sharePct = totalTokens > 0 ? ((tokens / totalTokens) * 100).toFixed(1) : '0.0';
      const color = MODEL_COLORS[idx % MODEL_COLORS.length];

      return `
        <div class="model-bar-row">
          <div class="model-bar-meta">
            <span class="model-name" title="${escapeHtml(modelName)}">${escapeHtml(modelName)}</span>
            <span class="model-stats">${escapeHtml(formatCompactTokens(tokens))} · ${sharePct}% · ${escapeHtml(formatUsd(cost))}</span>
          </div>
          <div class="model-bar-track">
            <div class="model-bar-fill" style="width:${widthPct.toFixed(1)}%; background:${color}"></div>
          </div>
        </div>
      `;
    });

    container.innerHTML = `<div class="model-bars">${rows.join('')}</div>`;
  }

  // =========================================================
  // Tab 2: Unified Sessions (Local + Cloud Merged)
  // =========================================================
  function isAdminViewer() {
    const viewer = state.sessions.viewer || state.remote.viewer;
    if (viewer && typeof viewer.is_admin === 'boolean') {
      return viewer.is_admin;
    }
    const role = String(state.status?.auth_me?.user?.role || '').toLowerCase();
    return ['super_admin', 'org_admin', 'enterprise_admin', 'dept_admin', 'admin'].includes(role);
  }

  function isSessionOwnedByViewer(s) {
    if (!s) return false;
    if (s.is_mine) return true;
    const viewer = state.sessions.viewer || state.remote.viewer || {};
    const empId = String(s.employee_id || '').trim();
    const email = String(s.employee_email || '').trim().toLowerCase();
    const name = String(s.employee_name || '').trim();
    if (viewer.employee_id && empId && empId === String(viewer.employee_id).trim()) return true;
    if (viewer.email && email && email === String(viewer.email).trim().toLowerCase()) return true;
    if (viewer.username && empId && empId.toLowerCase() === String(viewer.username).trim().toLowerCase()) return true;
    if (!empId && viewer.display_name && name && name === String(viewer.display_name).trim()) return true;
    return false;
  }

  function buildUnifiedSessionObject(local, remote) {
    const hasLocal = Boolean(local);
    const hasRemote = Boolean(remote);
    const localTurnCount = Number(local?.turn_count || 0);
    const remoteTurnCount = Number(remote?.total_events || 0);
    let syncStatus = 'unsynced';
    if (hasLocal && hasRemote) {
      if (
        local.sync_status === 'partial' ||
        (local.sync_status === 'unsynced' && remoteTurnCount > 0 && localTurnCount > remoteTurnCount)
      ) {
        syncStatus = 'partial';
      } else {
        syncStatus = 'synced';
      }
    } else if (!hasLocal && hasRemote) {
      syncStatus = 'synced';
    } else if (hasLocal && !hasRemote) {
      syncStatus = local.sync_status || 'unsynced';
    }

    const resolvedSyncedTurns =
      hasLocal && hasRemote
        ? Math.min(
            localTurnCount || remoteTurnCount,
            Math.max(
              Number(local?.synced_turns || 0),
              remoteTurnCount || (syncStatus === 'synced' ? localTurnCount : 0)
            )
          )
        : Number(local?.synced_turns ?? (hasRemote ? remoteTurnCount : 0));

    const localAct = String(local?.last_activity_at || '');
    const remoteAct = String(remote?.last_activity_at || '');
    const lastActivityAt =
      localAct && remoteAct
        ? localAct >= remoteAct
          ? localAct
          : remoteAct
        : localAct || remoteAct || '';

    const localTokens = Number(local?.tokens?.total_tokens || 0);
    const remoteTokens = Number(remote?.total_tokens || 0);
    const totalTokens = Math.max(localTokens, remoteTokens);

    const rawLocalProjName = String(local?.project_name || '').trim();
    const rawRemoteProjName = String(remote?.project_name || '').trim();
    const explicitProjName =
      (rawLocalProjName && !isGenericProjectName(rawLocalProjName) ? rawLocalProjName : '') ||
      (rawRemoteProjName && !isGenericProjectName(rawRemoteProjName) ? rawRemoteProjName : '');
    const unifiedWs = local?.workspace_path || remote?.workspace_path || '';
    const unifiedKey = local?.project_key || remote?.project_key || '';
    const isTempKey = unifiedKey === 'general' || unifiedKey.startsWith('general:');
    const fallbackProjName = explicitProjName
      ? ''
      : (!isTempKey ? basenameOfPath(unifiedWs) || basenameOfPath(unifiedKey) : '') ||
        rawLocalProjName ||
        rawRemoteProjName;

    return {
      uid: local ? local.session_key : `remote:${remote.session_id}`,
      session_key: local?.session_key || '',
      session_id: remote?.session_id || local?.session_id || '',
      agent_type: local?.agent_type || remote?.agent_type || 'unknown',
      title: local?.title || remote?.title || local?.first_prompt || remote?.session_id || '',
      first_prompt: local?.first_prompt || '',
      latest_summary: local?.latest_summary || remote?.latest_summary || '',
      model: local?.model || remote?.model || '',
      hasLocal,
      hasRemote,
      sync_status: syncStatus,
      workspace_path: unifiedWs,
      project_key: unifiedKey,
      project_name: explicitProjName || fallbackProjName,
      _hasExplicitProjectName: Boolean(explicitProjName),
      policy_decision: local?.policy_decision || '',
      files_touched: Array.isArray(local?.files_touched)
        ? local.files_touched
        : Array.isArray(remote?.files_touched)
          ? remote.files_touched
          : [],
      subagent_count: Number(local?.subagent_count ?? remote?.subagent_count ?? 0),
      turn_count: Number(local?.turn_count ?? remote?.total_events ?? 0),
      synced_turns: resolvedSyncedTurns,
      active_share_count: Number(remote?.active_share_count || 0),
      active_link_count: Number(remote?.active_link_count || 0),
      employee_name: remote?.employee_name || '',
      employee_id: remote?.employee_id || '',
      employee_email: remote?.employee_email || '',
      department: remote?.department || '',
      is_mine: hasLocal ? true : isSessionOwnedByViewer(remote),
      total_tokens: totalTokens,
      tokens: local?.tokens || { total_tokens: totalTokens },
      last_activity_at: lastActivityAt,
    };
  }

  function mergeLocalAndRemoteSessions(localList, remoteList, ownerScope = 'mine') {
    const locals = Array.isArray(localList) ? localList : [];
    const remotes = Array.isArray(remoteList) ? remoteList : [];
    const matchedRemoteIdx = new Set();

    // Index remote sessions belonging to viewer for fast matching
    const byAgentAndId = new Map();
    const bySessionId = new Map();
    remotes.forEach((r, idx) => {
      const canMatch = ownerScope === 'mine' || isSessionOwnedByViewer(r);
      if (!canMatch) return;
      const sid = String(r.session_id || '').trim();
      const agent = String(r.agent_type || '').trim();
      if (sid && agent) {
        const key = `${agent}::${sid}`;
        if (!byAgentAndId.has(key)) byAgentAndId.set(key, idx);
      }
      if (sid && !bySessionId.has(sid)) {
        bySessionId.set(sid, idx);
      }
    });

    const merged = [];
    for (const local of locals) {
      const sid = String(local.session_id || '').trim();
      const agent = String(local.agent_type || '').trim();
      let matchIdx = -1;
      if (sid && agent) {
        const idx = byAgentAndId.get(`${agent}::${sid}`);
        if (idx !== undefined && !matchedRemoteIdx.has(idx)) {
          matchIdx = idx;
        }
      }
      if (matchIdx < 0 && sid) {
        const idx = bySessionId.get(sid);
        if (idx !== undefined && !matchedRemoteIdx.has(idx)) {
          matchIdx = idx;
        }
      }
      let remote = null;
      if (matchIdx >= 0) {
        matchedRemoteIdx.add(matchIdx);
        remote = remotes[matchIdx];
      }
      merged.push(buildUnifiedSessionObject(local, remote));
    }

    remotes.forEach((r, idx) => {
      if (matchedRemoteIdx.has(idx)) return;
      merged.push(buildUnifiedSessionObject(null, r));
    });

    merged.sort((a, b) =>
      String(b.last_activity_at || '').localeCompare(String(a.last_activity_at || ''))
    );
    return merged;
  }

  function renderSessionsOwnerScopeBar() {
    const bar = qs('sessions-owner-scope-bar');
    if (!bar) return;
    const admin = isAdminViewer();
    bar.classList.toggle('is-hidden', !admin);
    if (!admin && state.sessions.ownerScope !== 'mine') {
      state.sessions.ownerScope = 'mine';
    }
    bar.querySelectorAll('[data-sessions-scope]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.sessionsScope === state.sessions.ownerScope);
    });
  }

  function renderSessionsRemoteHint() {
    const hintEl = qs('sessions-remote-hint');
    if (!hintEl) return;
    if (!isAccountLoggedIn()) {
      hintEl.innerHTML = `
        <span>未登录团队账号，当前仅展示本地会话；登录后可自动合并云端会话并发起接力。</span>
        <button type="button" id="sessions-hint-login-btn" class="btn btn-primary btn-xs">通过浏览器一键授权</button>
      `;
      hintEl.classList.remove('is-hidden');
      qs('sessions-hint-login-btn')?.addEventListener('click', () => {
        triggerBrowserLogin(qs('set-login-pending-banner'));
      });
      return;
    }
    if (state.sessions.remoteError) {
      hintEl.innerHTML = `<span>云端会话加载失败（${escapeHtml(state.sessions.remoteError)}），当前仅展示本地会话。</span>`;
      hintEl.classList.remove('is-hidden');
      return;
    }
    hintEl.innerHTML = '';
    hintEl.classList.add('is-hidden');
  }

  async function loadUnifiedSessions({ quiet = false } = {}) {
    const refreshBtn = qs('sessions-refresh-btn');
    if (refreshBtn) refreshBtn.disabled = true;
    state.sessions.loading = true;
    state.sessions.remoteError = '';
    renderSessionsOwnerScopeBar();

    const listEl = qs('sessions-tree-list');
    if (listEl) {
      listEl.innerHTML = '<div class="empty-state">正在并行扫描本地与云端会话，请稍候...</div>';
    }

    try {
      const tzOffset = new Date().getTimezoneOffset();
      const scanPromise = apiFetch('/api/local/sync/scan', {
        method: 'POST',
        body: {
          days: state.sessions.days,
          start_date: state.sessions.startDate,
          end_date: state.sessions.endDate,
          tz_offset: tzOffset,
        },
      });

      const loggedIn = isAccountLoggedIn();
      let remotePromise = Promise.resolve({ sessions: [] });
      if (loggedIn) {
        const params = new URLSearchParams();
        if (state.sessions.startDate && state.sessions.endDate) {
          params.set('start_date', state.sessions.startDate);
          params.set('end_date', state.sessions.endDate);
        } else {
          params.set('days', String(state.sessions.days || 7));
        }
        params.set('tz_offset', String(tzOffset));
        params.set('mine_only', state.sessions.ownerScope === 'mine' ? '1' : '0');
        params.set('limit', state.sessions.ownerScope === 'team' ? '500' : '200');
        remotePromise = apiFetch(`/api/local/remote/sessions?${params.toString()}`).catch((err) => {
          state.sessions.remoteError = err.message || '请求失败';
          return { sessions: [] };
        });
      }

      const [scanRes, remoteRes] = await Promise.all([scanPromise, remotePromise]);
      if (scanRes.start_date && !state.sessions.startDate && qs('sessions-start-date')) {
        qs('sessions-start-date').value = scanRes.start_date;
      }
      if (scanRes.end_date && !state.sessions.endDate && qs('sessions-end-date')) {
        qs('sessions-end-date').value = scanRes.end_date;
      }

      if (remoteRes?.viewer) {
        state.sessions.viewer = remoteRes.viewer;
        state.remote.viewer = remoteRes.viewer;
      }
      state.sessions.localRaw = Array.isArray(scanRes?.sessions) ? scanRes.sessions : [];
      state.sessions.remoteRaw = Array.isArray(remoteRes?.sessions) ? remoteRes.sessions : [];
      state.sessions.merged = mergeLocalAndRemoteSessions(
        state.sessions.localRaw,
        state.sessions.remoteRaw,
        state.sessions.ownerScope
      );
      state.sessions.loaded = true;

      // Prune stale selections
      const validUids = new Set(state.sessions.merged.map((s) => s.uid));
      for (const uid of Array.from(state.sessions.selectedUids)) {
        if (!validUids.has(uid)) state.sessions.selectedUids.delete(uid);
      }

      renderSessionsOwnerScopeBar();
      renderSessionsRemoteHint();
      renderSessionsFilters();
      renderUnifiedSessionList();
    } catch (err) {
      if (listEl) {
        listEl.innerHTML = `<div class="empty-state">加载会话失败：${escapeHtml(err.message)}</div>`;
      }
      if (!quiet) {
        showToast(`加载会话失败: ${err.message}`, 'error');
      }
    } finally {
      state.sessions.loading = false;
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  function renderSessionsFilters() {
    const merged = state.sessions.merged || [];

    const agentSel = qs('sessions-agent-filter');
    if (agentSel) {
      const current = state.sessions.agentFilter || '';
      const counts = new Map();
      merged.forEach((s) => {
        counts.set(s.agent_type, (counts.get(s.agent_type) || 0) + 1);
      });
      const options = [
        `<option value="">全部 AI 工具 (${merged.length})</option>`,
        ...AGENTS.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.label)} (${counts.get(a.id) || 0})</option>`),
      ];
      agentSel.innerHTML = options.join('');
      agentSel.value = current;
    }

    const projSel = qs('sessions-project-filter');
    if (projSel) {
      const prev = state.sessions.projectFilter || '';
      const seen = new Set();
      const items = [];
      for (const s of merged) {
        const name = String(s.project_name || s.project_key || '').trim();
        if (name && !seen.has(name)) {
          seen.add(name);
          items.push(name);
        }
      }
      if (prev && !seen.has(prev)) items.unshift(prev);
      items.sort((a, b) => a.localeCompare(b));
      projSel.innerHTML =
        '<option value="">全部项目</option>' +
        items.map((p) => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join('');
      projSel.value = prev;
    }
  }

  function getFilteredUnifiedSessions() {
    const sessions = Array.isArray(state.sessions.merged) ? state.sessions.merged : [];
    const { agentFilter, projectFilter, statusFilter, query } = state.sessions;
    const needle = (query || '').trim().toLowerCase();

    return sessions.filter((s) => {
      if (agentFilter && s.agent_type !== agentFilter) return false;
      if (projectFilter && s.project_name !== projectFilter && s.project_key !== projectFilter) return false;
      if (statusFilter !== 'all' && s.sync_status !== statusFilter) return false;
      if (needle) {
        const hay = [
          s.title,
          s.first_prompt,
          s.latest_summary,
          s.project_name,
          s.project_key,
          s.workspace_path,
          s.employee_name,
          s.session_id,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
  }

  function renderUnifiedLeafRow(s, checked) {
    const safeUid = escapeHtml(s.uid);
    const title = escapeHtml(s.title || s.first_prompt || s.session_id);
    const snippet = escapeHtml(s.latest_summary || s.first_prompt || '');
    const tokens = formatNumber(s.total_tokens || 0);
    const turnInfo = s.hasLocal
      ? `${Number(s.synced_turns || 0)}/${Number(s.turn_count || 0)} 轮`
      : `${Number(s.turn_count || 0)} 事件`;
    const shareCount = Number(s.active_share_count || 0);
    const linkCount = Number(s.active_link_count || 0);
    const showSyncBtn = s.hasLocal && s.sync_status !== 'synced';
    const showDelBtn = s.hasRemote && Boolean(s.session_id);

    return `
      <div class="session-row tree-session-row ${checked ? 'is-selected' : ''}" data-uid="${safeUid}">
        <input type="checkbox" class="session-checkbox tree-leaf-cb" data-id="${safeUid}" ${checked ? 'checked' : ''} />
        <div class="session-main">
          <div class="session-top">
            ${syncStatusBadgeHtml(s.sync_status, s.policy_decision)}
            <span class="session-title" title="${title}">${title}</span>
            ${shareCount > 0 ? `<span class="badge badge-primary">已接力 ${shareCount}</span>` : ''}
            ${linkCount > 0 ? `<span class="badge badge-info">外链 ${linkCount}</span>` : ''}
          </div>
          ${snippet ? `<p class="session-snippet">${snippet}</p>` : ''}
          <div class="session-meta-line">
            ${s.employee_name && state.sessions.ownerScope === 'team' ? `<span>成员：${escapeHtml(s.employee_name)}</span>` : ''}
            ${s.model ? `<span class="model-chip">${escapeHtml(s.model)}</span>` : ''}
            ${Number(s.subagent_count || 0) > 0 ? `<span class="model-chip">含 ${Number(s.subagent_count)} 个子代理</span>` : ''}
            <span class="tabular">${turnInfo}</span>
            <span class="tabular">${tokens} tokens</span>
            <span>最近活动：${formatTime(s.last_activity_at)}</span>
          </div>
        </div>
        <div class="session-actions">
          <button type="button" class="btn btn-secondary btn-xs" data-session-detail="${safeUid}">详情</button>
          ${showSyncBtn ? `<button type="button" class="btn btn-secondary btn-xs" data-session-sync="${safeUid}">同步</button>` : ''}
          ${showDelBtn ? `<button type="button" class="btn btn-danger-outline btn-xs" data-session-delete="${safeUid}">删除</button>` : ''}
        </div>
      </div>
    `;
  }

  function groupUnifiedSessionsByMember(sessions) {
    const groups = new Map();
    for (const s of sessions) {
      const own = s.is_mine || isSessionOwnedByViewer(s);
      const memberKey = own
        ? '__mine__'
        : String(s.employee_id || '').trim() ||
          String(s.employee_email || '').trim().toLowerCase() ||
          String(s.employee_name || '').trim() ||
          'unknown';
      let mg = groups.get(memberKey);
      if (!mg) {
        const viewer = state.sessions.viewer || state.remote.viewer;
        const displayName =
          (own ? viewer?.display_name || state.status?.employee?.name || s.employee_name : s.employee_name) ||
          (own ? '我' : memberKey);
        mg = {
          memberKey,
          isMine: own,
          name: displayName,
          department: String(s.department || '').trim(),
          sessions: [],
          totalTokens: 0,
          latestActivityAt: '',
        };
        groups.set(memberKey, mg);
      }
      mg.sessions.push(s);
      mg.totalTokens += Number(s.total_tokens || 0);
      const act = String(s.last_activity_at || '');
      if (act && act > mg.latestActivityAt) mg.latestActivityAt = act;
      if (!mg.department && s.department) mg.department = String(s.department).trim();
    }

    return Array.from(groups.values()).sort((a, b) => {
      if (a.isMine !== b.isMine) return a.isMine ? -1 : 1;
      return String(b.latestActivityAt || '').localeCompare(String(a.latestActivityAt || ''));
    });
  }

  function hasActiveSessionFilters() {
    return Boolean(
      state.sessions.agentFilter ||
        state.sessions.projectFilter ||
        (state.sessions.statusFilter && state.sessions.statusFilter !== 'all') ||
        (state.sessions.query || '').trim()
    );
  }

  function resetUnifiedSessionFilters() {
    state.sessions.agentFilter = '';
    state.sessions.projectFilter = '';
    state.sessions.statusFilter = 'all';
    state.sessions.query = '';
    if (qs('sessions-agent-filter')) qs('sessions-agent-filter').value = '';
    if (qs('sessions-project-filter')) qs('sessions-project-filter').value = '';
    if (qs('sessions-status-filter')) qs('sessions-status-filter').value = 'all';
    if (qs('sessions-search-input')) qs('sessions-search-input').value = '';
    renderUnifiedSessionList();
  }

  function renderUnifiedSessionList() {
    const listEl = qs('sessions-tree-list');
    if (!listEl) return;
    const filtered = getFilteredUnifiedSessions();
    const syncedCount = filtered.filter((s) => s.sync_status === 'synced').length;
    const summaryEl = qs('sessions-list-summary');
    if (summaryEl) {
      summaryEl.textContent = `共 ${filtered.length} 个会话 · ${syncedCount} 已同步`;
    }

    state.sessions.projectNodes.clear();

    const isTeamScope = state.sessions.ownerScope === 'team' && isAdminViewer();
    if (filtered.length === 0) {
      const hasRaw = (state.sessions.merged || []).length > 0;
      if (hasRaw && hasActiveSessionFilters()) {
        listEl.innerHTML = `<div class="empty-state"><div>当前筛选条件下没有匹配的${isTeamScope ? '团队' : ''}会话记录。</div><div style="margin-top:10px;"><button type="button" class="btn btn-secondary btn-xs" data-reset-session-filters>一键重置筛选条件</button></div></div>`;
      } else {
        listEl.innerHTML = `<div class="empty-state">${isTeamScope ? '当前条件下没有匹配到团队会话记录。' : '当前条件下没有匹配到本地或云端会话记录。'}</div>`;
      }
      updateSessionsStickyBar();
      return;
    }

    if (isTeamScope) {
      const memberGroups = groupUnifiedSessionsByMember(filtered);
      listEl.innerHTML = memberGroups
        .map((mg) => {
          const isExpanded = state.sessions.expandedMembers.has(mg.memberKey) || mg.isMine;
          const safeMemberKey = escapeHtml(mg.memberKey);
          const avatarChar = escapeHtml((mg.name || '?').slice(0, 1).toUpperCase());
          const innerTree = buildSessionTree(mg.sessions, {
            idField: 'uid',
            isSyncMode: true,
          });
          const innerHtml = buildAgentGroupsHtml(innerTree, {
            idField: 'uid',
            selectedSet: state.sessions.selectedUids,
            collapsedNodes: state.sessions.collapsedNodes,
            expandedProjectLeaves: state.sessions.expandedProjectLeaves,
            isSyncMode: true,
            projectNodesMap: state.sessions.projectNodes,
            projectActionType: 'relay',
            renderLeafRow: renderUnifiedLeafRow,
            nodePrefix: mg.memberKey,
          });
          return `
            <div class="tree-member-node ${isExpanded ? '' : 'is-collapsed'}" data-member-key="${safeMemberKey}">
              <div class="tree-member-header" role="button" aria-expanded="${isExpanded ? 'true' : 'false'}">
                <div class="tree-header-left">
                  <span class="tree-chevron" aria-hidden="true">▾</span>
                  <input type="checkbox" class="tree-cb tree-member-cb" data-member-key="${safeMemberKey}" />
                  <span class="member-avatar" aria-hidden="true">${avatarChar}</span>
                  <span class="member-name">${escapeHtml(mg.name)}</span>
                  ${mg.isMine ? '<span class="badge badge-primary">我的</span>' : ''}
                  ${mg.department ? `<span class="badge badge-muted">${escapeHtml(mg.department)}</span>` : ''}
                </div>
                <div class="tree-header-right tabular">
                  <span>${mg.sessions.length} 个会话</span>
                  <span>${formatNumber(mg.totalTokens)} tokens</span>
                  <span>${formatTime(mg.latestActivityAt)}</span>
                </div>
              </div>
              <div class="tree-member-children">${innerHtml}</div>
            </div>
          `;
        })
        .join('');

      syncTreeTriStates(listEl, state.sessions.selectedUids, state.sessions.projectNodes, 'uid');
      updateSessionsStickyBar();
      return;
    }

    const treeData = buildSessionTree(filtered, {
      idField: 'uid',
      isSyncMode: true,
    });

    renderSessionTree(listEl, treeData, {
      idField: 'uid',
      selectedSet: state.sessions.selectedUids,
      collapsedNodes: state.sessions.collapsedNodes,
      expandedProjectLeaves: state.sessions.expandedProjectLeaves,
      emptyMessage: '当前条件下没有匹配到本地或云端会话记录。',
      isSyncMode: true,
      projectNodesMap: state.sessions.projectNodes,
      projectActionType: 'relay',
      renderLeafRow: renderUnifiedLeafRow,
    });

    updateSessionsStickyBar();
  }

  function updateSessionsStickyBar() {
    const bar = qs('sessions-sticky-bar');
    if (!bar) return;
    const selectedSet = state.sessions.selectedUids;
    const selectedList = (state.sessions.merged || []).filter((s) => selectedSet.has(s.uid));
    const n = selectedList.length;
    bar.classList.toggle('is-hidden', n === 0);
    if (n === 0) return;

    const k = selectedList.filter((s) => s.hasLocal && s.sync_status !== 'synced').length;
    const m = selectedList.filter((s) => s.hasRemote && s.session_id).length;

    const countEl = qs('sessions-selected-count');
    if (countEl) countEl.textContent = `已选 ${n} 个会话`;
    const detailEl = qs('sessions-selected-detail');
    if (detailEl) {
      detailEl.textContent = k > 0 ? `其中 ${k} 个待同步` : '已同步至云端，可通过项目头部「接力勾选」发起接力';
    }

    const syncBtn = qs('sessions-batch-sync-btn');
    if (syncBtn) {
      syncBtn.disabled = k === 0;
      syncBtn.textContent = `同步到云端 (${k})`;
    }
    const delBtn = qs('sessions-batch-delete-btn');
    if (delBtn) {
      delBtn.disabled = m === 0;
      delBtn.textContent = `删除云端 (${m})`;
    }
  }

  // =========================================================
  // Shared 3-Level Collapsible Tree Helpers
  // =========================================================
  const FOLDER_ICON_SVG =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>';

  function normalizePathForMatch(p) {
    return String(p || '')
      .trim()
      .replace(/[\\/]+$/, '');
  }

  function isWindowsPathStr(p) {
    const t = String(p || '').trim();
    return /^[a-zA-Z]:/.test(t) || t.startsWith('\\\\') || t.startsWith('//');
  }

  function normalizePathForCompare(p) {
    const trimmed = String(p || '').trim();
    if (!trimmed) return '';
    const isWin = isWindowsPathStr(trimmed);
    const unc = trimmed.startsWith('\\\\') || trimmed.startsWith('//');
    let norm = trimmed.replace(/[\\/]+/g, '/');
    if (unc && !norm.startsWith('//')) {
      norm = '/' + norm;
    }
    if (norm.length > 1) {
      norm = norm.replace(/\/+$/, '');
    }
    if (isWin && /^[a-zA-Z]:$/.test(norm)) {
      norm = norm + '/';
    }
    return isWin ? norm.toLowerCase() : norm;
  }

  function isBroadParentRulePath(p) {
    const cmp = normalizePathForCompare(p);
    if (!cmp) return false;
    if (isWindowsPathStr(cmp)) {
      if (cmp.startsWith('//')) {
        const parts = cmp.slice(2).split('/').filter(Boolean);
        return parts.length <= 2;
      }
      const parts = cmp.replace(/\/+$/, '').split('/').filter(Boolean);
      return (
        parts.length <= 1 ||
        (parts.length === 2 && parts[1] === 'users') ||
        (parts.length === 3 && parts[1] === 'users' && parts[2] !== '')
      );
    }
    if (cmp === '/') return true;
    const parts = cmp.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
    if (parts.length === 1) {
      return ['root', 'home', 'Users', 'users'].includes(parts[0]);
    }
    if (parts.length === 2) {
      return ['Users', 'users', 'home'].includes(parts[0]) && parts[1] !== '';
    }
    return false;
  }

  function resolveProjectPolicyDecision(workspacePath, projectKey) {
    const rules = Array.isArray(state.policy?.project_rules) ? state.policy.project_rules : [];
    const pk = String(projectKey || '').trim();
    const pkLower = pk.toLowerCase();
    const isExplicitTemp = pkLower === 'general' || pkLower.startsWith('general:');
    const wsCmp = normalizePathForCompare(workspacePath);
    if (wsCmp) {
      let best = null;
      let bestLen = -1;
      for (const r of rules) {
        const rpCmp = normalizePathForCompare(r.path);
        if (!rpCmp) continue;
        const matched =
          isBroadParentRulePath(rpCmp) || isExplicitTemp
            ? wsCmp === rpCmp
            : wsCmp === rpCmp || wsCmp.startsWith(rpCmp + '/');
        if (matched && rpCmp.length > bestLen) {
          best = r;
          bestLen = rpCmp.length;
        }
      }
      if (best && best.decision) return best.decision;
    }
    if (pk) {
      const matched = rules.find(
        (r) => !normalizePathForMatch(r.path) && String(r.project_key || '').trim() === pk
      );
      if (matched && matched.decision) return matched.decision;
    }
    return '';
  }

  function isGenericProjectName(name) {
    return /^cli\s+project$/i.test(String(name || '').trim());
  }

  function basenameOfPath(p) {
    const parts = String(p || '')
      .split(/[\\/]/)
      .filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : '';
  }

  function readableProjectLabel(item, emptyFallback = '未命名项目') {
    const rawName = String(item?.project_name || '').trim();
    if (rawName && !isGenericProjectName(rawName)) return rawName;
    const pk = String(item?.project_key || '').trim();
    const isTempKey = pk === 'general' || pk.startsWith('general:');
    return (
      (!isTempKey ? basenameOfPath(item?.workspace_path) || basenameOfPath(pk) || pk : '') ||
      emptyFallback
    );
  }

  function buildSessionTree(sessions, { idField, isSyncMode }) {
    const agentMap = new Map();

    for (const s of sessions) {
      const agentId = String(s.agent_type || 'unknown').trim() || 'unknown';
      let agentGroup = agentMap.get(agentId);
      if (!agentGroup) {
        agentGroup = {
          agentId,
          projectsMap: new Map(),
          totalSessions: 0,
          unsyncedCount: 0,
          totalTokens: 0,
        };
        agentMap.set(agentId, agentGroup);
      }

      const rawWs = String(s.workspace_path || '').trim();
      const rawKey = String(s.project_key || '').trim();
      const isTemp = !rawWs && (rawKey === 'general' || rawKey.startsWith('general:'));
      const hasSpecificKey = Boolean(rawKey && rawKey !== 'general' && !rawKey.startsWith('general:'));

      const rawProjName = String(s.project_name || '').trim();
      const explicitProjName =
        s._hasExplicitProjectName === false || isGenericProjectName(rawProjName) ? '' : rawProjName;

      const projKey = isTemp
        ? '__temp__'
        : (hasSpecificKey ? rawKey : '') || rawWs || rawKey || explicitProjName || rawProjName || 'unknown';
      const projName = isTemp
        ? '临时会话（未绑定目录）'
        : explicitProjName || basenameOfPath(rawWs) || basenameOfPath(rawKey) || rawKey || '未命名项目';
      const projPath = isTemp
        ? ''
        : rawWs || (rawKey && rawKey !== projName ? rawKey : '');

      const isWorktreeWs = (p) =>
        /[\\/]\.gemini[\\/]antigravity[\\/]worktrees[\\/]/i.test(p) ||
        /[\\/]\.codex[\\/]worktrees[\\/]/i.test(p);
      const isBetterWs = (cand, cur) => {
        if (!cand) return false;
        if (!cur) return true;
        const candWt = isWorktreeWs(cand);
        const curWt = isWorktreeWs(cur);
        if (candWt !== curWt) return !candWt;
        return cand.length < cur.length;
      };

      let projGroup = agentGroup.projectsMap.get(projKey);
      if (!projGroup) {
        projGroup = {
          projKey,
          projName,
          hasExplicitProjName: Boolean(!isTemp && explicitProjName),
          projPath,
          workspacePath: rawWs,
          rawProjectKey: rawKey,
          policyDecision: isSyncMode ? resolveProjectPolicyDecision(rawWs, rawKey) : '',
          sessions: [],
          unsyncedCount: 0,
          totalTokens: 0,
          latestActivityAt: '',
        };
        agentGroup.projectsMap.set(projKey, projGroup);
      } else {
        if (!isTemp && !projGroup.hasExplicitProjName && explicitProjName) {
          projGroup.projName = explicitProjName;
          projGroup.hasExplicitProjName = true;
          if (!projGroup.workspacePath && rawKey && rawKey !== explicitProjName) {
            projGroup.projPath = rawKey;
          }
        }
        if (!isTemp && isBetterWs(rawWs, projGroup.workspacePath)) {
          projGroup.workspacePath = rawWs;
          projGroup.projPath = rawWs;
          if (isSyncMode) {
            projGroup.policyDecision = resolveProjectPolicyDecision(rawWs, rawKey);
          }
        }
      }

      const tokens = Number(s.tokens?.total_tokens ?? s.total_tokens ?? 0);
      const isUnsynced =
        isSyncMode &&
        s.sync_status !== 'synced' &&
        !(s.sync_status === 'unsynced' && s.policy_decision === 'deny');
      const lastAct = String(s.last_activity_at || '');

      projGroup.sessions.push(s);
      projGroup.totalTokens += tokens;
      if (isUnsynced) projGroup.unsyncedCount += 1;
      if (lastAct && lastAct > projGroup.latestActivityAt) {
        projGroup.latestActivityAt = lastAct;
      }

      agentGroup.totalSessions += 1;
      agentGroup.totalTokens += tokens;
      if (isUnsynced) agentGroup.unsyncedCount += 1;
    }

    const canonicalOrder = AGENTS.map((a) => a.id);
    const extraAgents = Array.from(agentMap.keys())
      .filter((id) => !canonicalOrder.includes(id))
      .sort();
    const orderedIds = [...canonicalOrder.filter((id) => agentMap.has(id)), ...extraAgents];

    return orderedIds.map((agentId) => {
      const ag = agentMap.get(agentId);
      const projects = Array.from(ag.projectsMap.values())
        .map((pg) => {
          pg.sessions.sort((a, b) =>
            String(b.last_activity_at || '').localeCompare(String(a.last_activity_at || ''))
          );
          pg.sessionIds = pg.sessions.map((item) => item[idField]).filter(Boolean);
          return pg;
        })
        .sort((a, b) =>
          String(b.latestActivityAt || '').localeCompare(String(a.latestActivityAt || ''))
        );
      return {
        agentId,
        projects,
        totalProjects: projects.length,
        totalSessions: ag.totalSessions,
        unsyncedCount: ag.unsyncedCount,
        totalTokens: ag.totalTokens,
      };
    });
  }

  const SESSION_FOLD_LIMIT = 5;

  function buildAgentGroupsHtml(
    treeData,
    {
      idField = 'uid',
      selectedSet,
      collapsedNodes,
      expandedProjectLeaves = null,
      isSyncMode,
      projectNodesMap = null,
      projectActionType = 'relay',
      renderLeafRow,
      nodePrefix = '',
    }
  ) {
    return treeData
      .map((ag) => {
        const agentNodeId = nodePrefix ? `${nodePrefix}::${ag.agentId}` : `agent:${ag.agentId}`;
        const agentCollapsed = collapsedNodes.has(agentNodeId);
        const safeAgentId = escapeHtml(ag.agentId);

        const projectsHtml = ag.projects
          .map((pg) => {
            const projNodeId = nodePrefix
              ? `${nodePrefix}::${ag.agentId}::${pg.projKey}`
              : `project:${ag.agentId}::${pg.projKey}`;
            const projCollapsed = collapsedNodes.has(projNodeId);
            const safeProjNode = escapeHtml(projNodeId);
            const safeProjPath = escapeHtml(pg.projPath || '');
            let policyBadge = '';
            if (isSyncMode) {
              if (pg.policyDecision === 'allow') {
                policyBadge = '<span class="badge badge-success" title="项目目录规则：允许自动同步">允许自动同步</span>';
              } else if (pg.policyDecision === 'deny') {
                policyBadge = '<span class="badge badge-danger" title="项目目录规则：一律忽略">一律忽略</span>';
              }
            }

            const hasMore = pg.sessions.length > SESSION_FOLD_LIMIT;
            const isExpanded = Boolean(expandedProjectLeaves?.has(projNodeId));
            const visibleSessions = hasMore && !isExpanded ? pg.sessions.slice(0, SESSION_FOLD_LIMIT) : pg.sessions;
            const leavesHtml = visibleSessions
              .map((s) => renderLeafRow(s, selectedSet.has(s[idField])))
              .join('');
            const moreBtnHtml = hasMore
              ? `<button type="button" class="tree-fold-more-btn" data-toggle-more-sessions="${safeProjNode}">${
                  isExpanded
                    ? `收起其余 ${pg.sessions.length - SESSION_FOLD_LIMIT} 个会话`
                    : `展开其余 ${pg.sessions.length - SESSION_FOLD_LIMIT} 个会话（共 ${pg.sessions.length} 个）`
                }</button>`
              : '';
            const checkedInProj = pg.sessions.filter((s) => selectedSet.has(s[idField])).length;

            const resolvedProjKey = pg.rawProjectKey || pg.projKey || '';
            if (projectNodesMap) {
              projectNodesMap.set(projNodeId, {
                agentId: ag.agentId,
                projectKey: resolvedProjKey,
                projectName: pg.projName,
                workspacePath: pg.workspacePath || '',
                sessions: pg.sessions,
              });
            }

            return `
              <div class="tree-project-group ${projCollapsed ? 'is-collapsed' : ''}" data-node-id="${safeProjNode}">
                <div class="tree-project-header" role="button" aria-expanded="${projCollapsed ? 'false' : 'true'}">
                  <div class="tree-header-left">
                    <span class="tree-chevron" aria-hidden="true">▾</span>
                    <input type="checkbox" class="tree-cb tree-project-cb" data-node-id="${safeProjNode}" />
                    <span class="tree-folder-icon" aria-hidden="true">${FOLDER_ICON_SVG}</span>
                    <div class="tree-project-info">
                      <span class="tree-project-name">${escapeHtml(pg.projName)}</span>
                      ${policyBadge}
                      ${
                        pg.projPath
                          ? `<span class="tree-project-path" title="${safeProjPath}">${safeProjPath}</span>`
                          : ''
                      }
                    </div>
                  </div>
                  <div class="tree-header-right tabular">
                    <span>${pg.sessions.length} 个会话</span>
                    ${isSyncMode && pg.unsyncedCount > 0 ? `<span class="badge badge-warn">${pg.unsyncedCount} 待同步</span>` : ''}
                    <span>${formatNumber(pg.totalTokens)} tokens</span>
                    <span>${formatTime(pg.latestActivityAt)}</span>
                    ${
                      projectActionType === 'relay'
                        ? `<div class="tree-project-actions">
                            <button type="button" class="btn btn-secondary btn-xs" data-sessions-relay-selected="${safeProjNode}" ${checkedInProj === 0 ? 'disabled' : ''}>接力勾选（${checkedInProj}个会话）</button>
                            <button type="button" class="btn btn-primary btn-xs" data-sessions-relay-project="${safeProjNode}">接力整个项目</button>
                          </div>`
                        : ''
                    }
                  </div>
                </div>
                <div class="tree-project-children">${leavesHtml}${moreBtnHtml}</div>
              </div>
            `;
          })
          .join('');

        return `
          <div class="tree-agent-group ${agentCollapsed ? 'is-collapsed' : ''}" data-node-id="${escapeHtml(agentNodeId)}">
            <div class="tree-agent-header" role="button" aria-expanded="${agentCollapsed ? 'false' : 'true'}">
              <div class="tree-header-left">
                <span class="tree-chevron" aria-hidden="true">▾</span>
                <input type="checkbox" class="tree-cb tree-agent-cb" data-node-id="${escapeHtml(agentNodeId)}" data-agent="${safeAgentId}" />
                ${agentBadgeHtml(ag.agentId)}
                <span class="muted-meta tabular">${ag.totalProjects} 个项目 · ${ag.totalSessions} 个会话</span>
              </div>
              <div class="tree-header-right tabular">
                ${isSyncMode && ag.unsyncedCount > 0 ? `<span class="badge badge-warn">${ag.unsyncedCount} 待同步</span>` : ''}
                <span>${formatNumber(ag.totalTokens)} tokens</span>
              </div>
            </div>
            <div class="tree-agent-children">${projectsHtml}</div>
          </div>
        `;
      })
      .join('');
  }

  function renderSessionTree(
    container,
    treeData,
    {
      idField = 'uid',
      selectedSet,
      collapsedNodes,
      expandedProjectLeaves = null,
      emptyMessage,
      isSyncMode,
      projectNodesMap = null,
      projectActionType = 'relay',
      renderLeafRow,
      nodePrefix = '',
    }
  ) {
    if (!container) return;
    if (!treeData || treeData.length === 0) {
      container.innerHTML = `<div class="empty-state">${escapeHtml(emptyMessage)}</div>`;
      return;
    }

    container.innerHTML = buildAgentGroupsHtml(treeData, {
      idField,
      selectedSet,
      collapsedNodes,
      expandedProjectLeaves,
      isSyncMode,
      projectNodesMap,
      projectActionType,
      renderLeafRow,
      nodePrefix,
    });

    syncTreeTriStates(container, selectedSet, projectNodesMap, idField);
  }

  function collectProjectSessionIds(projEl, projectNodesMap, idField = 'uid') {
    const nodeId = projEl?.dataset?.nodeId;
    const node = nodeId && projectNodesMap ? projectNodesMap.get(nodeId) : null;
    if (node && Array.isArray(node.sessions)) {
      return node.sessions.map((s) => s?.[idField]).filter(Boolean);
    }
    const ids = [];
    projEl?.querySelectorAll('.tree-leaf-cb').forEach((leaf) => {
      if (leaf.dataset.id) ids.push(leaf.dataset.id);
    });
    return ids;
  }

  function applyTriStateCount(cb, checkedCount, total) {
    if (!cb) return;
    cb.checked = total > 0 && checkedCount === total;
    cb.indeterminate = checkedCount > 0 && checkedCount < total;
  }

  function syncTreeTriStates(container, selectedSet, projectNodesMap = null, idField = 'uid') {
    if (!container) return;
    container.querySelectorAll('.tree-project-group').forEach((projEl) => {
      const leafCbs = projEl.querySelectorAll('.tree-leaf-cb');
      const projCb = projEl.querySelector(':scope > .tree-project-header .tree-project-cb');
      leafCbs.forEach((cb) => {
        const isChecked = selectedSet.has(cb.dataset.id);
        cb.checked = isChecked;
        cb.closest('.session-row')?.classList.toggle('is-selected', isChecked);
      });
      const allIds = collectProjectSessionIds(projEl, projectNodesMap, idField);
      let checkedCount = 0;
      allIds.forEach((id) => {
        if (selectedSet.has(id)) checkedCount += 1;
      });
      applyTriStateCount(projCb, checkedCount, allIds.length);
      const relaySelBtn = projEl.querySelector(':scope > .tree-project-header [data-sessions-relay-selected]');
      if (relaySelBtn) {
        relaySelBtn.disabled = checkedCount === 0;
        relaySelBtn.textContent = `接力勾选（${checkedCount}个会话）`;
      }
    });

    container.querySelectorAll('.tree-agent-group').forEach((agentEl) => {
      const agentCb = agentEl.querySelector(':scope > .tree-agent-header .tree-agent-cb');
      let total = 0;
      let checkedCount = 0;
      agentEl.querySelectorAll('.tree-project-group').forEach((projEl) => {
        const ids = collectProjectSessionIds(projEl, projectNodesMap, idField);
        total += ids.length;
        ids.forEach((id) => {
          if (selectedSet.has(id)) checkedCount += 1;
        });
      });
      applyTriStateCount(agentCb, checkedCount, total);
    });

    container.querySelectorAll('.tree-member-node').forEach((memberEl) => {
      const memberCb = memberEl.querySelector(':scope > .tree-member-header .tree-member-cb');
      let total = 0;
      let checkedCount = 0;
      memberEl.querySelectorAll('.tree-project-group').forEach((projEl) => {
        const ids = collectProjectSessionIds(projEl, projectNodesMap, idField);
        total += ids.length;
        ids.forEach((id) => {
          if (selectedSet.has(id)) checkedCount += 1;
        });
      });
      applyTriStateCount(memberCb, checkedCount, total);
    });
  }

  function bindTreeInteractions(
    container,
    { selectedSet, collapsedNodes, expandedMembers = null, projectNodesMap = null, idField = 'uid', onSelectionChange }
  ) {
    if (!container) return;

    container.addEventListener('click', (ev) => {
      if (ev.target.closest('input, button, a, label')) return;
      const memberHdr = ev.target.closest('.tree-member-header');
      if (memberHdr) {
        const node = memberHdr.closest('.tree-member-node');
        const memberKey = node?.dataset.memberKey;
        if (!memberKey) return;
        const nowCollapsed = !node.classList.contains('is-collapsed');
        node.classList.toggle('is-collapsed', nowCollapsed);
        memberHdr.setAttribute('aria-expanded', nowCollapsed ? 'false' : 'true');
        if (expandedMembers) {
          if (nowCollapsed) expandedMembers.delete(memberKey);
          else expandedMembers.add(memberKey);
        }
        return;
      }

      const header = ev.target.closest('.tree-agent-header, .tree-project-header');
      if (!header) return;
      const group = header.closest('.tree-agent-group, .tree-project-group');
      const nodeId = group?.dataset.nodeId;
      if (!nodeId) return;
      const nowCollapsed = !group.classList.contains('is-collapsed');
      group.classList.toggle('is-collapsed', nowCollapsed);
      header.setAttribute('aria-expanded', nowCollapsed ? 'false' : 'true');
      if (nowCollapsed) collapsedNodes.add(nodeId);
      else collapsedNodes.delete(nodeId);
    });

    container.addEventListener('change', (ev) => {
      const cb = ev.target;
      if (!cb.classList.contains('tree-cb') && !cb.classList.contains('tree-leaf-cb')) return;

      if (cb.classList.contains('tree-leaf-cb')) {
        if (cb.checked) selectedSet.add(cb.dataset.id);
        else selectedSet.delete(cb.dataset.id);
      } else if (cb.classList.contains('tree-project-cb')) {
        const projEl = cb.closest('.tree-project-group');
        collectProjectSessionIds(projEl, projectNodesMap, idField).forEach((id) => {
          if (cb.checked) selectedSet.add(id);
          else selectedSet.delete(id);
        });
      } else if (cb.classList.contains('tree-agent-cb')) {
        const agentEl = cb.closest('.tree-agent-group');
        agentEl?.querySelectorAll('.tree-project-group').forEach((projEl) => {
          collectProjectSessionIds(projEl, projectNodesMap, idField).forEach((id) => {
            if (cb.checked) selectedSet.add(id);
            else selectedSet.delete(id);
          });
        });
      } else if (cb.classList.contains('tree-member-cb')) {
        const memberEl = cb.closest('.tree-member-node');
        memberEl?.querySelectorAll('.tree-project-group').forEach((projEl) => {
          collectProjectSessionIds(projEl, projectNodesMap, idField).forEach((id) => {
            if (cb.checked) selectedSet.add(id);
            else selectedSet.delete(id);
          });
        });
      }

      syncTreeTriStates(container, selectedSet, projectNodesMap, idField);
      if (onSelectionChange) onSelectionChange();
    });
  }

  function expandAllTreeNodes(collapsedNodes, container, expandedMembers = null) {
    collapsedNodes.clear();
    if (!container) return;
    if (expandedMembers) {
      container.querySelectorAll('.tree-member-node').forEach((el) => {
        if (el.dataset.memberKey) expandedMembers.add(el.dataset.memberKey);
        el.classList.remove('is-collapsed');
        el.querySelector(':scope > .tree-member-header')?.setAttribute('aria-expanded', 'true');
      });
    }
    container.querySelectorAll('.tree-agent-group, .tree-project-group').forEach((el) => {
      el.classList.remove('is-collapsed');
      const hdr = el.querySelector(':scope > .tree-agent-header, :scope > .tree-project-header');
      if (hdr) hdr.setAttribute('aria-expanded', 'true');
    });
  }

  function collapseAllTreeNodes(collapsedNodes, container, expandedMembers = null) {
    if (!container) return;
    if (expandedMembers) {
      expandedMembers.clear();
      container.querySelectorAll('.tree-member-node').forEach((el) => {
        el.classList.add('is-collapsed');
        el.querySelector(':scope > .tree-member-header')?.setAttribute('aria-expanded', 'false');
      });
    }
    container.querySelectorAll('.tree-agent-group, .tree-project-group').forEach((el) => {
      const nodeId = el.dataset.nodeId;
      if (nodeId) collapsedNodes.add(nodeId);
      el.classList.add('is-collapsed');
      const hdr = el.querySelector(':scope > .tree-agent-header, :scope > .tree-project-header');
      if (hdr) hdr.setAttribute('aria-expanded', 'false');
    });
  }

  function buildRelayModalOptsFromSessions(sessions, baseOpts = {}) {
    const list = Array.isArray(sessions) ? sessions : [];
    const sessionIds = list.map((s) => s.session_id).filter(Boolean);
    const agentTypes = Array.from(new Set(list.map((s) => s.agent_type).filter(Boolean)));
    const projKeys = Array.from(new Set(list.map((s) => s.project_key).filter(Boolean)));
    const projNames = Array.from(new Set(list.map((s) => s.project_name || s.project_key).filter(Boolean)));
    const firstWs = list.map((s) => s.workspace_path).find(Boolean) || '';
    const filesTouched = Array.from(
      new Set(
        list
          .flatMap((s) => (Array.isArray(s.files_touched) ? s.files_touched : []))
          .map((f) => (typeof f === 'string' ? f : f?.path))
          .filter(Boolean)
      )
    );

    if (list.length === 1 && baseOpts.shareScope !== 'project') {
      const s = list[0];
      return {
        shareScope: 'session',
        sessionId: s.session_id || '',
        sessionIds,
        agentTypes,
        projectKey: s.project_key || '',
        projectName: s.project_name || s.project_key || '',
        title: s.title || s.first_prompt || s.session_id || '',
        workspacePath: s.workspace_path || '',
        filesTouched,
        ...baseOpts,
        sessionId: baseOpts.sessionId || s.session_id || '',
        sessionIds: baseOpts.sessionIds || sessionIds,
      };
    }

    const singleProject = projNames.length === 1;
    const agentText = agentTypes.map((ag) => agentLabel(ag)).join(' / ') || 'AI 工具';
    const projectKey = baseOpts.projectKey || projKeys[0] || '';
    const projectName = baseOpts.projectName || (singleProject ? projNames[0] : '多项目合集');
    const defaultTitle =
      baseOpts.title ||
      (singleProject
        ? `${projectName}（${agentText} · ${list.length} 个会话）`
        : `多项目会话合集（${agentText} · ${list.length} 个会话）`);

    return {
      shareScope: 'project',
      sessionId: sessionIds[0] || '',
      sessionIds,
      agentTypes,
      projectKey,
      projectName,
      title: defaultTitle,
      workspacePath: baseOpts.workspacePath || firstWs,
      filesTouched: baseOpts.filesTouched || filesTouched,
      ...baseOpts,
      sessionId: baseOpts.sessionId || sessionIds[0] || '',
      sessionIds: baseOpts.sessionIds || sessionIds,
    };
  }

  async function ensureSessionsSyncedAndRelay(sessions, modalOpts = {}, triggerBtn = null) {
    const list = (Array.isArray(sessions) ? sessions : []).filter(Boolean);
    if (list.length === 0) return false;

    const toSync = list.filter((s) => s.hasLocal && (!s.hasRemote || s.sync_status !== 'synced') && s.session_key);
    const origBtnText = triggerBtn ? triggerBtn.textContent : '';
    if (toSync.length > 0) {
      if (!isAccountLoggedIn()) {
        showToast('请先登录团队账号后再同步并发起接力', 'error');
        return false;
      }
      if (triggerBtn) {
        triggerBtn.disabled = true;
        triggerBtn.textContent = '同步中...';
      }
      showToast('正在自动同步到云端...', 'info');
      try {
        const res = await apiFetch('/api/local/sync/run', {
          method: 'POST',
          body: {
            session_keys: toSync.map((s) => s.session_key),
            flush: true,
          },
        });
        if (res.flush_error) {
          showToast(`自动同步失败: ${res.flush_error}`, 'error');
          return false;
        }
        toSync.forEach((s) => {
          s.hasRemote = true;
          s.sync_status = 'synced';
          s.synced_turns = s.turn_count;
        });
        if (state.sessions.loaded) {
          renderUnifiedSessionList();
        }
        // Refresh state in background without blocking modal
        Promise.all([loadUnifiedSessions(), refreshStatusAndPending()]).catch(() => {});
      } catch (err) {
        showToast(`自动同步失败: ${err.message}`, 'error');
        return false;
      } finally {
        if (triggerBtn) {
          triggerBtn.disabled = false;
          triggerBtn.textContent = origBtnText;
        }
      }
    }

    const opts = buildRelayModalOptsFromSessions(list, modalOpts);
    openShareModal(opts);
    return true;
  }

  async function runUnifiedSync(sessionKeys, triggerBtn = null) {
    const keys = (Array.isArray(sessionKeys) ? sessionKeys : []).filter(Boolean);
    if (keys.length === 0) return;
    if (!isAccountLoggedIn()) {
      showToast('请先登录团队账号后再同步到云端', 'error');
      return;
    }
    const origText = triggerBtn ? triggerBtn.textContent : '';
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = '同步中...';
    }
    try {
      const res = await apiFetch('/api/local/sync/run', {
        method: 'POST',
        body: { session_keys: keys, flush: true },
      });
      if (res.flush_error) {
        showToast(`同步失败: ${res.flush_error}`, 'error');
        return;
      }
      const enq = Number(res.enqueued_events ?? res.parsed_events ?? 0);
      const flushed = Number(res.flushed_events ?? 0);
      showToast(`已同步 ${keys.length} 个会话（入队 ${enq} 条，已上传 ${flushed} 条）`, 'success');
      await Promise.all([loadUnifiedSessions(), refreshStatusAndPending()]);
    } catch (err) {
      showToast(`同步失败: ${err.message}`, 'error');
    } finally {
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = origText;
      }
      updateSessionsStickyBar();
    }
  }

  function firstNonEmptyLineText(text) {
    const lines = String(text || '').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed) return trimmed;
    }
    return '';
  }

  function isPlaceholderSummaryText(summary, prompt) {
    const ws = String(summary || '').trim();
    if (!ws) return true;
    if (
      ws === 'Submitted prompt' ||
      ws === 'Completed agent turn' ||
      ws === 'Session ended' ||
      ws.startsWith('Used tools:')
    ) {
      return true;
    }
    const pFirst = firstNonEmptyLineText(prompt);
    return Boolean(pFirst && ws === pFirst);
  }

  function extractTurnTools(item) {
    const list = [];
    const pushName = (v) => {
      const s = String(v || '').trim();
      if (s && !list.includes(s)) list.push(s);
    };
    if (Array.isArray(item?.tools_used)) item.tools_used.forEach(pushName);
    if (Array.isArray(item?.raw_meta?.tools_used)) item.raw_meta.tools_used.forEach(pushName);
    return list;
  }

  function extractTurnTokens(item) {
    const direct = Number(item?.tokens?.total_tokens ?? item?.total_tokens ?? 0);
    if (direct > 0) return direct;
    const sum =
      Number(item?.tokens?.input_tokens ?? item?.input_tokens ?? 0) +
      Number(item?.tokens?.output_tokens ?? item?.output_tokens ?? 0) +
      Number(item?.tokens?.cache_read_tokens ?? item?.cache_read_tokens ?? 0) +
      Number(item?.tokens?.cache_creation_tokens ?? item?.cache_creation_tokens ?? 0);
    return sum > 0 ? sum : 0;
  }

  function renderCleanTurnCards(turns, opts = {}) {
    const emptyText = opts.emptyText || '该会话暂无可展示的对话事件。';
    const rawList = Array.isArray(turns) ? turns : [];
    const cleaned = [];

    for (const item of rawList) {
      const prompt = String(item?.prompt || '').trim();
      const respSummary = String(item?.response_summary || '').trim();
      const workSummary = String(item?.work_summary || '').trim();
      const assistant = respSummary || (!isPlaceholderSummaryText(workSummary, prompt) ? workSummary : '');
      if (!prompt && !assistant) continue;
      cleaned.push({ item, prompt, assistant });
    }

    if (cleaned.length === 0) {
      return `<div class="empty-state">${escapeHtml(emptyText)}</div>`;
    }

    return cleaned
      .map(({ item, prompt, assistant }, idx) => {
        const tools = extractTurnTools(item);
        const totalTokens = extractTurnTokens(item);
        const model = String(item?.model || '').trim();
        const subagentName = String(item?.raw_meta?.subagent_name || '').trim();
        return `
          <div class="turn-card">
            <div class="turn-head">
              <div class="turn-badges">
                <span>#${idx + 1}</span>
                ${model ? `<span class="model-chip">${escapeHtml(model)}</span>` : ''}
                ${subagentName ? `<span class="badge badge-primary">子代理 ${escapeHtml(subagentName)}</span>` : ''}
                ${totalTokens > 0 ? `<span class="badge badge-muted tabular">${escapeHtml(formatCompactTokens(totalTokens))} tokens</span>` : ''}
                ${tools.length > 0 ? `<span class="badge badge-muted" title="${escapeHtml(tools.join(', '))}">调用 ${tools.length} 个工具</span>` : ''}
              </div>
              <span>${formatFullTime(item.timestamp)}</span>
            </div>
            ${prompt ? `<div class="turn-block-label">用户提示词</div><pre class="turn-text">${escapeHtml(prompt)}</pre>` : ''}
            ${assistant ? `<div class="turn-block-label">助手回复</div><pre class="turn-text">${escapeHtml(assistant)}</pre>` : ''}
          </div>
        `;
      })
      .join('');
  }

  function renderSubagentSummarySection(subagents) {
    const list = Array.isArray(subagents) ? subagents : [];
    if (list.length === 0) return '';

    const itemsHtml = list
      .map((sa) => {
        const name = sa.subagent_name || sa.subagent_key || sa.session_id || '子代理';
        const turnsOrEvents = Number(sa.turn_count || sa.event_count || 0);
        const tokens = Number(sa.total_tokens || 0);
        const tools = Array.isArray(sa.tools_used) ? sa.tools_used.filter(Boolean) : [];
        const summary = String(sa.latest_summary || '').trim();
        return `
          <div class="subagent-item-card">
            <div class="subagent-item-head">
              <div class="row-gap">
                <strong>${escapeHtml(name)}</strong>
                ${sa.model ? `<span class="model-chip">${escapeHtml(sa.model)}</span>` : ''}
              </div>
              <div class="row-gap muted-meta tabular">
                ${turnsOrEvents > 0 ? `<span>${turnsOrEvents} 轮</span>` : ''}
                ${tokens > 0 ? `<span>${escapeHtml(formatCompactTokens(tokens))} tokens</span>` : ''}
                ${tools.length > 0 ? `<span title="${escapeHtml(tools.join(', '))}">工具 ${tools.length}</span>` : ''}
              </div>
            </div>
            ${summary ? `<p class="subagent-item-summary">${escapeHtml(summary)}</p>` : ''}
          </div>
        `;
      })
      .join('');

    return `
      <details class="subagent-fold-card">
        <summary class="subagent-fold-summary">子代理协作记录（共 ${list.length} 个子代理）</summary>
        <div class="subagent-fold-list">${itemsHtml}</div>
      </details>
    `;
  }

  async function openUnifiedSessionDetailDrawer(uid) {
    const s = (state.sessions.merged || []).find((x) => x.uid === uid);
    if (!s) return;

    if (s.hasLocal) {
      openDrawer('会话详情（本地 + 云端）', s.title || s.session_key, '<div class="empty-state">加载并执行实时脱敏预览中...</div>');
      try {
        const terms = getDraftCustomTerms();
        const res = await apiFetch('/api/local/sync/preview', {
          method: 'POST',
          body: {
            session_key: s.session_key,
            custom_terms: terms,
          },
        });
        const sess = res.session || {};
        const turns = Array.isArray(res.turns) ? res.turns : [];
        const subagents = Array.isArray(res.subagent_summaries) ? res.subagent_summaries : [];
        const resolvedStatus = s.hasRemote && sess.sync_status !== 'partial' ? 'synced' : (sess.sync_status || s.sync_status);

        const metaHtml = `
          <div class="card" style="padding:12px;">
            <div class="row-gap" style="margin-bottom:6px;">
              ${agentBadgeHtml(sess.agent_type || s.agent_type)}
              ${syncStatusBadgeHtml(resolvedStatus, s.policy_decision)}
              ${sess.model || s.model ? `<span class="model-chip">${escapeHtml(sess.model || s.model)}</span>` : ''}
              ${s.active_share_count > 0 ? `<span class="badge badge-primary">已接力 ${s.active_share_count}</span>` : ''}
              ${s.active_link_count > 0 ? `<span class="badge badge-info">外链 ${s.active_link_count}</span>` : ''}
            </div>
            <div class="muted-meta">项目：<strong>${escapeHtml(sess.project_name || s.project_name || '-')}</strong> · <span class="mono">${escapeHtml(sess.workspace_path || s.workspace_path || '-')}</span></div>
            <div class="muted-meta" style="margin-top:4px;">共 ${turns.length} 条脱敏对话 · ${formatNumber(sess.tokens?.total_tokens || s.total_tokens || 0)} tokens</div>
          </div>
        `;

        const turnsHtml = renderCleanTurnCards(turns, { emptyText: '该会话暂无可展示的对话事件。' });
        const subagentHtml = renderSubagentSummarySection(subagents);

        const footerParts = [];
        if (s.sync_status !== 'synced') {
          footerParts.push(`<button type="button" class="btn btn-secondary btn-sm" id="drawer-unified-sync-btn">仅同步</button>`);
        }
        if (s.hasRemote && s.session_id) {
          footerParts.push(`<button type="button" class="btn btn-danger-outline btn-sm" id="drawer-unified-del-btn">删除云端</button>`);
        }
        openDrawer('会话详情', sess.title || s.title || s.session_key, metaHtml + turnsHtml + subagentHtml, footerParts.join(''));

        qs('drawer-unified-sync-btn')?.addEventListener('click', async (ev) => {
          await runUnifiedSync([s.session_key], ev.currentTarget);
          closeDrawer();
        });
        qs('drawer-unified-del-btn')?.addEventListener('click', () => {
          closeDrawer();
          openDeleteModal([s.session_id]);
        });
      } catch (err) {
        openDrawer('会话详情', s.title || s.session_key, `<div class="empty-state">加载预览失败：${escapeHtml(err.message)}</div>`);
      }
      return;
    }

    // Cloud-only session
    const sessionId = s.session_id;
    openDrawer('云端会话详情', s.title || sessionId, '<div class="empty-state">加载云端事件记录中...</div>');
    try {
      const res = await apiFetch(`/api/local/remote/sessions/detail?session_id=${encodeURIComponent(sessionId)}`);
      const sess = res.session || {};
      const events = Array.isArray(res.events) ? res.events : [];
      const subagents = Array.isArray(res.subagent_summaries) ? res.subagent_summaries : [];
      const files = Array.isArray(res.files_touched) ? res.files_touched : [];

      const headerHtml = `
        <div class="card" style="padding:12px;">
          <div class="row-gap" style="margin-bottom:6px;">
            ${agentBadgeHtml(sess.agent_type || s.agent_type)}
            ${syncStatusBadgeHtml('synced')}
            ${sess.model ? `<span class="model-chip">${escapeHtml(sess.model)}</span>` : ''}
            <span class="badge badge-muted">${Number(res.total_events || events.length)} 事件</span>
          </div>
          <div class="muted-meta">项目：<strong>${escapeHtml(sess.project_name || sess.project_key || '-')}</strong> · 成员：${escapeHtml(sess.employee_name || '-')}</div>
          ${files.length > 0 ? `<div class="muted-meta" style="margin-top:4px;">涉及文件：${files.slice(0, 8).map((f) => `<code>${escapeHtml(f)}</code>`).join(' ')}</div>` : ''}
        </div>
      `;

      const eventsHtml = renderCleanTurnCards(events, { emptyText: '暂无有效对话事件明细。' });
      const subagentHtml = renderSubagentSummarySection(subagents);

      const footer = `
        <button type="button" class="btn btn-danger-outline btn-sm" id="drawer-unified-del-btn">删除云端</button>
      `;
      openDrawer('云端会话详情', sess.title || sessionId, headerHtml + eventsHtml + subagentHtml, footer);

      qs('drawer-unified-del-btn')?.addEventListener('click', () => {
        closeDrawer();
        openDeleteModal([sessionId]);
      });
    } catch (err) {
      openDrawer('云端会话详情', sessionId, `<div class="empty-state">加载详情失败：${escapeHtml(err.message)}</div>`);
    }
  }

  const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;
  const STAGE_PROGRESSION = ['product', 'design', 'dev', 'qa', 'ops'];

  function nextRelayStage(currentStage) {
    const idx = STAGE_PROGRESSION.indexOf(String(currentStage || '').trim());
    if (idx >= 0 && idx + 1 < STAGE_PROGRESSION.length) {
      return STAGE_PROGRESSION[idx + 1];
    }
    if (idx === STAGE_PROGRESSION.length - 1) {
      return 'ops';
    }
    return 'dev';
  }

  function stageLabel(stage, explicitLabel) {
    return explicitLabel || STAGE_LABELS[stage] || stage || '协作';
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${Math.round(n)} B`;
  }

  function artifactDownloadUrl(shareId, artifactId, inline = false) {
    const p = new URLSearchParams({
      share_id: shareId || '',
      artifact_id: artifactId || '',
    });
    if (inline) p.set('inline', '1');
    if (state.token) p.set('token', state.token);
    return `/api/local/remote/shares/artifacts/download?${p.toString()}`;
  }

  async function uploadArtifactFile({ endpoint, idParam, idValue, file, stage = '', note = '', roundNumber = 0 }) {
    const p = new URLSearchParams({
      [idParam]: idValue,
      filename: file.name || 'artifact.bin',
      mime_type: file.type || 'application/octet-stream',
    });
    if (stage) p.set('stage', stage);
    if (note) p.set('note', note);
    if (roundNumber > 0) p.set('round_number', String(roundNumber));
    const headers = {
      'Content-Type': file.type || 'application/octet-stream',
    };
    if (state.token) headers['X-Local-Token'] = state.token;
    const resp = await fetch(`${endpoint}?${p.toString()}`, {
      method: 'POST',
      headers,
      body: file,
    });
    const text = await resp.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text };
    }
    if (!resp.ok) {
      throw new Error(data.error || `上传 ${file.name} 失败 (HTTP ${resp.status})`);
    }
    return {
      artifact: data.artifact || data,
      mcp_prompt: data.mcp_prompt || '',
    };
  }

  async function uploadStagedArtifacts(entries, opts) {
    const list = Array.isArray(entries) ? entries : [];
    const uploaded = [];
    const errors = [];
    let latestMcpPrompt = '';
    const startIndex = Number(opts.startIndex || 0);
    const totalCount = Number(opts.totalCount || list.length);
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i];
      if (typeof opts.onProgress === 'function') {
        opts.onProgress(startIndex + i + 1, totalCount, entry);
      }
      try {
        const res = await uploadArtifactFile({
          endpoint: opts.endpoint,
          idParam: opts.idParam,
          idValue: opts.idValue,
          file: entry.file,
          stage: opts.stage || '',
          note: (entry.note || opts.defaultNote || '').trim(),
          roundNumber: opts.roundNumber || 0,
        });
        uploaded.push(res.artifact);
        if (res.mcp_prompt) {
          latestMcpPrompt = res.mcp_prompt;
        }
      } catch (err) {
        errors.push({ file: entry.file, error: err });
      }
    }
    return { uploaded, errors, latestMcpPrompt };
  }

  async function uploadLocalArtifactPaths(entries, opts) {
    const list = Array.isArray(entries) ? entries : [];
    const uploaded = [];
    const errors = [];
    let latestMcpPrompt = '';
    const startIndex = Number(opts.startIndex || 0);
    const totalCount = Number(opts.totalCount || list.length);
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i];
      const item = entry.item || entry;
      if (typeof opts.onProgress === 'function') {
        opts.onProgress(startIndex + i + 1, totalCount, item);
      }
      try {
        const body = {
          [opts.idField]: opts.idValue,
          path: item.path,
          filename: item.name || '',
          stage: opts.stage || '',
          note: (entry.note || opts.defaultNote || '').trim(),
        };
        if (opts.roundNumber > 0) {
          body.round_number = opts.roundNumber;
        }
        const data = await apiFetch(opts.endpoint, {
          method: 'POST',
          body,
        });
        uploaded.push(data.artifact || data);
        if (data.mcp_prompt) {
          latestMcpPrompt = data.mcp_prompt;
        }
      } catch (err) {
        errors.push({ file: { name: item.name || item.path }, error: err });
      }
    }
    return { uploaded, errors, latestMcpPrompt };
  }

  function renderLocalArtifactCandidates({ listId, countId, selectAllBtnId, items, selectedMap, onChange }) {
    const listEl = qs(listId);
    const countEl = countId ? qs(countId) : null;
    const selectAllBtn = selectAllBtnId ? qs(selectAllBtnId) : null;
    const list = Array.isArray(items) ? items : [];
    const selectable = list.filter((it) => !it.too_large);

    if (countEl) {
      countEl.textContent = String(list.length);
    }
    const syncSelectAllLabel = () => {
      if (!selectAllBtn) return;
      selectAllBtn.disabled = selectable.length === 0;
      const allSelected = selectable.length > 0 && selectable.every((it) => selectedMap.has(it.path));
      selectAllBtn.textContent = allSelected ? '取消全选' : '全选可用';
    };
    syncSelectAllLabel();

    if (!listEl) return;
    if (list.length === 0) {
      listEl.innerHTML = '<div class="muted-meta">未在本机发现该会话的本地产物文件，可在下方手动拖拽或选择文件上传。</div>';
      return;
    }

    listEl.innerHTML = list
      .map((item, idx) => {
        const checked = !item.too_large && selectedMap.has(item.path);
        const noteVal = checked ? selectedMap.get(item.path)?.note || item.ai_note || '' : '';
        const srcCls = item.source === 'session_artifact' ? 'badge-source-artifact' : 'badge-source-touched';
        const srcLabel = item.source_label || (item.source === 'session_artifact' ? '会话产物' : '变更文件');
        const aiBadgeHtml = item.ai_recommended ? '<span class="badge badge-ai-rec">AI 推荐</span>' : '';
        return `
          <div class="local-artifact-row ${checked ? 'is-selected' : ''}" data-local-art-idx="${idx}">
            <label class="local-artifact-main">
              <div class="local-artifact-check-wrap">
                <input type="checkbox" class="local-artifact-cb" data-local-art-idx="${idx}" ${checked ? 'checked' : ''} ${item.too_large ? 'disabled' : ''} />
                <div class="local-artifact-info">
                  <div class="local-artifact-name-line">
                    ${aiBadgeHtml}
                    <span class="badge ${srcCls}">${escapeHtml(srcLabel)}</span>
                    <span class="local-artifact-name">${escapeHtml(item.name)}</span>
                  </div>
                  <div class="local-artifact-path" title="${escapeHtml(item.path)}">${escapeHtml(item.rel_path || item.path)}</div>
                </div>
              </div>
              <div class="local-artifact-side">
                <span class="staged-artifact-size">${formatBytes(item.size)}</span>
                ${item.too_large ? '<span class="badge badge-danger">超过 50MB</span>' : ''}
              </div>
            </label>
            ${
              checked
                ? `<input type="text" class="input input-sm local-artifact-note-input" data-local-art-note="${idx}" value="${escapeHtml(noteVal)}" placeholder="产物备注（可选）" />`
                : ''
            }
          </div>
        `;
      })
      .join('');

    listEl.querySelectorAll('.local-artifact-cb').forEach((cb) => {
      cb.addEventListener('change', () => {
        const idx = Number(cb.dataset.localArtIdx);
        const item = list[idx];
        if (!item || item.too_large) return;
        if (cb.checked) {
          const prevNote = selectedMap.get(item.path)?.note;
          selectedMap.set(item.path, { item, note: prevNote !== undefined ? prevNote : item.ai_note || '' });
        } else {
          selectedMap.delete(item.path);
        }
        renderLocalArtifactCandidates({ listId, countId, selectAllBtnId, items: list, selectedMap, onChange });
        if (typeof onChange === 'function') onChange();
      });
    });

    listEl.querySelectorAll('[data-local-art-note]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const idx = Number(inp.dataset.localArtNote);
        const item = list[idx];
        if (item && selectedMap.has(item.path)) {
          selectedMap.get(item.path).note = inp.value;
        }
      });
    });
  }

  function renderStagedArtifactsList(listId, items, onChange) {
    const listEl = qs(listId);
    if (!listEl) return;
    if (!Array.isArray(items) || items.length === 0) {
      listEl.innerHTML = '';
      return;
    }
    listEl.innerHTML = items
      .map(
        (item, idx) => `
      <div class="staged-artifact-row" data-staged-idx="${idx}">
        <div class="staged-artifact-meta">
          <span class="staged-artifact-name" title="${escapeHtml(item.file.name)}">${escapeHtml(item.file.name)}</span>
          <span class="staged-artifact-size">${formatBytes(item.file.size)}</span>
        </div>
        <input type="text" class="input input-sm" data-staged-note="${idx}" value="${escapeHtml(item.note || '')}" placeholder="产物备注（可选）" />
        <button type="button" class="btn btn-ghost btn-xs" data-staged-remove="${idx}">移除</button>
      </div>
    `
      )
      .join('');

    listEl.querySelectorAll('[data-staged-note]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const idx = Number(inp.dataset.stagedNote);
        if (items[idx]) items[idx].note = inp.value;
      });
    });
    listEl.querySelectorAll('[data-staged-remove]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.stagedRemove);
        if (idx >= 0 && idx < items.length) {
          items.splice(idx, 1);
          renderStagedArtifactsList(listId, items, onChange);
          if (typeof onChange === 'function') onChange();
        }
      });
    });
  }

  function bindArtifactDropzone({ dropzoneId, inputId, listId, getItems, onChange }) {
    const zone = qs(dropzoneId);
    const input = qs(inputId);
    if (!zone || !input) return;

    const addFiles = (fileList) => {
      const items = getItems();
      let added = 0;
      for (const file of Array.from(fileList || [])) {
        if (!file) continue;
        if (file.size > MAX_ARTIFACT_BYTES) {
          showToast(`${file.name} 超过 50MB 单文件限制，已跳过`, 'error');
          continue;
        }
        items.push({ file, note: '' });
        added += 1;
      }
      if (added > 0) {
        renderStagedArtifactsList(listId, items, onChange);
        if (typeof onChange === 'function') onChange();
      }
    };

    if (zone.dataset.bound === '1') return;
    zone.dataset.bound = '1';

    zone.addEventListener('click', (ev) => {
      if (ev.target === input) return;
      input.click();
    });
    zone.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        input.click();
      }
    });
    input.addEventListener('change', () => {
      if (input.files && input.files.length > 0) {
        addFiles(input.files);
        input.value = '';
      }
    });
    ['dragenter', 'dragover'].forEach((evt) => {
      zone.addEventListener(evt, (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        zone.classList.add('is-dragover');
      });
    });
    ['dragleave', 'dragend'].forEach((evt) => {
      zone.addEventListener(evt, (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        zone.classList.remove('is-dragover');
      });
    });
    zone.addEventListener('drop', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      zone.classList.remove('is-dragover');
      if (ev.dataTransfer?.files?.length) {
        addFiles(ev.dataTransfer.files);
      }
    });
  }

  function renderRelayChainTimeline(chain) {
    if (!Array.isArray(chain) || chain.length === 0) return '';
    const stepsHtml = chain
      .map((step, idx) => {
        const roundNum = Number(step.round_number || idx + 1);
        const label = stageLabel(step.stage, step.stage_label);
        const artCount = Array.isArray(step.artifacts) ? step.artifacts.length : Number(step.artifact_count || 0);
        return `
          <div class="relay-chain-step ${step.is_current ? 'is-current' : ''}">
            <div class="relay-chain-step-head">
              <div class="row-gap">
                <span class="badge ${step.is_current ? 'badge-success' : 'badge-primary'}">第 ${roundNum} 轮 · ${escapeHtml(label)}</span>
                <strong>${escapeHtml(step.title || step.id || '')}</strong>
                ${step.is_current ? '<span class="badge badge-info">当前节点</span>' : ''}
              </div>
              <div class="row-gap">
                ${artCount > 0 ? `<span class="badge badge-amber">产物 ${artCount}</span>` : ''}
                <span class="muted-meta">${escapeHtml(step.shared_by_name || '-')} · ${formatTime(step.created_at)}</span>
              </div>
            </div>
            ${step.handoff_note ? `<div class="relay-chain-step-note">${escapeHtml(step.handoff_note)}</div>` : ''}
          </div>
        `;
      })
      .join('');
    return `
      <div class="card" style="padding:12px;">
        <div class="turn-block-label" style="margin-top:0;margin-bottom:8px;">协作接力链（共 ${chain.length} 轮）</div>
        <div class="relay-chain-timeline">${stepsHtml}</div>
      </div>
    `;
  }

  function renderArtifactsSection(shareId, artifacts) {
    const list = Array.isArray(artifacts) ? artifacts : [];
    const itemsHtml =
      list.length === 0
        ? '<div class="muted-meta">暂无本轮或上游交付产物，可在下方追加上传。</div>'
        : `<div class="artifact-cards-list">${list
            .map((art) => {
              const targetShareId = art.share_id || shareId;
              const safeArtId = escapeHtml(art.id);
              const safeTargetShareId = escapeHtml(targetShareId);
              const mime = String(art.mime_type || '').toLowerCase();
              const isImg = mime.startsWith('image/');
              const inlineUrl = artifactDownloadUrl(targetShareId, art.id, true);
              const dlUrl = artifactDownloadUrl(targetShareId, art.id, false);
              const roundNum = Number(art.round_number || 1);
              const sLabel = stageLabel(art.stage, art.stage_label);
              return `
                <div class="artifact-card">
                  <div class="artifact-card-head">
                    <div>
                      <div class="row-gap" style="margin-bottom:4px;">
                        <span class="badge badge-primary">第 ${roundNum} 轮 · ${escapeHtml(sLabel)}</span>
                        <span class="artifact-card-title">${escapeHtml(art.file_name || '未命名产物')}</span>
                      </div>
                      <div class="muted-meta">
                        ${formatBytes(art.file_size)}
                        ${art.uploaded_by_name ? ` · 上传者：${escapeHtml(art.uploaded_by_name)}` : ''}
                        ${art.created_at ? ` · ${formatTime(art.created_at)}` : ''}
                      </div>
                    </div>
                    <div class="artifact-card-actions">
                      <a href="${escapeHtml(dlUrl)}" download="${escapeHtml(art.file_name || 'artifact')}" target="_blank" rel="noopener" class="btn btn-secondary btn-xs">下载</a>
                      ${
                        art.can_delete
                          ? `<button type="button" class="btn btn-danger-outline btn-xs" data-delete-artifact="${safeArtId}" data-artifact-share-id="${safeTargetShareId}">删除</button>`
                          : ''
                      }
                    </div>
                  </div>
                  ${art.note ? `<div class="muted-meta">说明：${escapeHtml(art.note)}</div>` : ''}
                  ${isImg ? `<img class="artifact-thumb" src="${escapeHtml(inlineUrl)}" alt="${escapeHtml(art.file_name || '')}" loading="lazy" />` : ''}
                  ${
                    art.text_preview
                      ? `<details class="artifact-text-preview"><summary>预览文本内容</summary><pre>${escapeHtml(art.text_preview)}</pre></details>`
                      : ''
                  }
                </div>
              `;
            })
            .join('')}</div>`;
    return `
      <div class="card" style="padding:12px;">
        <div class="turn-block-label" style="margin-top:0;margin-bottom:8px;">各轮交付产物（${list.length}）</div>
        ${itemsHtml}
        <div class="drawer-upload-panel" style="margin-top:10px;">
          <div class="turn-block-label" style="margin-top:0;">+ 追加上传本轮/接力产物</div>
          <div class="drawer-upload-controls">
            <div>
              <label class="field-label" for="drawer-artifact-stage">阶段</label>
              <select id="drawer-artifact-stage" class="input input-sm">
                <option value="general">通用协作 (general)</option>
                <option value="product">产品规划 (product)</option>
                <option value="design">设计出图 (design)</option>
                <option value="dev">开发实现 (dev)</option>
                <option value="qa">测试验收 (qa)</option>
                <option value="ops">发布运维 (ops)</option>
              </select>
            </div>
            <div>
              <label class="field-label" for="drawer-artifact-note">默认产物说明（可选）</label>
              <input type="text" id="drawer-artifact-note" class="input input-sm" placeholder="如：PRD v2 定稿 / 联调报错截图" />
            </div>
          </div>
          <div id="drawer-artifact-dropzone" class="artifact-dropzone" tabindex="0" role="button" aria-label="选择或拖拽追加产物">
            <div class="artifact-dropzone-text">拖拽文件到此处，或 <span class="link-like">点击选择文件</span>（单个 ≤ 50MB）</div>
            <input type="file" id="drawer-artifact-files-input" multiple class="is-hidden" />
          </div>
          <div id="drawer-artifact-staged-list" class="staged-artifact-list"></div>
          <div class="row-between" style="margin-top:2px;">
            <button type="button" id="drawer-scan-local-artifacts-btn" class="btn btn-secondary btn-xs">扫描当前会话本地产物</button>
            <button type="button" id="drawer-artifact-upload-btn" class="btn btn-primary btn-xs" disabled>上传已选产物</button>
          </div>
          <div id="drawer-local-artifacts-box" class="local-artifacts-box is-hidden" style="margin-bottom:0;">
            <div class="local-artifacts-head">
              <div class="row-gap">
                <span class="local-artifacts-title">识别到的本地产物</span>
                <span id="drawer-local-count" class="badge badge-muted">0</span>
              </div>
              <button type="button" id="drawer-local-select-all-btn" class="btn btn-ghost btn-xs" disabled>全选可用</button>
            </div>
            <div id="drawer-local-artifacts-list" class="local-artifacts-list"></div>
          </div>
        </div>
      </div>
    `;
  }

  function updateRelayBadges() {
    const unack = Number(state.relay.unackCount || 0);
    const navBadge = qs('nav-relay-badge');
    if (navBadge) {
      if (unack > 0) {
        navBadge.textContent = String(unack);
        navBadge.classList.remove('is-hidden');
      } else {
        navBadge.classList.add('is-hidden');
      }
    }
    const recvBadge = qs('relay-recv-count');
    if (recvBadge) {
      if (unack > 0) {
        recvBadge.textContent = String(unack);
        recvBadge.classList.remove('is-hidden');
      } else {
        recvBadge.classList.add('is-hidden');
      }
    }
    const sentBadge = qs('relay-sent-count');
    if (sentBadge) {
      const sentCount = (state.relay.sentShares || []).length;
      if (sentCount > 0) {
        sentBadge.textContent = String(sentCount);
        sentBadge.classList.remove('is-hidden');
      } else {
        sentBadge.classList.add('is-hidden');
      }
    }
    const linksBadge = qs('relay-links-count');
    if (linksBadge) {
      const linksCount = (state.relay.shareLinks || []).length;
      if (linksCount > 0) {
        linksBadge.textContent = String(linksCount);
        linksBadge.classList.remove('is-hidden');
      } else {
        linksBadge.classList.add('is-hidden');
      }
    }
  }

  async function refreshRelayUnreadBadge() {
    if (!isAccountLoggedIn()) {
      state.relay.unackCount = 0;
      updateRelayBadges();
      return;
    }
    if (state.relay.badgeFetching) return;
    state.relay.badgeFetching = true;
    try {
      const res = await apiFetch('/api/local/remote/shares?box=received&unacknowledged_only=true&limit=1');
      state.relay.unackCount = Number(res.unacknowledged_count || 0);
      updateRelayBadges();
    } catch {
      // keep existing badge on transient errors
    } finally {
      state.relay.badgeFetching = false;
    }
  }

  function normalizeRelayMyStatus(sh) {
    const raw = String(sh?.my_status || '').trim().toLowerCase();
    if (raw === 'ignored' || raw === 'handed_off' || raw === 'acknowledged') {
      return raw;
    }
    return 'pending';
  }

  function updateRelayStatusTabCounts(shares = state.relay.receivedShares || []) {
    const counts = { pending: 0, acknowledged: 0, handed_off: 0, ignored: 0 };
    for (const sh of shares) {
      counts[normalizeRelayMyStatus(sh)] += 1;
    }
    const map = [
      ['relay-status-pending-count', counts.pending],
      ['relay-status-ack-count', counts.acknowledged],
      ['relay-status-handed-count', counts.handed_off],
      ['relay-status-ignored-count', counts.ignored],
    ];
    for (const [id, n] of map) {
      const el = qs(id);
      if (!el) continue;
      if (n > 0) {
        el.textContent = String(n);
        el.classList.remove('is-hidden');
      } else {
        el.classList.add('is-hidden');
      }
    }
  }

  function syncRelayFilterBarVisibility() {
    const sub = state.relay.subTab;
    const stageSel = qs('relay-stage-filter');
    const statusTabs = qs('relay-received-status-tabs');
    if (stageSel) stageSel.classList.toggle('is-hidden', sub === 'links');
    if (statusTabs) statusTabs.classList.toggle('is-hidden', sub !== 'received');
    document.querySelectorAll('[data-relay-status]').forEach((btn) => {
      const active = btn.dataset.relayStatus === state.relay.receivedStatusTab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }

  function switchRelaySubTab(subtab, opts = {}) {
    const next = subtab === 'sent' || subtab === 'links' ? subtab : 'received';
    state.relay.subTab = next;
    document.querySelectorAll('[data-relay-tab]').forEach((btn) => {
      const active = btn.dataset.relayTab === next;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    syncRelayFilterBarVisibility();
    if (opts.skipLoad) {
      return;
    }
    if (!isAccountLoggedIn()) {
      renderRelayList();
      return;
    }
    if (next === 'received') {
      loadRelayReceivedShares();
    } else if (next === 'sent') {
      loadRelaySentShares();
    } else {
      loadRelayShareLinks();
    }
  }

  function scheduleRelayHighlightClear() {
    if (state.relay.highlightTimer) {
      clearTimeout(state.relay.highlightTimer);
    }
    state.relay.highlightTimer = setTimeout(() => {
      state.relay.highlightShareId = '';
      state.relay.highlightLinkId = '';
      state.relay.highlightTimer = null;
      document.querySelectorAll('.relay-card.is-just-created').forEach((el) => {
        el.classList.remove('is-just-created');
      });
    }, 3500);
  }

  async function navigateAfterShareCreated({ subTab, highlightId = '', stageVal = '' }) {
    closeShareModal();
    closeDrawer();

    if (state.relay.query) {
      state.relay.query = '';
      const searchEl = qs('relay-search-input');
      if (searchEl) searchEl.value = '';
    }
    if (subTab === 'sent' && state.relay.stageFilter && stageVal && state.relay.stageFilter !== stageVal) {
      state.relay.stageFilter = '';
      const stageSel = qs('relay-stage-filter');
      if (stageSel) stageSel.value = '';
    }

    state.relay.highlightShareId = subTab === 'sent' ? String(highlightId || '') : '';
    state.relay.highlightLinkId = subTab === 'links' ? String(highlightId || '') : '';
    if (highlightId) {
      scheduleRelayHighlightClear();
    }

    switchRelaySubTab(subTab, { skipLoad: true });
    if (state.activeTab !== 'relay') {
      switchTab('relay');
    } else {
      await loadRelayTab();
    }

    window.scrollTo({ top: 0, behavior: 'smooth' });
    document.querySelector('.main-area')?.scrollTo?.(0, 0);
    requestAnimationFrame(() => {
      document.querySelector('.relay-card.is-just-created')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }

  async function loadRelayTab() {
    const loggedIn = isAccountLoggedIn();
    qs('relay-offline-banner')?.classList.toggle('is-hidden', loggedIn);
    syncRelayFilterBarVisibility();

    if (!loggedIn) {
      state.relay.unackCount = 0;
      updateRelayBadges();
      const listEl = qs('relay-list');
      if (listEl) {
        listEl.innerHTML = relayLoggedOutEmptyHtml();
      }
      return;
    }

    state.relay.loading = true;
    state.relay.loadedOnce = true;
    try {
      await Promise.all([
        loadRelayReceivedShares(state.relay.subTab === 'received'),
        loadRelaySentShares(state.relay.subTab === 'sent'),
        loadRelayShareLinks(state.relay.subTab === 'links'),
      ]);
      renderRelayList();
    } finally {
      state.relay.loading = false;
    }
  }

  async function loadRelayReceivedShares(shouldRender = true) {
    const listEl = qs('relay-list');
    if (shouldRender && listEl && state.relay.receivedShares.length === 0) {
      listEl.innerHTML = '<div class="empty-state">正在加载待接力列表...</div>';
    }
    try {
      const res = await apiFetch('/api/local/remote/shares?box=received');
      state.relay.receivedShares = Array.isArray(res.shares) ? res.shares : [];
      state.relay.unackCount = Number(res.unacknowledged_count || 0);
      updateRelayBadges();
      if (shouldRender && state.relay.subTab === 'received') {
        renderRelayList();
      }
    } catch (err) {
      if (shouldRender && state.relay.subTab === 'received' && listEl) {
        listEl.innerHTML = `<div class="empty-state">加载待接力失败：${escapeHtml(err.message)}</div>`;
      }
    }
  }

  async function loadRelaySentShares(shouldRender = true) {
    const listEl = qs('relay-list');
    if (shouldRender && listEl && state.relay.sentShares.length === 0) {
      listEl.innerHTML = '<div class="empty-state">正在加载我发起的接力...</div>';
    }
    try {
      const res = await apiFetch('/api/local/remote/shares?box=sent');
      state.relay.sentShares = Array.isArray(res.shares) ? res.shares : [];
      updateRelayBadges();
      if (shouldRender && state.relay.subTab === 'sent') {
        renderRelayList();
      }
    } catch (err) {
      if (shouldRender && state.relay.subTab === 'sent' && listEl) {
        listEl.innerHTML = `<div class="empty-state">加载我发起的接力失败：${escapeHtml(err.message)}</div>`;
      }
    }
  }

  async function loadRelayShareLinks(shouldRender = true) {
    const listEl = qs('relay-list');
    if (shouldRender && listEl && state.relay.shareLinks.length === 0) {
      listEl.innerHTML = '<div class="empty-state">正在加载只读外链...</div>';
    }
    try {
      const res = await apiFetch('/api/local/remote/share-links');
      const links = Array.isArray(res.links)
        ? res.links
        : Array.isArray(res.share_links)
          ? res.share_links
          : [];
      state.relay.shareLinks = links;
      updateRelayBadges();
      if (shouldRender && state.relay.subTab === 'links') {
        renderRelayList();
      }
    } catch (err) {
      if (shouldRender && state.relay.subTab === 'links' && listEl) {
        listEl.innerHTML = `<div class="empty-state">加载只读外链失败：${escapeHtml(err.message)}</div>`;
      }
    }
  }

  function relayLoggedOutEmptyHtml() {
    return `
      <div class="empty-state">
        <div>请先登录团队账号，即可查看待接力任务、我发起的接力及只读外链。</div>
        <div class="empty-state-actions">
          <button type="button" class="btn btn-primary btn-sm" data-relay-empty-action="login">立即登录账号</button>
        </div>
      </div>
    `;
  }

  function renderRelayList() {
    const listEl = qs('relay-list');
    if (!listEl) return;
    if (!isAccountLoggedIn()) {
      listEl.innerHTML = relayLoggedOutEmptyHtml();
      return;
    }

    const sub = state.relay.subTab;
    const stageFilter = state.relay.stageFilter || '';
    const needle = (state.relay.query || '').trim().toLowerCase();

    if (sub === 'received') {
      const allRecv = state.relay.receivedShares || [];
      updateRelayStatusTabCounts(allRecv);
      const statusTab = state.relay.receivedStatusTab || 'pending';
      let shares = allRecv.filter((sh) => normalizeRelayMyStatus(sh) === statusTab);
      if (stageFilter) shares = shares.filter((sh) => sh.stage === stageFilter);
      if (needle) {
        shares = shares.filter((sh) => {
          const hay = [sh.title, sh.handoff_note, sh.shared_by_name, sh.project_name, sh.project_key, sh.session_id]
            .join(' ')
            .toLowerCase();
          return hay.includes(needle);
        });
      }
      if (shares.length === 0) {
        const emptyHints = {
          pending: '暂无待接力的协作任务，你可以从本地会话发起新接力。',
          acknowledged: '暂无已接力的协作任务。',
          handed_off: '暂无已向下游移交的协作任务。',
          ignored: '暂无已忽略的协作任务。',
        };
        const showCta = !stageFilter && !needle && statusTab === 'pending';
        listEl.innerHTML = `
          <div class="empty-state">
            <div>${emptyHints[statusTab] || emptyHints.pending}</div>
            ${
              showCta
                ? `<div class="empty-state-actions">
                     <button type="button" class="btn btn-secondary btn-sm" data-relay-empty-action="sessions">查看我的会话</button>
                     <button type="button" class="btn btn-primary btn-sm" data-relay-empty-action="share">+ 发起首次接力</button>
                   </div>`
                : ''
            }
          </div>
        `;
        return;
      }

      const statusBadgeMap = {
        pending: '<span class="badge badge-warn">待接力</span>',
        acknowledged: '<span class="badge badge-success">已接力</span>',
        handed_off: '<span class="badge badge-primary">已移交</span>',
        ignored: '<span class="badge badge-muted">已忽略</span>',
      };

      listEl.innerHTML = shares
        .map((sh) => {
          const safeId = escapeHtml(sh.id);
          const myStatus = normalizeRelayMyStatus(sh);
          const sessCount = Number(sh.session_count || (Array.isArray(sh.session_ids) ? sh.session_ids.length : 1) || 1);
          const artCount = Number(sh.chain_artifact_count || sh.artifact_count || 0);
          const agentBadges = Array.isArray(sh.agent_types)
            ? sh.agent_types.map((ag) => agentBadgeHtml(ag)).join('')
            : '';
          const title = escapeHtml(sh.title || sh.session_id || '协作接力');

          let actionsHtml = '';
          if (myStatus === 'pending') {
            actionsHtml = `
              ${sh.mcp_prompt ? `<button type="button" class="btn btn-primary btn-xs" data-relay-copy-mcp="${safeId}">复制提示词</button>` : ''}
              <button type="button" class="btn btn-secondary btn-xs" data-relay-ack="${safeId}">确认接力</button>
              <button type="button" class="btn btn-secondary btn-xs" data-relay-next="${safeId}">继续移交</button>
              <button type="button" class="btn btn-ghost btn-xs" data-relay-ignore="${safeId}">忽略</button>
            `;
          } else if (myStatus === 'acknowledged') {
            actionsHtml = `
              ${sh.mcp_prompt ? `<button type="button" class="btn btn-primary btn-xs" data-relay-copy-mcp="${safeId}">复制提示词</button>` : ''}
              <button type="button" class="btn btn-secondary btn-xs" data-relay-next="${safeId}">继续移交</button>
              <button type="button" class="btn btn-ghost btn-xs" data-relay-ignore="${safeId}">忽略</button>
            `;
          } else if (myStatus === 'handed_off') {
            actionsHtml = `
              ${sh.mcp_prompt ? `<button type="button" class="btn btn-primary btn-xs" data-relay-copy-mcp="${safeId}">复制提示词</button>` : ''}
              <button type="button" class="btn btn-secondary btn-xs" data-relay-next="${safeId}">再次移交</button>
              <button type="button" class="btn btn-secondary btn-xs" data-relay-detail="${safeId}">详情</button>
            `;
          } else {
            actionsHtml = `
              <button type="button" class="btn btn-secondary btn-xs" data-relay-restore="${safeId}">恢复待接力</button>
              <button type="button" class="btn btn-secondary btn-xs" data-relay-detail="${safeId}">详情</button>
            `;
          }

          return `
            <div class="relay-card is-clickable ${myStatus === 'pending' ? 'is-unacked' : ''}" data-share-card="${safeId}">
              <div class="relay-card-main">
                <div class="relay-card-top">
                  <span class="badge badge-primary">${escapeHtml(sh.stage_label || STAGE_LABELS[sh.stage] || sh.stage || '协作')}</span>
                  ${statusBadgeMap[myStatus] || statusBadgeMap.pending}
                  <span class="relay-card-title" title="${title}">${title}</span>
                  <span class="relay-card-time tabular">${formatTime(sh.created_at)}</span>
                </div>
                ${sh.handoff_note ? `<p class="relay-card-note">${escapeHtml(sh.handoff_note)}</p>` : ''}
                <div class="relay-card-meta">
                  <span>来自 <strong>${escapeHtml(sh.shared_by_name || '-')}</strong></span>
                  <span>· ${escapeHtml(sh.project_name || sh.project_key || '未绑定项目')}</span>
                  ${agentBadges ? `<span>·</span> ${agentBadges}` : ''}
                  ${artCount > 0 ? `<span class="badge badge-amber">产物 ${artCount}</span>` : ''}
                  ${sessCount > 1 ? `<span class="badge badge-muted">${sessCount} 会话</span>` : ''}
                </div>
              </div>
              <div class="relay-card-actions">${actionsHtml}</div>
            </div>
          `;
        })
        .join('');
      return;
    }

    if (sub === 'sent') {
      let sent = state.relay.sentShares || [];
      if (stageFilter) sent = sent.filter((sh) => sh.stage === stageFilter);
      if (needle) {
        sent = sent.filter((sh) => {
          const targetNames = (sh.targets || []).map((t) => t.target_name).join(' ');
          const hay = [sh.title, sh.handoff_note, targetNames, sh.project_name, sh.project_key, sh.session_id]
            .join(' ')
            .toLowerCase();
          return hay.includes(needle);
        });
      }
      if (sent.length === 0) {
        const showCta = !stageFilter && !needle;
        listEl.innerHTML = `
          <div class="empty-state">
            <div>${showCta ? '暂无我发起的团队接力，从会话或右上角即可快速创建。' : '当前筛选条件下没有我发起的团队接力。'}</div>
            ${
              showCta
                ? `<div class="empty-state-actions">
                     <button type="button" class="btn btn-secondary btn-sm" data-relay-empty-action="sessions">查看我的会话</button>
                     <button type="button" class="btn btn-primary btn-sm" data-relay-empty-action="share">+ 发起首次接力</button>
                   </div>`
                : ''
            }
          </div>
        `;
        return;
      }

      const renderSentCard = (sh, groupBadgeHtml) => {
        const safeId = escapeHtml(sh.id);
        const targetNames = (sh.targets || []).map((t) => t.target_name).filter(Boolean).join(', ') || '全团队';
        const sessCount = Number(sh.session_count || (Array.isArray(sh.session_ids) ? sh.session_ids.length : 1) || 1);
        const artCount = Number(sh.chain_artifact_count || sh.artifact_count || 0);
        const downstreamCount = Number(sh.downstream_count || 0);
        const agentBadges = Array.isArray(sh.agent_types)
          ? sh.agent_types.map((ag) => agentBadgeHtml(ag)).join('')
          : '';
        const title = escapeHtml(sh.title || sh.session_id || '团队接力');
        const justCreatedCls = state.relay.highlightShareId && sh.id === state.relay.highlightShareId ? ' is-just-created' : '';
        const autoArtJob = state.relay.autoArtifactJobs?.get(sh.id);
        const autoArtBadgeHtml = autoArtJob
          ? `<span class="relay-card-agent-badge" title="${escapeHtml(autoArtJob.message || '本地 Agent 分析上传产物中')}"><span class="relay-card-agent-dot"></span>${escapeHtml(autoArtJob.shortLabel || 'Agent 分析产物中...')}</span>`
          : '';
        return `
          <div class="relay-card is-clickable${justCreatedCls}" data-share-card="${safeId}">
            <div class="relay-card-main">
              <div class="relay-card-top">
                <span class="badge badge-primary">${escapeHtml(sh.stage_label || STAGE_LABELS[sh.stage] || sh.stage || '协作')}</span>
                ${groupBadgeHtml}
                <span class="relay-card-title" title="${title}">${title}</span>
                <span class="relay-card-time tabular">${formatTime(sh.created_at)}</span>
              </div>
              ${sh.handoff_note ? `<p class="relay-card-note">${escapeHtml(sh.handoff_note)}</p>` : ''}
              <div class="relay-card-meta">
                <span>接收方：${escapeHtml(targetNames)}</span>
                <span class="tabular">· 已读 ${Number(sh.viewed_count || 0)} · 已确认 ${Number(sh.acknowledged_count || 0)}${downstreamCount > 0 ? ` · 下游移交 ${downstreamCount}` : ''}</span>
                ${agentBadges ? `<span>·</span> ${agentBadges}` : ''}
                ${artCount > 0 ? `<span class="badge badge-amber">产物 ${artCount}</span>` : ''}
                ${autoArtBadgeHtml}
                ${sessCount > 1 ? `<span class="badge badge-muted">${sessCount} 会话</span>` : ''}
              </div>
            </div>
            <div class="relay-card-actions">
              ${sh.mcp_prompt ? `<button type="button" class="btn btn-primary btn-xs" data-relay-copy-sent-mcp="${safeId}">复制提示词</button>` : ''}
              <button type="button" class="btn btn-secondary btn-xs" data-relay-detail="${safeId}">详情</button>
              <button type="button" class="btn btn-danger-outline btn-xs" data-relay-revoke-share="${safeId}">撤销</button>
            </div>
          </div>
        `;
      };

      const sentGroups = [
        { key: 'pending', label: '待对方接力', badge: '<span class="badge badge-warn">待对方接力</span>', items: [] },
        { key: 'acked', label: '对方已接力', badge: '<span class="badge badge-success">对方已接力</span>', items: [] },
        { key: 'handed_off', label: '已继续移交', badge: '<span class="badge badge-primary">已继续移交</span>', items: [] },
      ];
      for (const sh of sent) {
        const downstream = Number(sh.downstream_count || 0);
        const acked = Number(sh.acknowledged_count || 0);
        const handedOff = Number(sh.handed_off_count || 0);
        if (downstream > 0) {
          sentGroups[2].items.push(sh);
        } else if (acked > 0 || handedOff > 0) {
          sentGroups[1].items.push(sh);
        } else {
          sentGroups[0].items.push(sh);
        }
      }

      listEl.innerHTML = sentGroups
        .filter((g) => g.items.length > 0)
        .map(
          (g) => `
            <div class="relay-sent-group">
              <div class="relay-sent-group-header">
                <span>${escapeHtml(g.label)}</span>
                <span class="pill-count">${g.items.length}</span>
              </div>
              <div class="relay-sent-group-list">
                ${g.items.map((sh) => renderSentCard(sh, g.badge)).join('')}
              </div>
            </div>
          `
        )
        .join('');
      return;
    }

    // Read-only external links
    let links = state.relay.shareLinks || [];
    if (needle) {
      links = links.filter((lnk) => {
        const hay = [lnk.title, lnk.note, lnk.share_url, lnk.project_name, lnk.session_id].join(' ').toLowerCase();
        return hay.includes(needle);
      });
    }
    if (links.length === 0) {
      const showCta = !needle;
      listEl.innerHTML = `
        <div class="empty-state">
          <div>${showCta ? '暂无只读分享外链，可通过「+ 发起接力 → 只读外链」生成。' : '当前筛选条件下没有匹配的分享外链。'}</div>
          ${
            showCta
              ? `<div class="empty-state-actions">
                   <button type="button" class="btn btn-secondary btn-sm" data-relay-empty-action="sessions">查看我的会话</button>
                   <button type="button" class="btn btn-primary btn-sm" data-relay-empty-action="share">+ 发起接力</button>
                 </div>`
              : ''
          }
        </div>
      `;
      return;
    }

    listEl.innerHTML = links
      .map((lnk) => {
        const safeId = escapeHtml(lnk.id);
        const url = escapeHtml(lnk.share_url || '');
        const sessCount = Number(lnk.session_count || (Array.isArray(lnk.session_ids) ? lnk.session_ids.length : 1) || 1);
        const linkArtCount = Number(lnk.artifact_count || 0);
        const agentBadges = Array.isArray(lnk.agent_types)
          ? lnk.agent_types.map((ag) => agentBadgeHtml(ag)).join('')
          : '';
        const title = escapeHtml(lnk.title || lnk.session_id || '只读外链');
        const expiryText = lnk.expires_at ? `过期：${formatTime(lnk.expires_at)}` : '永久有效';
        const justCreatedCls = state.relay.highlightLinkId && lnk.id === state.relay.highlightLinkId ? ' is-just-created' : '';
        return `
          <div class="relay-card${justCreatedCls}">
            <div class="relay-card-main">
              <div class="relay-card-top">
                <span class="badge ${lnk.status === 'active' ? 'badge-success' : 'badge-muted'}">${lnk.status === 'active' ? '有效' : escapeHtml(lnk.status || '已失效')}</span>
                <span class="relay-card-title" title="${title}">${title}</span>
                <span class="relay-card-time tabular">${expiryText}</span>
              </div>
              <div class="relay-card-meta">
                ${url ? `<span class="relay-card-url" title="${url}">${url}</span>` : ''}
                <span class="tabular">· 浏览 ${Number(lnk.view_count || 0)} 次</span>
                ${agentBadges ? `<span>·</span> ${agentBadges}` : ''}
                ${linkArtCount > 0 ? `<span class="badge badge-amber">产物 ${linkArtCount}</span>` : ''}
                ${sessCount > 1 ? `<span class="badge badge-muted">${sessCount} 会话</span>` : ''}
              </div>
            </div>
            <div class="relay-card-actions">
              ${url ? `<button type="button" class="btn btn-secondary btn-xs" data-relay-copy-link="${url}">复制链接</button>` : ''}
              ${lnk.status === 'active' ? `<button type="button" class="btn btn-danger-outline btn-xs" data-relay-revoke-link="${safeId}">撤销</button>` : ''}
            </div>
          </div>
        `;
      })
      .join('');
  }

  async function openShareDetailDrawer(shareId) {
    openDrawer('团队协作分享详情', shareId, '<div class="empty-state">加载中...</div>');
    try {
      const res = await apiFetch(`/api/local/remote/shares/detail?share_id=${encodeURIComponent(shareId)}`);
      const sh = res.share || res;
      const events = Array.isArray(res.events) ? res.events : [];
      const bundledSessions = Array.isArray(res.sessions) ? res.sessions : [];
      const chain = Array.isArray(res.relay_chain) ? res.relay_chain : [];
      const artifacts =
        Array.isArray(res.chain_artifacts) && res.chain_artifacts.length > 0
          ? res.chain_artifacts
          : Array.isArray(res.artifacts)
          ? res.artifacts
          : Array.isArray(sh.artifacts)
          ? sh.artifacts
          : [];
      const isBundle = bundledSessions.length > 1 || (sh.share_scope === 'project' && bundledSessions.length > 0);
      const sessCount = Number(sh.session_count || bundledSessions.length || 1);
      const agentBadges = Array.isArray(sh.agent_types)
        ? sh.agent_types.map((ag) => agentBadgeHtml(ag)).join('')
        : '';

      const headerCard = `
        <div class="card" style="padding:12px;">
          <div class="row-gap" style="margin-bottom:6px;">
            <span class="badge badge-primary">${escapeHtml(sh.stage_label || sh.stage || '协作')}</span>
            ${isBundle ? `<span class="badge badge-info">项目分享 · ${sessCount} 会话</span>` : ''}
            ${sh.parent_share_id ? `<span class="badge badge-muted">接力自 #${escapeHtml(String(sh.parent_share_id).slice(0, 8))}</span>` : ''}
            ${agentBadges}
            <span class="muted-meta">来自 ${escapeHtml(sh.shared_by_name || '-')}</span>
          </div>
          ${sh.handoff_note ? `<pre class="turn-text">${escapeHtml(sh.handoff_note)}</pre>` : ''}
          ${
            sh.mcp_prompt
              ? `<div class="turn-block-label">MCP 接力提示词</div><pre class="code-box">${escapeHtml(sh.mcp_prompt)}</pre>`
              : ''
          }
        </div>
      `;

      const chainHtml = renderRelayChainTimeline(chain);
      const artifactsHtml = renderArtifactsSection(shareId, artifacts);

      let detailContentHtml = '';
      if (isBundle) {
        detailContentHtml = bundledSessions
          .map((item, idx) => {
            const s = item.session || {};
            const sEvents = Array.isArray(item.events) ? item.events : [];
            const sSubagents = Array.isArray(item.subagent_summaries) ? item.subagent_summaries : [];
            const sTitle = s.title || s.session_id || `会话 #${idx + 1}`;
            return `
              <details class="public-session-card" ${idx === 0 ? 'open' : ''}>
                <summary class="public-session-summary">
                  <div class="row-gap">
                    ${agentBadgeHtml(s.agent_type)}
                    <span>${escapeHtml(sTitle)}</span>
                    ${s.model ? `<span class="model-chip">${escapeHtml(s.model)}</span>` : ''}
                  </div>
                  <span class="muted-meta tabular">${Number(item.total_events || sEvents.length)} 轮 · ${formatNumber(s.total_tokens || 0)} tokens</span>
                </summary>
                <div class="public-session-body">
                  ${renderCleanTurnCards(sEvents, { emptyText: '该会话暂无对话事件明细。' })}
                  ${renderSubagentSummarySection(sSubagents)}
                </div>
              </details>
            `;
          })
          .join('');
      } else {
        detailContentHtml =
          renderCleanTurnCards(events, { emptyText: '暂无有效对话事件明细。' }) +
          renderSubagentSummarySection(res.subagent_summaries);
      }

      const footer = `
        ${sh.mcp_prompt ? `<button type="button" class="btn btn-secondary btn-sm" id="drawer-copy-mcp-btn">复制 MCP 提示词</button>` : ''}
        <button type="button" class="btn btn-secondary btn-sm" id="drawer-relay-next-btn">继续向下游接力分享</button>
        ${sh.my_status !== 'acknowledged' && sh.is_recipient !== false ? `<button type="button" class="btn btn-primary btn-sm" id="drawer-ack-share-btn">确认接收</button>` : ''}
      `;
      openDrawer('团队协作分享详情', sh.title || shareId, headerCard + chainHtml + artifactsHtml + detailContentHtml, footer);

      const drawerStaged = [];
      const drawerSelectedLocalPaths = new Map();
      let drawerLocalItems = [];
      const stageSel = qs('drawer-artifact-stage');
      if (stageSel && sh.stage) {
        stageSel.value = STAGE_LABELS[sh.stage] ? sh.stage : 'general';
      }
      const syncDrawerUploadBtn = () => {
        const upBtn = qs('drawer-artifact-upload-btn');
        const total = drawerStaged.length + drawerSelectedLocalPaths.size;
        if (upBtn) {
          upBtn.disabled = total === 0;
          upBtn.textContent = total > 0 ? `上传已选产物 (${total})` : '上传已选产物';
        }
      };
      bindArtifactDropzone({
        dropzoneId: 'drawer-artifact-dropzone',
        inputId: 'drawer-artifact-files-input',
        listId: 'drawer-artifact-staged-list',
        getItems: () => drawerStaged,
        onChange: syncDrawerUploadBtn,
      });

      const drawerSessionIds = Array.isArray(sh.session_ids) && sh.session_ids.length > 0
        ? sh.session_ids
        : sh.session_id
        ? [sh.session_id]
        : [];
      const drawerFilesTouched = Array.isArray(res.files_touched)
        ? res.files_touched.map((f) => (typeof f === 'string' ? f : f?.path)).filter(Boolean)
        : [];
      const drawerWorkspacePath = res.session?.workspace_path || '';

      const renderDrawerLocalList = () => {
        renderLocalArtifactCandidates({
          listId: 'drawer-local-artifacts-list',
          countId: 'drawer-local-count',
          selectAllBtnId: 'drawer-local-select-all-btn',
          items: drawerLocalItems,
          selectedMap: drawerSelectedLocalPaths,
          onChange: syncDrawerUploadBtn,
        });
      };

      qs('drawer-scan-local-artifacts-btn')?.addEventListener('click', async () => {
        const scanBtn = qs('drawer-scan-local-artifacts-btn');
        const box = qs('drawer-local-artifacts-box');
        const listEl = qs('drawer-local-artifacts-list');
        if (box) box.classList.remove('is-hidden');
        if (listEl) listEl.innerHTML = '<div class="muted-meta">正在扫描当前会话关联产物...</div>';
        if (scanBtn) scanBtn.disabled = true;
        try {
          const scanRes = await apiFetch('/api/local/sessions/artifacts', {
            method: 'POST',
            body: {
              session_ids: drawerSessionIds,
              workspace_path: drawerWorkspacePath,
              files_touched: drawerFilesTouched,
            },
          });
          drawerLocalItems = Array.isArray(scanRes.items) ? scanRes.items : [];
          const validPaths = new Set(drawerLocalItems.filter((it) => !it.too_large).map((it) => it.path));
          for (const k of Array.from(drawerSelectedLocalPaths.keys())) {
            if (!validPaths.has(k)) drawerSelectedLocalPaths.delete(k);
          }
          renderDrawerLocalList();
          syncDrawerUploadBtn();
        } catch (scanErr) {
          if (listEl) listEl.innerHTML = `<div class="muted-meta">扫描失败：${escapeHtml(scanErr.message)}</div>`;
        } finally {
          if (scanBtn) scanBtn.disabled = false;
        }
      });

      qs('drawer-local-select-all-btn')?.addEventListener('click', () => {
        const selectable = drawerLocalItems.filter((it) => !it.too_large);
        const allSelected = selectable.length > 0 && selectable.every((it) => drawerSelectedLocalPaths.has(it.path));
        if (allSelected) {
          drawerSelectedLocalPaths.clear();
        } else {
          selectable.forEach((it) => {
            if (!drawerSelectedLocalPaths.has(it.path)) {
              drawerSelectedLocalPaths.set(it.path, { item: it, note: '' });
            }
          });
        }
        renderDrawerLocalList();
        syncDrawerUploadBtn();
      });

      qs('drawer-artifact-upload-btn')?.addEventListener('click', async () => {
        const localEntries = Array.from(drawerSelectedLocalPaths.values());
        const total = localEntries.length + drawerStaged.length;
        if (total === 0) return;
        const upBtn = qs('drawer-artifact-upload-btn');
        const noteVal = qs('drawer-artifact-note')?.value.trim() || '';
        const stageVal = qs('drawer-artifact-stage')?.value || sh.stage || 'general';
        upBtn.disabled = true;
        const allUploaded = [];
        const allErrors = [];
        if (localEntries.length > 0) {
          const localRes = await uploadLocalArtifactPaths(localEntries, {
            endpoint: '/api/local/remote/shares/artifacts/from-path',
            idField: 'share_id',
            idValue: shareId,
            stage: stageVal,
            defaultNote: noteVal,
            startIndex: 0,
            totalCount: total,
            onProgress: (idx, tot) => {
              upBtn.textContent = `上传中 (${idx}/${tot})...`;
            },
          });
          allUploaded.push(...localRes.uploaded);
          allErrors.push(...localRes.errors);
        }
        if (drawerStaged.length > 0) {
          const stagedRes = await uploadStagedArtifacts(drawerStaged, {
            endpoint: '/api/local/remote/shares/artifacts',
            idParam: 'share_id',
            idValue: shareId,
            stage: stageVal,
            defaultNote: noteVal,
            startIndex: localEntries.length,
            totalCount: total,
            onProgress: (idx, tot) => {
              upBtn.textContent = `上传中 (${idx}/${tot})...`;
            },
          });
          allUploaded.push(...stagedRes.uploaded);
          allErrors.push(...stagedRes.errors);
        }
        if (allErrors.length > 0) {
          showToast(`部分产物上传失败 (${allErrors[0].error.message})`, 'error');
        }
        if (allUploaded.length > 0) {
          showToast(`已成功上传 ${allUploaded.length} 个交付产物`, 'success');
          await Promise.all([openShareDetailDrawer(shareId), loadRelayTab()]);
        } else {
          syncDrawerUploadBtn();
        }
      });

      qs('drawer-body')?.querySelectorAll('[data-delete-artifact]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const artId = btn.dataset.deleteArtifact;
          const targetShareId = btn.dataset.artifactShareId || shareId;
          btn.disabled = true;
          try {
            await apiFetch(
              `/api/local/remote/shares/artifacts?share_id=${encodeURIComponent(targetShareId)}&artifact_id=${encodeURIComponent(artId)}`,
              { method: 'DELETE' }
            );
            showToast('已删除交付产物', 'success');
            await Promise.all([openShareDetailDrawer(shareId), loadRelayTab()]);
          } catch (err) {
            btn.disabled = false;
            showToast(`删除失败: ${err.message}`, 'error');
          }
        });
      });

      qs('drawer-copy-mcp-btn')?.addEventListener('click', () => copyToClipboard(sh.mcp_prompt, '已复制 MCP 提示词'));
      qs('drawer-relay-next-btn')?.addEventListener('click', () => {
        closeDrawer();
        openShareModal({ parentShare: sh });
      });
      qs('drawer-ack-share-btn')?.addEventListener('click', async () => {
        await ackShare(shareId);
        closeDrawer();
      });
    } catch (err) {
      openDrawer('团队协作分享详情', shareId, `<div class="empty-state">加载失败：${escapeHtml(err.message)}</div>`);
    }
  }

  async function ackShare(shareId, status = 'acknowledged') {
    try {
      await apiFetch('/api/local/remote/shares/ack', {
        method: 'POST',
        body: { share_id: shareId, memory_note: '', status },
      });
      const msgMap = {
        acknowledged: '已确认接力',
        ignored: '已忽略该接力',
        pending: '已恢复到待接力',
        handed_off: '已标记为已移交',
      };
      showToast(msgMap[status] || '状态已更新', 'success');
      await loadRelayReceivedShares();
    } catch (err) {
      showToast(`操作失败: ${err.message}`, 'error');
    }
  }

  // Share / Relay Modal (Redesigned Ultra-Minimal)
  function renderShareAttachedSummary() {
    const box = qs('share-attached-summary');
    const legacyBox = qs('share-bundle-preview');
    if (legacyBox) {
      legacyBox.innerHTML = '';
      legacyBox.classList.add('is-hidden');
    }
    if (!box) return;
    if (state.shareModal.pickerMode) {
      box.innerHTML = '';
      box.classList.add('is-hidden');
      return;
    }

    const { sessionIds, shareScope, projectName, projectKey, agentTypes, title, sessionId } = state.shareModal;
    const count = Array.isArray(sessionIds) ? sessionIds.length : sessionId ? 1 : 0;
    const isMulti = count > 1 || shareScope === 'project';
    const agentHtml = (agentTypes || []).map((ag) => agentBadgeHtml(ag)).join('');
    const displayTitle = isMulti
      ? `${projectName || projectKey || '项目合集'} · ${count} 个会话`
      : title || projectName || sessionId || '已关联会话';

    box.innerHTML = `
      <div class="row-gap" style="min-width:0;">
        <span class="badge ${isMulti ? 'badge-info' : 'badge-primary'}">${isMulti ? '项目打包' : '已选会话'}</span>
        ${agentHtml}
        <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(displayTitle)}</strong>
      </div>
      ${projectName && !isMulti ? `<span class="muted-meta">${escapeHtml(projectName)}</span>` : ''}
    `;
    box.classList.remove('is-hidden');
  }

  function renderShareBundlePreview() {
    renderShareAttachedSummary();
  }

  function setShareModalStage(stage, { forceTemplate = false } = {}) {
    const val = STAGE_LABELS[stage] ? stage : 'general';
    state.shareModal.stage = val;
    const sel = qs('share-relay-stage');
    if (sel) sel.value = val;
    document.querySelectorAll('#share-relay-stage-pills [data-stage]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.stage === val);
    });

    const noteEl = qs('share-relay-note');
    if (noteEl && (forceTemplate || !state.shareModal.noteEditedByUser)) {
      noteEl.value = STAGE_HANDOFF_TEMPLATES[val] || STAGE_HANDOFF_TEMPLATES.general;
      if (forceTemplate) {
        state.shareModal.noteEditedByUser = false;
      }
    }
    const tplBtn = qs('share-apply-stage-template-btn');
    if (tplBtn) {
      const stageName = STAGE_LABELS[val] || '当前阶段';
      tplBtn.textContent = state.shareModal.noteEditedByUser
        ? `应用「${stageName}」预设模板`
        : `重置为「${stageName}」模板`;
    }
  }

  function setShareModalMode(mode) {
    const m = mode === 'link' ? 'link' : 'relay';
    state.shareModal.mode = m;
    document.querySelectorAll('#share-mode-cards [data-share-mode]').forEach((btn) => {
      const active = btn.dataset.shareMode === m;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    qs('share-link-expiry-wrap')?.classList.toggle('is-hidden', m !== 'link');
    qs('share-existing-links-wrap')?.classList.toggle('is-hidden', m !== 'link');
    qs('share-wizard-step3-sep')?.classList.toggle('is-hidden', m === 'link');
    qs('share-wizard-step3-pill')?.classList.toggle('is-hidden', m === 'link');
    if (m === 'link' && state.shareModal.step === 3) {
      state.shareModal.step = 2;
    }
    renderShareWizardStep();
  }

  function getSelectedArtifactsCount() {
    return state.shareModal.selectedPaths.size + (state.shareModal.stagedFiles || []).length;
  }

  function updateShareAttachmentsSummary() {
    renderShareWizardFooter();
  }

  function validateShareStep1() {
    if (
      state.shareModal.pickerMode &&
      !state.shareModal.sessionId &&
      (!state.shareModal.sessionIds || state.shareModal.sessionIds.length === 0)
    ) {
      showToast('请先选择要接力的项目或会话', 'error');
      return false;
    }
    return true;
  }

  function renderShareWizardFooter() {
    const step = state.shareModal.step || 1;
    const mode = state.shareModal.mode || 'relay';
    const maxStep = mode === 'link' ? 2 : 3;

    const prevBtn = qs('share-wizard-prev-btn');
    const nextBtn = qs('share-wizard-next-btn');
    const submitBtn = qs('share-wizard-submit-btn');
    const hintEl = qs('share-wizard-footer-hint');

    if (prevBtn) prevBtn.classList.toggle('is-hidden', step <= 1);
    if (nextBtn) nextBtn.classList.toggle('is-hidden', step >= maxStep);
    if (submitBtn) {
      submitBtn.classList.toggle('is-hidden', step < maxStep);
      if (!state.shareModal.submitting) {
        submitBtn.textContent = mode === 'link' ? '生成只读分享链接' : '发起团队接力';
      }
    }

    if (hintEl) {
      if (step === 1) {
        const pickedCount = (state.shareModal.sessionIds || []).length;
        hintEl.textContent =
          pickedCount > 0
            ? `已关联 ${pickedCount} 个会话 · ${STAGE_LABELS[state.shareModal.stage] || '通用协作'}`
            : '请先选择要接力的会话或项目';
      } else if (step === 2) {
        const artCount = getSelectedArtifactsCount();
        hintEl.textContent = artCount > 0 ? `已选 ${artCount} 个本轮产物随流转上传` : '无附件可直接进入下一步';
      } else {
        const deptCount = state.shareModal.selectedDeptIds.size;
        const userCount = state.shareModal.selectedUserIds.size;
        if (deptCount === 0 && userCount === 0) {
          hintEl.textContent = '未指定人员（默认全团队可见）';
        } else {
          const parts = [];
          if (deptCount > 0) parts.push(`${deptCount} 个部门`);
          if (userCount > 0) parts.push(`${userCount} 位同事`);
          hintEl.textContent = `已选接收方：${parts.join('、')}`;
        }
      }
    }
  }

  function renderShareWizardStep() {
    const mode = state.shareModal.mode || 'relay';
    const maxStep = mode === 'link' ? 2 : 3;
    const step = Math.max(1, Math.min(maxStep, Number(state.shareModal.step || 1)));
    state.shareModal.step = step;

    [1, 2, 3].forEach((n) => {
      qs(`share-step-${n}`)?.classList.toggle('is-hidden', n !== step);
    });

    document.querySelectorAll('#share-wizard-stepper [data-wizard-step]').forEach((pill) => {
      const n = Number(pill.dataset.wizardStep);
      pill.classList.toggle('is-active', n === step);
      pill.classList.toggle('is-done', n < step);
    });

    if (step === 2) {
      renderShareAnalyzeCard();
      renderShareAnalyzeProgress();
    } else if (step === 3 && mode === 'relay') {
      renderModalRecipientTree();
      renderShareStep3Summary();
    }

    renderShareWizardFooter();
    const modalBody = document.querySelector('#share-modal-backdrop .modal-body');
    if (modalBody) modalBody.scrollTop = 0;
  }

  function renderShareSessionPicker() {
    const box = qs('share-session-picker-box');
    const listEl = qs('share-session-picker-list');
    if (!box || !listEl) return;

    box.classList.toggle('is-hidden', !state.shareModal.pickerMode);
    if (!state.shareModal.pickerMode) return;

    if (state.shareModal.pickerLoading) {
      listEl.innerHTML = '<div class="muted-meta" style="padding:8px;">正在加载本地与云端会话...</div>';
      return;
    }

    const needle = (state.shareModal.pickerQuery || '').trim().toLowerCase();
    const list = (state.shareModal.pickerSessions || []).filter((s) => {
      if (!needle) return true;
      const hay = [s.title, s.first_prompt, s.project_name, s.project_key, s.workspace_path, s.agent_type, s.session_id]
        .join(' ')
        .toLowerCase();
      return hay.includes(needle);
    });

    if (list.length === 0) {
      listEl.innerHTML = '<div class="muted-meta" style="padding:8px;">未找到匹配的项目或会话，可尝试清空搜索词。</div>';
      return;
    }

    const agentGroups = buildSessionTree(list, { idField: 'uid', isSyncMode: true });
    const flatGroups = [];
    for (const ag of agentGroups) {
      for (const pg of ag.projects) {
        flatGroups.push({
          groupId: `${ag.agentId}::${pg.projKey}`,
          agentId: ag.agentId,
          projGroup: pg,
        });
      }
    }
    flatGroups.sort((a, b) =>
      String(b.projGroup.latestActivityAt || '').localeCompare(String(a.projGroup.latestActivityAt || ''))
    );

    state.shareModal.pickerProjectGroups.clear();
    const pickedUids = state.shareModal.pickedUids;
    const partialGroupIds = [];

    listEl.innerHTML = flatGroups
      .slice(0, 30)
      .map(({ groupId, agentId, projGroup }) => {
        state.shareModal.pickerProjectGroups.set(groupId, { groupId, agentId, projGroup });
        const safeGroupId = escapeHtml(groupId);
        const sessions = projGroup.sessions || [];
        const selectedCount = sessions.filter((s) => pickedUids.has(s.uid)).length;
        const allSelected = sessions.length > 0 && selectedCount === sessions.length;
        const partial = selectedCount > 0 && !allSelected;
        if (partial) partialGroupIds.push(groupId);

        const isExpanded = Boolean(needle) || state.shareModal.pickerExpandedProjects.has(groupId);
        const visibleSessions = isExpanded || sessions.length <= 5 ? sessions : sessions.slice(0, 5);
        const hiddenCount = sessions.length - visibleSessions.length;

        const rowsHtml = visibleSessions
          .map((s) => {
            const safeUid = escapeHtml(s.uid);
            const isSel = pickedUids.has(s.uid);
            const syncBadge =
              s.hasRemote && s.sync_status === 'synced'
                ? '<span class="badge badge-success">已同步</span>'
                : s.sync_status === 'partial'
                  ? '<span class="badge badge-warn">有更新·自动同步</span>'
                  : '<span class="badge badge-muted">本地·自动同步</span>';
            const title = escapeHtml(s.title || s.first_prompt || s.session_id || '未命名会话');
            return `
              <label class="relay-picker-row${isSel ? ' is-selected' : ''}" data-pick-uid="${safeUid}">
                <div class="relay-picker-row-left">
                  <input type="checkbox" class="tree-cb" data-pick-uid-cb="${safeUid}" ${isSel ? 'checked' : ''} />
                  <div class="relay-picker-item-left">
                    <div class="relay-picker-item-title">${title}</div>
                    <div class="relay-picker-item-meta">
                      <span>${formatTime(s.last_activity_at)}</span>
                      <span>· ${Number(s.turn_count || 0)} 轮</span>
                    </div>
                  </div>
                </div>
                ${syncBadge}
              </label>
            `;
          })
          .join('');

        const moreBtnHtml =
          hiddenCount > 0
            ? `<button type="button" class="relay-picker-fold-btn" data-picker-more="${safeGroupId}">展开其余 ${hiddenCount} 个会话</button>`
            : sessions.length > 5 && isExpanded && !needle
              ? `<button type="button" class="relay-picker-fold-btn" data-picker-more="${safeGroupId}">收起至最新 5 个会话</button>`
              : '';

        return `
          <div class="relay-picker-group" data-picker-group="${safeGroupId}">
            <div class="relay-picker-group-head">
              <div class="relay-picker-group-left">
                <input type="checkbox" class="tree-cb" data-pick-proj-cb="${safeGroupId}" ${allSelected ? 'checked' : ''} />
                ${agentBadgeHtml(agentId)}
                <span class="relay-picker-group-name" title="${escapeHtml(projGroup.projPath || projGroup.projName)}">${escapeHtml(projGroup.projName)}</span>
                <span class="badge badge-muted">${sessions.length}</span>
                ${selectedCount > 0 ? `<span class="badge badge-primary">已选 ${selectedCount}</span>` : ''}
              </div>
              <button type="button" class="btn btn-ghost btn-xs" data-pick-proj-toggle="${safeGroupId}">${allSelected ? '取消整项目' : '接力整项目'}</button>
            </div>
            <div class="relay-picker-group-list">
              ${rowsHtml}
              ${moreBtnHtml}
            </div>
          </div>
        `;
      })
      .join('');

    for (const gid of partialGroupIds) {
      listEl.querySelectorAll('[data-pick-proj-cb]').forEach((cb) => {
        if (cb.dataset.pickProjCb === gid) cb.indeterminate = true;
      });
    }
  }

  async function loadSharePickerSessions() {
    if (!state.shareModal.pickerMode) return;
    if (
      state.sessions.loaded &&
      state.sessions.days >= 30 &&
      Array.isArray(state.sessions.merged) &&
      state.sessions.merged.length > 0
    ) {
      state.shareModal.pickerSessions = state.sessions.merged.filter((s) => s.is_mine !== false);
      renderShareSessionPicker();
      return;
    }

    state.shareModal.pickerLoading = true;
    renderShareSessionPicker();
    try {
      const tzOffset = new Date().getTimezoneOffset();
      const [scanRes, remoteRes] = await Promise.all([
        apiFetch('/api/local/sync/scan', {
          method: 'POST',
          body: { days: 30, tz_offset: tzOffset },
        }).catch(() => ({ sessions: [] })),
        isAccountLoggedIn()
          ? apiFetch(`/api/local/remote/sessions?mine_only=1&days=30&limit=100&tz_offset=${tzOffset}`).catch(() => ({
              sessions: [],
            }))
          : Promise.resolve({ sessions: [] }),
      ]);
      if (remoteRes?.viewer) {
        state.remote.viewer = remoteRes.viewer;
        state.sessions.viewer = remoteRes.viewer;
      }
      const locals = Array.isArray(scanRes?.sessions) ? scanRes.sessions : [];
      const remotes = Array.isArray(remoteRes?.sessions) ? remoteRes.sessions : [];
      state.shareModal.pickerSessions = mergeLocalAndRemoteSessions(locals, remotes, 'mine');
    } finally {
      state.shareModal.pickerLoading = false;
      renderShareSessionPicker();
    }
  }

  function getPickedShareSessions() {
    const uids = state.shareModal.pickedUids;
    if (!uids || uids.size === 0) return [];
    return (state.shareModal.pickerSessions || []).filter((s) => uids.has(s.uid));
  }

  function syncShareModalFromPickedUids() {
    const picked = getPickedShareSessions();
    if (picked.length === 0) {
      state.shareModal.sessionId = '';
      state.shareModal.sessionIds = [];
      state.shareModal.shareScope = 'session';
      state.shareModal.projectKey = '';
      state.shareModal.projectName = '';
      state.shareModal.agentTypes = [];
      state.shareModal.workspacePath = '';
      state.shareModal.filesTouched = [];
      if (!state.shareModal.titleEdited && qs('share-relay-title')) {
        qs('share-relay-title').value = '';
      }
      if (qs('share-modal-subtitle')) {
        qs('share-modal-subtitle').textContent = '从本地或云端按项目勾选要接力的会话（支持多选或整项目接力）';
      }
      renderShareSessionPicker();
      const box = qs('share-existing-links-list');
      if (box) box.innerHTML = '<span class="muted-meta">请先选择一个项目或会话查看有效外链。</span>';
      renderShareWizardFooter();
      loadModalLocalArtifacts();
      return;
    }

    const fullGroups = Array.from(state.shareModal.pickerProjectGroups.values());
    const coversSingleFullProject = fullGroups.some((g) => {
      const grpSessions = g.projGroup?.sessions || [];
      return (
        g.projGroup?.projKey !== '__temp__' &&
        grpSessions.length > 0 &&
        grpSessions.length === picked.length &&
        grpSessions.every((s) => state.shareModal.pickedUids.has(s.uid))
      );
    });
    const opts = buildRelayModalOptsFromSessions(picked, {
      shareScope: picked.length > 1 || coversSingleFullProject ? 'project' : 'session',
    });

    state.shareModal.sessionId = opts.sessionId || '';
    state.shareModal.sessionIds = Array.isArray(opts.sessionIds) ? opts.sessionIds : [];
    state.shareModal.shareScope = opts.shareScope || 'session';
    state.shareModal.projectKey = opts.projectKey || '';
    state.shareModal.projectName = opts.projectName || '';
    state.shareModal.agentTypes = Array.isArray(opts.agentTypes) ? opts.agentTypes : [];
    state.shareModal.workspacePath = opts.workspacePath || '';
    state.shareModal.filesTouched = Array.isArray(opts.filesTouched) ? opts.filesTouched : [];

    const autoTitle = opts.title || '';
    if (!state.shareModal.titleEdited && qs('share-relay-title')) {
      qs('share-relay-title').value = autoTitle;
    }
    if (qs('share-modal-subtitle')) {
      qs('share-modal-subtitle').textContent =
        state.shareModal.shareScope === 'project'
          ? `项目打包 · ${opts.projectName || opts.projectKey || '所选会话'}（${picked.length} 个会话）`
          : `已选会话：${autoTitle}`;
    }

    renderShareSessionPicker();
    renderShareWizardFooter();
    const remoteIds = picked.filter((s) => s.hasRemote && s.session_id).map((s) => s.session_id);
    if (remoteIds.length > 0) {
      loadExistingSessionLinks(remoteIds[0], remoteIds);
    } else {
      const box = qs('share-existing-links-list');
      if (box) box.innerHTML = '<span class="muted-meta">会话同步并生成外链后将显示在此处。</span>';
    }
    loadModalLocalArtifacts();
  }

  function applyUpstreamSessionConfig(cfg) {
    if (!cfg) return;
    state.shareModal.sessionId = cfg.sessionId || '';
    state.shareModal.sessionIds = Array.isArray(cfg.sessionIds) ? cfg.sessionIds.slice() : [];
    state.shareModal.shareScope = cfg.shareScope || 'session';
    state.shareModal.projectKey = cfg.projectKey || '';
    state.shareModal.projectName = cfg.projectName || '';
    state.shareModal.agentTypes = Array.isArray(cfg.agentTypes) ? cfg.agentTypes.slice() : [];
    state.shareModal.workspacePath = cfg.workspacePath || '';
    state.shareModal.filesTouched = Array.isArray(cfg.filesTouched) ? cfg.filesTouched.slice() : [];
  }

  function sortLocalArtifactsForDisplay(items) {
    const list = Array.isArray(items) ? items.slice() : [];
    list.sort((a, b) => {
      const ai = a.ai_recommended ? 0 : 1;
      const bi = b.ai_recommended ? 0 : 1;
      if (ai !== bi) return ai - bi;
      return 0;
    });
    return list;
  }

  function renderModalLocalArtifactsLists() {
    state.shareModal.localArtifacts = sortLocalArtifactsForDisplay(state.shareModal.localArtifacts);
    renderLocalArtifactCandidates({
      listId: 'share-local-artifacts-list',
      countId: 'share-local-count',
      selectAllBtnId: 'share-local-select-all-btn',
      items: state.shareModal.localArtifacts,
      selectedMap: state.shareModal.selectedPaths,
      onChange: updateShareAttachmentsSummary,
    });
    updateShareAttachmentsSummary();
  }

  async function loadModalLocalArtifacts() {
    const listEl = qs('share-local-artifacts-list');
    if (
      state.shareModal.pickerMode &&
      !state.shareModal.sessionId &&
      (!state.shareModal.sessionIds || state.shareModal.sessionIds.length === 0)
    ) {
      state.shareModal.localArtifacts = [];
      if (listEl) listEl.innerHTML = '<div class="muted-meta">请先在第一步选择一个会话以扫描本地产物。</div>';
      if (qs('share-local-count')) qs('share-local-count').textContent = '0';
      const btn = qs('share-local-select-all-btn');
      if (btn) btn.disabled = true;
      updateShareAttachmentsSummary();
      return;
    }

    if (listEl) listEl.innerHTML = '<div class="muted-meta">正在扫描当前会话关联产物...</div>';
    try {
      const res = await apiFetch('/api/local/sessions/artifacts', {
        method: 'POST',
        body: {
          session_ids: state.shareModal.sessionIds,
          workspace_path: state.shareModal.workspacePath,
          files_touched: state.shareModal.filesTouched,
        },
      });
      const prevRecs = new Map();
      for (const prev of state.shareModal.localArtifacts || []) {
        if (prev.ai_recommended) prevRecs.set(prev.path, prev);
      }
      const items = (Array.isArray(res.items) ? res.items : []).map((it) => {
        const rec = prevRecs.get(it.path);
        return rec ? { ...it, ai_recommended: true, ai_note: rec.ai_note || '' } : it;
      });
      const existingPaths = new Set(items.map((it) => it.path));
      for (const [p, rec] of prevRecs.entries()) {
        if (!existingPaths.has(p)) items.unshift(rec);
      }
      state.shareModal.localArtifacts = items;
      const validPaths = new Set(items.filter((it) => !it.too_large).map((it) => it.path));
      for (const k of Array.from(state.shareModal.selectedPaths.keys())) {
        if (!validPaths.has(k)) state.shareModal.selectedPaths.delete(k);
      }
      renderModalLocalArtifactsLists();
    } catch (err) {
      state.shareModal.localArtifacts = [];
      if (listEl) listEl.innerHTML = `<div class="muted-meta">扫描本地产物失败：${escapeHtml(err.message)}</div>`;
      const btn = qs('share-local-select-all-btn');
      if (btn) btn.disabled = true;
      updateShareAttachmentsSummary();
    }
  }

  async function populateRelaySessionSelect(parentShare, upstreamCfg) {
    const wrap = qs('share-relay-session-wrap');
    const sel = qs('share-relay-session-select');
    if (!wrap || !sel) return;
    if (!parentShare) {
      wrap.classList.add('is-hidden');
      sel.innerHTML = '';
      return;
    }
    wrap.classList.remove('is-hidden');
    const upCount = upstreamCfg.sessionIds.length || 1;
    const upLabel =
      upstreamCfg.shareScope === 'project' || upCount > 1
        ? `沿用上游项目会话合集（${upstreamCfg.projectName || upstreamCfg.projectKey || '项目'} · ${upCount} 个会话）`
        : `沿用上游会话：${parentShare.title || upstreamCfg.sessionId || '当前会话'}`;
    sel.innerHTML = `<option value="__upstream__">${escapeHtml(upLabel)}</option><option value="" disabled>正在加载我已同步的会话...</option>`;
    sel.value = '__upstream__';

    try {
      const res = await apiFetch('/api/local/remote/sessions?mine_only=1&days=30&limit=100');
      const mine = Array.isArray(res.sessions) ? res.sessions : [];
      state.shareModal.mineSessions = mine;
      const optionsHtml = [
        `<option value="__upstream__">${escapeHtml(upLabel)}</option>`,
        ...mine.map((s) => {
          const title = s.title || s.session_id;
          const proj = s.project_name || s.project_key || '';
          const label = `[${agentLabel(s.agent_type)}] ${proj ? `${proj} · ` : ''}${title}`;
          return `<option value="${escapeHtml(s.session_id)}">${escapeHtml(label)}</option>`;
        }),
      ];
      sel.innerHTML = optionsHtml.join('');
      sel.value = '__upstream__';
    } catch {
      sel.innerHTML = `<option value="__upstream__">${escapeHtml(upLabel)}</option>`;
      sel.value = '__upstream__';
    }
  }

  function isShareModalOpen() {
    const backdrop = qs('share-modal-backdrop');
    return Boolean(backdrop && !backdrop.classList.contains('is-hidden'));
  }

  function getRelayAgentReadiness() {
    const engines = Array.isArray(state.assistant.engines) ? state.assistant.engines : [];
    const hookTargets = Array.isArray(state.status?.hook_targets) ? state.status.hook_targets : [];
    const pendingHookTargets = getPendingConnectTargets(hookTargets);
    if (engines.length === 0) {
      return {
        engines,
        availableEngines: [],
        connectedReadyEngines: [],
        connectedOnlyEngines: [],
        unconnectedAvailableEngines: [],
        pendingHookTargets,
        selectedEngine: null,
        readiness: 'loading',
      };
    }

    const availableEngines = engines.filter((e) => e.available);
    const connectedReadyEngines = engines.filter((e) => e.available && e.hook_installed);
    const connectedOnlyEngines = engines.filter((e) => !e.available && e.hook_installed);
    const unconnectedAvailableEngines = engines.filter((e) => e.available && !e.hook_installed);

    let desiredId = String(
      state.shareModal.analyzeEngine ||
        state.assistant.config?.relay_auto_analyze_engine ||
        state.assistant.selectedEngine ||
        state.assistant.config?.default_engine ||
        ''
    ).trim();
    let selectedEngine = engines.find((e) => e.id === desiredId) || null;
    if (!selectedEngine || (!selectedEngine.available && availableEngines.length > 0 && !state.shareModal.analyzeEngine)) {
      const pickedId = pickPreferredAssistantEngine(engines, desiredId);
      selectedEngine = engines.find((e) => e.id === pickedId) || engines[0] || null;
    }

    let readiness = 'not_connected';
    if (availableEngines.length === 0) {
      readiness = connectedOnlyEngines.length > 0 ? 'hooked_no_cli' : 'not_connected';
    } else if (selectedEngine && !selectedEngine.available) {
      readiness = 'selected_not_installed';
    } else if (selectedEngine && selectedEngine.available && !selectedEngine.hook_installed) {
      readiness = 'cli_unconnected';
    } else if (selectedEngine && selectedEngine.available && selectedEngine.hook_installed) {
      readiness = 'ready';
    } else if (connectedReadyEngines.length > 0) {
      readiness = 'ready';
    } else {
      readiness = 'cli_unconnected';
    }

    return {
      engines,
      availableEngines,
      connectedReadyEngines,
      connectedOnlyEngines,
      unconnectedAvailableEngines,
      pendingHookTargets,
      selectedEngine,
      readiness,
    };
  }

  async function persistRelayAnalyzeEnginePreference() {
    const engine = String(state.shareModal.analyzeEngine || '').trim();
    if (!state.assistant.config) state.assistant.config = {};
    state.assistant.config.relay_auto_analyze_engine = engine;
    try {
      const res = await apiFetch('/api/local/assistant/config', {
        method: 'PUT',
        body: { relay_auto_analyze_engine: engine },
      });
      if (res?.config) {
        state.assistant.config = res.config;
      }
    } catch {
      // Non-blocking preference save
    }
  }

  function renderShareAnalyzeCard() {
    const card = qs('share-analyze-card');
    const badge = qs('share-relay-auto-art-badge');
    const engSel = qs('share-relay-agent-engine');
    const analyzeBtn = qs('share-analyze-artifacts-btn');
    const loginBtn = qs('share-relay-agent-login-btn');
    const guide = qs('share-relay-agent-guide');
    if (!card) return;

    const info = getRelayAgentReadiness();
    const needsAttention =
      info.readiness === 'not_connected' ||
      info.readiness === 'hooked_no_cli' ||
      info.readiness === 'cli_unconnected' ||
      info.readiness === 'selected_not_installed';

    card.classList.toggle('is-ready', info.readiness === 'ready');
    card.classList.toggle('is-warning', needsAttention);

    if (badge) {
      badge.classList.remove('is-hidden');
      if (info.readiness === 'loading') {
        badge.className = 'badge badge-muted';
        badge.textContent = '检测本地工具中...';
      } else if (info.readiness === 'ready') {
        badge.className = 'badge badge-success';
        badge.textContent = `✓ ${info.selectedEngine?.name || '本地 Agent'} 已连接`;
      } else if (info.readiness === 'cli_unconnected') {
        badge.className = 'badge badge-warn';
        badge.textContent = '未连接 AgentFlow';
      } else if (info.readiness === 'hooked_no_cli' || info.readiness === 'selected_not_installed') {
        badge.className = 'badge badge-warn';
        badge.textContent = 'CLI 未就绪';
      } else {
        badge.className = 'badge badge-danger';
        badge.textContent = '未连接本地 Agent';
      }
    }

    if (engSel && info.engines.length > 0) {
      const selectedId = info.selectedEngine?.id || '';
      if (selectedId && !state.shareModal.analyzeEngine) {
        state.shareModal.analyzeEngine = selectedId;
      }
      engSel.innerHTML = info.engines
        .map((eng) => {
          const statusTag = eng.available
            ? eng.hook_installed
              ? '✓ 已连接'
              : '✓ 可用 · 未连接'
            : eng.hook_installed
              ? '已连接 · 缺 CLI'
              : '未安装';
          const sel = eng.id === selectedId ? ' selected' : '';
          return `<option value="${escapeHtml(eng.id)}"${sel}>${escapeHtml(eng.name)} (${escapeHtml(eng.command)} · ${statusTag})</option>`;
        })
        .join('');
      engSel.classList.toggle('is-hidden', info.availableEngines.length === 0);
    } else if (engSel) {
      engSel.classList.add('is-hidden');
    }

    const running = state.shareModal.analyzeJob?.status === 'running';
    if (analyzeBtn) {
      analyzeBtn.disabled = running;
      analyzeBtn.textContent = running ? '正在智能识别...' : '⚡ 智能识别本轮产物';
    }
    if (loginBtn) {
      const canLogin = Boolean(info.selectedEngine && info.selectedEngine.available);
      loginBtn.classList.toggle('is-hidden', !canLogin);
      if (canLogin) {
        loginBtn.title = `打开本地终端登录 ${info.selectedEngine.name} (${info.selectedEngine.login_cmd || info.selectedEngine.command})`;
      }
    }

    if (!guide) return;
    if (info.readiness === 'loading') {
      guide.innerHTML = '<div class="muted-meta">正在检测本地已安装与已连接的 Agent 工具...</div>';
      guide.classList.remove('is-hidden');
      return;
    }
    if (info.readiness === 'ready') {
      guide.innerHTML = '';
      guide.classList.add('is-hidden');
      return;
    }

    if (info.readiness === 'cli_unconnected') {
      const cur = info.selectedEngine;
      const canQuickConnect = info.pendingHookTargets.length > 0 || Boolean(cur);
      const quickTargetIds =
        info.pendingHookTargets.length > 0
          ? info.pendingHookTargets.map((item) => item.target).join(',')
          : cur?.id || '';
      guide.innerHTML = `
        <div class="relay-auto-art-guide-title">本地检测到 ${escapeHtml(cur?.name || 'AI 工具')}，但尚未与 AgentFlow 建立工具连接</div>
        <div>建议先一键连接本地 Agent 工具以完整关联会话上下文（点击上方按钮仍可尝试识别，或先连接后使用）。</div>
        <div class="relay-auto-art-guide-actions">
          ${canQuickConnect ? `<button type="button" class="btn btn-primary btn-xs" data-relay-connect-hooks="${escapeHtml(quickTargetIds)}">一键连接本地工具</button>` : ''}
          <button type="button" class="btn btn-secondary btn-xs" data-relay-go-settings="1">前往设置连接</button>
          <button type="button" class="btn btn-ghost btn-xs" data-relay-recheck-engines="1">重新检测</button>
        </div>
      `;
      guide.classList.remove('is-hidden');
      return;
    }

    if (info.readiness === 'selected_not_installed') {
      const cur = info.selectedEngine;
      const fallback = info.connectedReadyEngines[0] || info.availableEngines[0];
      guide.innerHTML = `
        <div class="relay-auto-art-guide-title">当前选择的 ${escapeHtml(cur?.name || 'Agent')} 未检测到本地 CLI（<code>${escapeHtml(cur?.command || '')}</code>）</div>
        <div>请按指引安装对应 CLI，或直接切换为本机已就绪的 ${escapeHtml(fallback?.name || '其他引擎')}。</div>
        <div class="relay-auto-art-guide-actions">
          <button type="button" class="btn btn-primary btn-xs" data-relay-open-install="${escapeHtml(cur?.id || '')}">查看安装与连接引导</button>
          ${fallback ? `<button type="button" class="btn btn-secondary btn-xs" data-relay-switch-engine="${escapeHtml(fallback.id)}">改用 ${escapeHtml(fallback.name)}</button>` : ''}
          <button type="button" class="btn btn-ghost btn-xs" data-relay-recheck-engines="1">重新检测</button>
        </div>
      `;
      guide.classList.remove('is-hidden');
      return;
    }

    if (info.readiness === 'hooked_no_cli') {
      const firstHooked = info.connectedOnlyEngines[0];
      const names = info.connectedOnlyEngines.map((e) => e.name).join('、');
      const cmds = info.connectedOnlyEngines.map((e) => e.command).join(' / ');
      guide.innerHTML = `
        <div class="relay-auto-art-guide-title">已连接 ${escapeHtml(names)}，但未检测到可执行的本地 CLI（${escapeHtml(cmds)}）</div>
        <div>智能识别本轮产物需要调用本地 Agent CLI 工具，请先按指引启用 CLI 命令后再试。</div>
        <div class="relay-auto-art-guide-actions">
          <button type="button" class="btn btn-primary btn-xs" data-relay-open-install="${escapeHtml(firstHooked?.id || '')}">查看 CLI 启用引导</button>
          <button type="button" class="btn btn-secondary btn-xs" data-relay-go-settings="1">前往设置管理</button>
          <button type="button" class="btn btn-ghost btn-xs" data-relay-recheck-engines="1">重新检测</button>
        </div>
      `;
      guide.classList.remove('is-hidden');
      return;
    }

    const pendingNames = info.pendingHookTargets.map((item) => agentLabel(item.target)).join('、');
    const pendingTargetIds = info.pendingHookTargets.map((item) => item.target).join(',');
    guide.innerHTML = `
      <div class="relay-auto-art-guide-title">本地尚未连接可用的 Agent 工具</div>
      <div>需安装并连接至少一款本地 AI CLI 工具（Claude Code / Codex / Antigravity / Cursor / CodeBuddy），才可使用智能识别本轮产物；也可直接下方手动选择或拖拽文件上传。${pendingNames ? `（已检测到 ${escapeHtml(pendingNames)}，可先连接）` : ''}</div>
      <div class="relay-auto-art-guide-actions">
        <button type="button" class="btn btn-primary btn-xs" data-relay-open-install="${escapeHtml(info.engines[0]?.id || '')}">连接 / 安装本地 Agent</button>
        ${pendingTargetIds ? `<button type="button" class="btn btn-secondary btn-xs" data-relay-connect-hooks="${escapeHtml(pendingTargetIds)}">一键连接已检测工具</button>` : ''}
        <button type="button" class="btn btn-secondary btn-xs" data-relay-go-settings="1">前往设置连接</button>
        <button type="button" class="btn btn-ghost btn-xs" data-relay-recheck-engines="1">重新检测</button>
      </div>
    `;
    guide.classList.remove('is-hidden');
  }

  function renderShareAnalyzeProgress() {
    const progEl = qs('share-analyze-progress');
    const progText = qs('share-analyze-progress-text');
    const sumEl = qs('share-analyze-summary');
    const job = state.shareModal.analyzeJob;

    if (progEl) {
      const running = job?.status === 'running';
      progEl.classList.toggle('is-hidden', !running);
      if (running && progText) {
        progText.textContent = job.message || '正在分析本轮会话与工作区产物...';
      }
    }

    if (sumEl) {
      if (job?.status === 'running') {
        sumEl.classList.add('is-hidden');
      } else if (state.shareModal.analyzeError) {
        sumEl.className = 'relay-analyze-summary is-error';
        sumEl.textContent = state.shareModal.analyzeError;
        sumEl.classList.remove('is-hidden');
      } else if (state.shareModal.analyzeSummary) {
        sumEl.className = 'relay-analyze-summary';
        sumEl.textContent = state.shareModal.analyzeSummary;
        sumEl.classList.remove('is-hidden');
      } else {
        sumEl.classList.add('is-hidden');
      }
    }
  }

  async function startRelayAnalyzePreview() {
    if (state.shareModal.analyzeJob?.status === 'running') return;
    if (!validateShareStep1()) return;
    if ((state.assistant.engines || []).length === 0) {
      await loadAssistantStatus(false);
    }
    const info = getRelayAgentReadiness();
    if (!info.selectedEngine || !info.selectedEngine.available) {
      openEngineInstallModal(
        info.selectedEngine || info.connectedOnlyEngines[0] || info.engines[0] || '',
        { action: 'relay_analyze_preview' }
      );
      return;
    }

    state.shareModal._analyzeSeq = (state.shareModal._analyzeSeq || 0) + 1;
    const reqSeq = state.shareModal._analyzeSeq;
    const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;

    state.shareModal.analyzeError = '';
    state.shareModal.analyzeSummary = '';
    const engineId = info.selectedEngine.id;
    state.shareModal.analyzeJob = {
      seq: reqSeq,
      jobId: '',
      engine: engineId,
      engineName: info.selectedEngine.name,
      status: 'running',
      abortController: abortCtrl,
      message: `正在启动 ${info.selectedEngine.name}...`,
    };
    renderShareAnalyzeCard();
    renderShareAnalyzeProgress();

    try {
      const res = await apiFetch('/api/local/relay/analyze-artifacts', {
        method: 'POST',
        signal: abortCtrl?.signal,
        body: {
          session_id: state.shareModal.sessionId,
          session_ids: state.shareModal.sessionIds,
          workspace_path: state.shareModal.workspacePath,
          files_touched: state.shareModal.filesTouched,
          stage: state.shareModal.stage || 'general',
          title: (qs('share-relay-title')?.value || '').trim(),
          handoff_note: (qs('share-relay-note')?.value || '').trim(),
          mode: state.shareModal.mode || 'relay',
          engine: engineId,
        },
      });
      const curJob = state.shareModal.analyzeJob;
      if (!isShareModalOpen() || !curJob || curJob.seq !== reqSeq || curJob.status !== 'running') {
        if (res?.job_id) {
          state.shareModal.abortedAnalyzeJobIds.add(res.job_id);
          apiFetch('/api/local/relay/analyze-artifacts/abort', {
            method: 'POST',
            body: { job_id: res.job_id },
          }).catch(() => {});
        }
        return;
      }
      curJob.jobId = res.job_id || '';
      curJob.engine = res.engine || engineId;
      curJob.engineName = res.engine_name || info.selectedEngine.name;
      curJob.message = `已启动 ${curJob.engineName}，正在收集会话上下文与候选文件...`;
      renderShareAnalyzeProgress();
    } catch (err) {
      if (err?.name === 'AbortError' || state.shareModal.analyzeJob?.seq !== reqSeq) {
        return;
      }
      state.shareModal.analyzeJob = null;
      if (err?.data?.code === 'engine_not_installed') {
        renderShareAnalyzeCard();
        renderShareAnalyzeProgress();
        openEngineInstallModal(err.data.engine || engineId, { action: 'relay_analyze_preview' });
        return;
      }
      state.shareModal.analyzeError = `启动智能识别失败：${err.message}`;
      renderShareAnalyzeCard();
      renderShareAnalyzeProgress();
      showToast(`启动智能识别失败: ${err.message}`, 'error');
    }
  }

  function abortRelayAnalyzePreview({ silent = false } = {}) {
    const job = state.shareModal.analyzeJob;
    if (!job) return;
    if (job.abortController) {
      try {
        job.abortController.abort();
      } catch {
        // ignore
      }
    }
    if (job.jobId) {
      state.shareModal.abortedAnalyzeJobIds.add(job.jobId);
    }
    state.shareModal.analyzeJob = null;
    state.shareModal.analyzeError = '';
    state.shareModal.analyzeSummary = silent
      ? ''
      : '已停止本地 Agent 智能识别，您可手动勾选或拖拽上传产物。';
    renderShareAnalyzeCard();
    renderShareAnalyzeProgress();
    if (!silent) {
      showToast('已停止本地 Agent 智能识别', 'info');
    }
    if (job.jobId) {
      apiFetch('/api/local/relay/analyze-artifacts/abort', {
        method: 'POST',
        body: { job_id: job.jobId },
      }).catch(() => {});
    }
  }

  function handleRelayAnalyzeProgress(payload) {
    if (payload?.job_id && state.shareModal.abortedAnalyzeJobIds?.has(payload.job_id)) return;
    const job = state.shareModal.analyzeJob;
    if (!job || (payload?.job_id && job.jobId && payload.job_id !== job.jobId)) return;
    job.message = String(payload.message || job.message || '正在分析本轮移交产物...');
    renderShareAnalyzeProgress();
  }

  function handleRelayAnalyzeDone(payload) {
    if (payload?.job_id && state.shareModal.abortedAnalyzeJobIds?.has(payload.job_id)) {
      state.shareModal.abortedAnalyzeJobIds.delete(payload.job_id);
      return;
    }
    const job = state.shareModal.analyzeJob;
    if (!job || (payload?.job_id && job.jobId && payload.job_id !== job.jobId)) return;

    const status = String(payload.status || 'done');
    state.shareModal.analyzeJob = null;

    if (status === 'aborted') {
      state.shareModal.analyzeError = '';
      state.shareModal.analyzeSummary = '已停止本地 Agent 智能识别，您可手动勾选或拖拽上传产物。';
      renderShareAnalyzeCard();
      renderShareAnalyzeProgress();
      return;
    }

    if (status === 'error') {
      const errMsg = String(payload.error || '本地 Agent 识别产物失败');
      state.shareModal.analyzeError = `识别失败：${errMsg}`;
      renderShareAnalyzeCard();
      renderShareAnalyzeProgress();
      showToast(`产物智能识别失败：${errMsg}`, 'error');
      if (payload.auth_required || looksLikeEngineAuthError(errMsg)) {
        openEngineLoginModal(payload.engine || job.engine || state.assistant.selectedEngine, {
          errorDetail: errMsg,
          pendingAction: { action: 'relay_analyze_preview' },
        });
      }
      return;
    }

    // status === 'done' -> merge recommended items & pre-check them for review
    const recommended = Array.isArray(payload.recommended) ? payload.recommended : [];
    const byPath = new Map();
    for (const item of state.shareModal.localArtifacts || []) {
      byPath.set(item.path, { ...item, ai_recommended: false });
    }
    for (const rec of recommended) {
      const prev = byPath.get(rec.path) || {};
      const merged = {
        ...prev,
        ...rec,
        ai_recommended: true,
        ai_note: rec.note || prev.ai_note || '',
      };
      byPath.set(rec.path, merged);
      const prevCheckedNote = state.shareModal.selectedPaths.get(rec.path)?.note;
      state.shareModal.selectedPaths.set(rec.path, {
        item: merged,
        note: rec.note || prevCheckedNote || '',
      });
    }

    state.shareModal.localArtifacts = Array.from(byPath.values());
    renderModalLocalArtifactsLists();

    if (recommended.length > 0) {
      state.shareModal.analyzeSummary = `${payload.summary ? `${payload.summary} · ` : ''}已为您勾选 ${recommended.length} 个推荐产物并生成备注，请核对或微调。`;
      showToast(`已识别并自动勾选 ${recommended.length} 个本轮产物`, 'success');
    } else {
      state.shareModal.analyzeSummary =
        payload.summary || '分析完成，本轮未发现需要作为独立附件上传的交付产物。';
      showToast('分析完成，未发现需要额外上传的交付产物', 'info');
    }
    state.shareModal.analyzeError = '';
    renderShareAnalyzeCard();
    renderShareAnalyzeProgress();
    renderShareWizardFooter();
  }

  function handleRelayArtifactsProgress(payload) {
    const shareId = String(payload?.share_id || '').trim();
    if (!shareId) return;
    const existing = state.relay.autoArtifactJobs.get(shareId) || {};
    const phase = String(payload.phase || existing.phase || 'analyzing');
    const detail = String(payload.message || existing.detail || '正在分析本轮移交产物...');
    state.relay.autoArtifactJobs.set(shareId, {
      ...existing,
      shareId,
      phase,
      message: detail,
      shortLabel: phase === 'uploading' ? 'Agent 上传产物中...' : 'Agent 分析产物中...',
    });
    if (state.activeTab === 'relay' && state.relay.subTab === 'sent') {
      renderRelayList();
    }
  }

  async function handleRelayArtifactsDone(payload) {
    const shareId = String(payload?.share_id || '').trim();
    if (!shareId) return;
    state.relay.autoArtifactJobs.delete(shareId);
    if (state.activeTab === 'relay') {
      await loadRelayTab();
    }
  }

  function loadRecentRelayUserIds() {
    try {
      const raw = localStorage.getItem(RECENT_RELAY_USERS_KEY);
      const parsed = JSON.parse(raw || '[]');
      return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
    } catch {
      return [];
    }
  }

  function saveRecentRelayUserIds(pickedIds) {
    const clean = (Array.isArray(pickedIds) ? pickedIds : []).map(String).filter(Boolean);
    if (clean.length === 0) return;
    const merged = [...clean];
    for (const old of loadRecentRelayUserIds()) {
      if (!merged.includes(old)) merged.push(old);
    }
    try {
      localStorage.setItem(RECENT_RELAY_USERS_KEY, JSON.stringify(merged.slice(0, 6)));
    } catch {
      // ignore storage quota
    }
  }

  function buildColleaguesOrgTree(departments, users) {
    const deptById = new Map();
    const childrenByParent = new Map();
    const usersByDept = new Map();

    for (const d of departments) {
      const id = String(d.id);
      deptById.set(id, { ...d, id, children: [], users: [], totalUsers: 0 });
    }
    for (const node of deptById.values()) {
      const pid = node.parent_id && deptById.has(String(node.parent_id)) ? String(node.parent_id) : '';
      if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
      childrenByParent.get(pid).push(node);
    }

    const unassigned = [];
    for (const u of users) {
      const did = u.department_id && deptById.has(String(u.department_id)) ? String(u.department_id) : '';
      if (did) {
        if (!usersByDept.has(did)) usersByDept.set(did, []);
        usersByDept.get(did).push(u);
      } else {
        unassigned.push(u);
      }
    }

    const sortDepts = (arr) =>
      arr.sort((a, b) => {
        const sa = Number(a.sort_order ?? 0);
        const sb = Number(b.sort_order ?? 0);
        if (sa !== sb) return sa - sb;
        return String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN');
      });

    const deptAncestorsById = new Map();
    const attach = (node, ancestors) => {
      deptAncestorsById.set(node.id, new Set(ancestors));
      node.users = (usersByDept.get(node.id) || []).slice().sort((a, b) =>
        String(a.display_name || a.username).localeCompare(String(b.display_name || b.username), 'zh-Hans-CN')
      );
      const kids = sortDepts(childrenByParent.get(node.id) || []);
      node.children = kids;
      let total = node.users.length;
      const nextAnc = [...ancestors, node.id];
      for (const ch of kids) {
        attach(ch, nextAnc);
        total += ch.totalUsers;
      }
      node.totalUsers = total;
    };

    const roots = sortDepts(childrenByParent.get('') || []);
    for (const r of roots) {
      attach(r, []);
    }
    if (unassigned.length > 0) {
      roots.push({
        id: '__unassigned__',
        name: '未分配部门',
        isVirtual: true,
        children: [],
        users: unassigned.sort((a, b) =>
          String(a.display_name || a.username).localeCompare(String(b.display_name || b.username), 'zh-Hans-CN')
        ),
        totalUsers: unassigned.length,
      });
    }

    return { roots, deptById, deptAncestorsById };
  }

  function getUserInheritedDeptId(user, deptAncestorsById, selectedDeptIds) {
    if (!user?.department_id) return '';
    const did = String(user.department_id);
    if (selectedDeptIds.has(did)) return did;
    const ancestors = deptAncestorsById.get(did);
    if (ancestors) {
      for (const aid of ancestors) {
        if (selectedDeptIds.has(aid)) return aid;
      }
    }
    return '';
  }

  function renderShareStep3Summary() {
    const el = qs('share-step3-summary');
    if (!el) return;
    const stageText = STAGE_LABELS[state.shareModal.stage] || '通用协作';
    const artCount = getSelectedArtifactsCount();
    const deptCount = state.shareModal.selectedDeptIds.size;
    const userCount = state.shareModal.selectedUserIds.size;
    const targetText =
      deptCount === 0 && userCount === 0
        ? '全团队成员可见'
        : [deptCount > 0 ? `${deptCount} 个部门` : '', userCount > 0 ? `${userCount} 位同事` : ''].filter(Boolean).join(' + ');
    el.innerHTML = `
      <span>阶段：<strong>${escapeHtml(stageText)}</strong></span>
      <span>·</span>
      <span>产物：<strong>${artCount} 个</strong></span>
      <span>·</span>
      <span>接收方：<strong>${escapeHtml(targetText)}</strong></span>
    `;
  }

  function renderModalRecipientTree() {
    const data = state.remote.colleagues || {};
    const users = Array.isArray(data.users) ? data.users : [];
    const depts = Array.isArray(data.departments) ? data.departments : [];
    const needle = (state.shareModal.recipientQuery || '').trim().toLowerCase();

    const { roots, deptById, deptAncestorsById } = buildColleaguesOrgTree(depts, users);
    state.shareModal._orgDeptById = deptById;
    state.shareModal._orgDeptAncestors = deptAncestorsById;

    // Smart initial expand: current user's dept ancestry + roots (or expand all if <= 12 users)
    if (!state.shareModal.orgTreeInitDone && (users.length > 0 || depts.length > 0)) {
      state.shareModal.orgTreeInitDone = true;
      state.shareModal.expandedDeptIds.clear();
      if (users.length <= 12) {
        for (const id of deptById.keys()) state.shareModal.expandedDeptIds.add(id);
        state.shareModal.expandedDeptIds.add('__unassigned__');
      } else {
        for (const r of roots) state.shareModal.expandedDeptIds.add(r.id);
        const viewerEmpId = String(
          state.sessions.viewer?.employee_id || state.remote.viewer?.employee_id || state.status?.employee?.id || ''
        ).trim();
        const me = viewerEmpId ? users.find((u) => String(u.employee_id || '') === viewerEmpId) : null;
        if (me?.department_id) {
          const did = String(me.department_id);
          state.shareModal.expandedDeptIds.add(did);
          const anc = deptAncestorsById.get(did);
          if (anc) {
            for (const aid of anc) state.shareModal.expandedDeptIds.add(aid);
          }
        }
      }
    }

    // 1. Selected summary pills bar
    const selectedBar = qs('share-selected-recipients-bar');
    if (selectedBar) {
      const pills = [];
      for (const did of state.shareModal.selectedDeptIds) {
        const d = deptById.get(did);
        if (d) {
          pills.push(
            `<span class="recipient-selected-pill is-dept">部门: ${escapeHtml(d.name)}<button type="button" class="recipient-pill-remove" data-remove-dept="${escapeHtml(did)}" aria-label="移除">×</button></span>`
          );
        }
      }
      for (const uid of state.shareModal.selectedUserIds) {
        const u = users.find((x) => String(x.id) === uid);
        if (u) {
          pills.push(
            `<span class="recipient-selected-pill">${escapeHtml(u.display_name || u.username)}<button type="button" class="recipient-pill-remove" data-remove-user="${escapeHtml(uid)}" aria-label="移除">×</button></span>`
          );
        }
      }
      if (pills.length === 0) {
        selectedBar.innerHTML = '<span class="muted-meta">未指定对象（留空默认全团队可见）</span>';
      } else {
        selectedBar.innerHTML = `${pills.join('')}<button type="button" class="btn btn-ghost btn-xs" data-clear-recipients="1">清空</button>`;
      }
    }

    // 2. Recent relay colleagues
    const recentWrap = qs('share-recent-recipients-wrap');
    if (recentWrap) {
      const userById = new Map(users.map((u) => [String(u.id), u]));
      const recentUsers = loadRecentRelayUserIds()
        .map((id) => userById.get(id))
        .filter(Boolean)
        .slice(0, 6);
      if (recentUsers.length === 0) {
        recentWrap.innerHTML = '';
        recentWrap.classList.add('is-hidden');
      } else {
        recentWrap.innerHTML = `
          <span class="recipient-recent-label">最近接力：</span>
          ${recentUsers
            .map((u) => {
              const idStr = String(u.id);
              const sel = state.shareModal.selectedUserIds.has(idStr);
              return `<button type="button" class="recipient-chip ${sel ? 'is-selected' : ''}" data-pick-user="${escapeHtml(idStr)}">${sel ? '✓ ' : ''}${escapeHtml(u.display_name || u.username)}</button>`;
            })
            .join('')}
        `;
        recentWrap.classList.remove('is-hidden');
      }
    }

    // 3. Toggle all button label
    const toggleAllBtn = qs('share-org-tree-toggle-all-btn');
    if (toggleAllBtn) {
      const expandableCount = deptById.size + (roots.some((r) => r.id === '__unassigned__') ? 1 : 0);
      const allExpanded = expandableCount > 0 && state.shareModal.expandedDeptIds.size >= expandableCount;
      toggleAllBtn.textContent = allExpanded ? '收起全部' : '展开全部';
    }

    // 4. Org tree render
    const treeEl = qs('share-org-tree');
    if (!treeEl) return;
    if (users.length === 0 && depts.length === 0) {
      treeEl.innerHTML = '<div class="muted-meta" style="padding:12px;">暂无可选同事或部门（留空默认全团队可见）</div>';
      renderShareStep3Summary();
      renderShareWizardFooter();
      return;
    }

    const userMatches = (u) => {
      if (!needle) return true;
      const hay = [u.display_name, u.username, u.email, u.employee_id, u.department_name]
        .join(' ')
        .toLowerCase();
      return hay.includes(needle);
    };

    const filterNode = (node) => {
      const deptMatch = needle ? String(node.name || '').toLowerCase().includes(needle) : false;
      const matchedUsers = deptMatch ? node.users : node.users.filter(userMatches);
      const matchedChildren = [];
      for (const ch of node.children) {
        const sub = deptMatch ? { ...ch, _forceIncludeAll: true } : filterNode(ch);
        if (sub) matchedChildren.push(sub);
      }
      if (node._forceIncludeAll) {
        return { ...node, matchedUsers: node.users, matchedChildren: node.children.map((c) => filterNode({ ...c, _forceIncludeAll: true })) };
      }
      if (!needle || deptMatch || matchedUsers.length > 0 || matchedChildren.length > 0) {
        return { ...node, matchedUsers, matchedChildren };
      }
      return null;
    };

    const visibleRoots = roots.map(filterNode).filter(Boolean);
    if (visibleRoots.length === 0) {
      treeEl.innerHTML = '<div class="muted-meta" style="padding:12px;">没有匹配的部门或同事</div>';
      renderShareStep3Summary();
      renderShareWizardFooter();
      return;
    }

    const renderUserRow = (u) => {
      const idStr = String(u.id);
      const directSel = state.shareModal.selectedUserIds.has(idStr);
      const inheritedFromId = getUserInheritedDeptId(u, deptAncestorsById, state.shareModal.selectedDeptIds);
      const inherited = Boolean(inheritedFromId);
      const checked = directSel || inherited;
      const name = u.display_name || u.username || idStr;
      const avatarChar = Array.from(name)[0] || '?';
      const meta = [u.email || u.username, u.role && u.role !== 'employee' ? u.role : '']
        .filter(Boolean)
        .join(' · ');
      return `
        <label class="org-tree-user ${checked ? 'is-selected' : ''}" data-org-user-row="${escapeHtml(idStr)}">
          <div class="org-tree-user-left">
            <input type="checkbox" class="tree-cb" data-pick-user-cb="${escapeHtml(idStr)}" ${checked ? 'checked' : ''} ${inherited ? 'disabled' : ''} />
            <span class="org-tree-avatar">${escapeHtml(avatarChar)}</span>
            <span class="org-tree-user-name">${escapeHtml(name)}</span>
            ${meta ? `<span class="org-tree-user-meta">${escapeHtml(meta)}</span>` : ''}
          </div>
          ${inherited ? '<span class="badge badge-success">已随部门包含</span>' : ''}
        </label>
      `;
    };

    const renderDeptNode = (node) => {
      const safeId = escapeHtml(node.id);
      const isExpanded = Boolean(needle) || state.shareModal.expandedDeptIds.has(node.id);
      const deptSelected = !node.isVirtual && state.shareModal.selectedDeptIds.has(node.id);
      const childrenHtml = isExpanded
        ? `
          <div class="org-tree-dept-children">
            ${(node.matchedChildren || []).map(renderDeptNode).join('')}
            ${(node.matchedUsers || []).map(renderUserRow).join('')}
            ${(node.matchedChildren || []).length === 0 && (node.matchedUsers || []).length === 0 ? '<div class="muted-meta" style="padding:4px 8px;">该部门暂无成员</div>' : ''}
          </div>
        `
        : '';

      return `
        <div class="org-tree-dept" data-org-dept="${safeId}">
          <div class="org-tree-dept-head">
            <button type="button" class="org-tree-dept-toggle" data-toggle-dept="${safeId}" aria-expanded="${isExpanded ? 'true' : 'false'}">
              <span class="org-tree-caret">${isExpanded ? '▼' : '▶'}</span>
              <span>${escapeHtml(node.name)}</span>
              <span class="org-tree-dept-count">(${node.totalUsers})</span>
            </button>
            ${
              !node.isVirtual
                ? `<label class="org-tree-dept-pick"><input type="checkbox" class="tree-cb" data-pick-dept-cb="${safeId}" ${deptSelected ? 'checked' : ''} /><span>选整部门</span></label>`
                : ''
            }
          </div>
          ${childrenHtml}
        </div>
      `;
    };

    treeEl.innerHTML = visibleRoots.map(renderDeptNode).join('');
    renderShareStep3Summary();
    renderShareWizardFooter();
  }

  async function loadColleaguesForModal() {
    try {
      const data = await apiFetch('/api/local/remote/colleagues');
      state.remote.colleagues = data;
      renderModalRecipientTree();
    } catch (err) {
      const treeEl = qs('share-org-tree');
      if (treeEl) treeEl.innerHTML = `<div class="muted-meta" style="padding:12px;">加载组织架构失败: ${escapeHtml(err.message)}</div>`;
    }
  }

  async function submitShareWizard() {
    if (state.shareModal.submitting) return;
    if (!validateShareStep1()) {
      state.shareModal.step = 1;
      renderShareWizardStep();
      return;
    }

    const submitBtn = qs('share-wizard-submit-btn');
    const origText = submitBtn ? submitBtn.textContent : '';
    const mode = state.shareModal.mode || 'relay';
    const stageVal = state.shareModal.stage || qs('share-relay-stage')?.value || 'general';
    const titleVal = (qs('share-relay-title')?.value || '').trim();
    const noteVal = (qs('share-relay-note')?.value || '').trim();
    const localEntries = Array.from(state.shareModal.selectedPaths.values());
    const manualEntries = state.shareModal.stagedFiles || [];
    const totalFiles = localEntries.length + manualEntries.length;

    state.shareModal.submitting = true;
    if (submitBtn) submitBtn.disabled = true;

    try {
      const syncOk = await ensureModalPickedSessionSynced(submitBtn);
      if (!syncOk) return;

      if (mode === 'link') {
        const hours = Number(qs('share-link-expiry')?.value || 168);
        if (submitBtn) submitBtn.textContent = '正在生成外链...';
        const res = await apiFetch('/api/local/remote/share-links', {
          method: 'POST',
          body: {
            session_id: state.shareModal.sessionId,
            session_ids: state.shareModal.sessionIds,
            share_scope: state.shareModal.shareScope,
            project_key: state.shareModal.projectKey,
            project_name: state.shareModal.projectName,
            agent_types: state.shareModal.agentTypes,
            title: titleVal,
            note: noteVal,
            expires_in_hours: hours,
          },
        });
        const link = res.link || res;
        let uploadedCount = 0;
        const uploadErrors = [];

        if (totalFiles > 0 && link.id) {
          if (localEntries.length > 0) {
            const localRes = await uploadLocalArtifactPaths(localEntries, {
              endpoint: '/api/local/remote/share-links/artifacts/from-path',
              idField: 'link_id',
              idValue: link.id,
              stage: stageVal,
              startIndex: 0,
              totalCount: totalFiles,
              onProgress: (idx, total) => {
                if (submitBtn) submitBtn.textContent = `上传产物中 (${idx}/${total})...`;
              },
            });
            uploadedCount += localRes.uploaded.length;
            uploadErrors.push(...localRes.errors);
          }
          if (manualEntries.length > 0) {
            const upRes = await uploadStagedArtifacts(manualEntries, {
              endpoint: '/api/local/remote/share-links/artifacts',
              idParam: 'link_id',
              idValue: link.id,
              stage: stageVal,
              startIndex: localEntries.length,
              totalCount: totalFiles,
              onProgress: (idx, total) => {
                if (submitBtn) submitBtn.textContent = `上传产物中 (${idx}/${total})...`;
              },
            });
            uploadedCount += upRes.uploaded.length;
            uploadErrors.push(...upRes.errors);
          }
        }

        if (uploadErrors.length > 0) {
          showToast(`只读外链已生成，已跳转至「只读外链」，但部分产物上传失败: ${uploadErrors[0].error.message}`, 'error');
        } else if (uploadedCount > 0) {
          showToast(`只读外链已生成（附带 ${uploadedCount} 个产物），已跳转至「只读外链」`, 'success');
        } else {
          showToast('只读分享外链已生成，已跳转至「只读外链」', 'success');
        }
        await navigateAfterShareCreated({
          subTab: 'links',
          highlightId: link.id || '',
        });
        return;
      }

      // Team MCP Relay mode
      const userIds = Array.from(state.shareModal.selectedUserIds).map((v) => Number(v) || v);
      const deptIds = Array.from(state.shareModal.selectedDeptIds).map((v) => Number(v) || v);
      if (submitBtn) submitBtn.textContent = '正在创建接力...';
      const body = {
        session_id: state.shareModal.sessionId,
        session_ids: state.shareModal.sessionIds,
        share_scope: state.shareModal.shareScope,
        project_key: state.shareModal.projectKey,
        project_name: state.shareModal.projectName,
        agent_types: state.shareModal.agentTypes,
        title: titleVal,
        stage: stageVal,
        handoff_note: noteVal,
        user_ids: userIds,
        department_ids: deptIds,
      };
      if (state.shareModal.parentShare?.id) {
        body.parent_share_id = state.shareModal.parentShare.id;
      }
      const res = await apiFetch('/api/local/remote/shares', {
        method: 'POST',
        body,
      });
      const share = res.share || res;
      saveRecentRelayUserIds(Array.from(state.shareModal.selectedUserIds));

      let uploadedCount = 0;
      const uploadErrors = [];
      if (totalFiles > 0 && share.id) {
        if (localEntries.length > 0) {
          const localRes = await uploadLocalArtifactPaths(localEntries, {
            endpoint: '/api/local/remote/shares/artifacts/from-path',
            idField: 'share_id',
            idValue: share.id,
            stage: stageVal,
            startIndex: 0,
            totalCount: totalFiles,
            onProgress: (idx, total) => {
              if (submitBtn) submitBtn.textContent = `上传产物中 (${idx}/${total})...`;
            },
          });
          uploadedCount += localRes.uploaded.length;
          uploadErrors.push(...localRes.errors);
        }
        if (manualEntries.length > 0) {
          const upRes = await uploadStagedArtifacts(manualEntries, {
            endpoint: '/api/local/remote/shares/artifacts',
            idParam: 'share_id',
            idValue: share.id,
            stage: stageVal,
            startIndex: localEntries.length,
            totalCount: totalFiles,
            onProgress: (idx, total) => {
              if (submitBtn) submitBtn.textContent = `上传产物中 (${idx}/${total})...`;
            },
          });
          uploadedCount += upRes.uploaded.length;
          uploadErrors.push(...upRes.errors);
        }
      }

      if (uploadErrors.length > 0) {
        showToast(`接力已创建，已跳转至「我发起的」，但部分产物上传失败: ${uploadErrors[0].error.message}`, 'error');
      } else if (uploadedCount > 0) {
        showToast(`团队接力已创建（附带 ${uploadedCount} 个交付产物），已跳转至「我发起的」`, 'success');
      } else {
        showToast('团队接力已创建，已跳转至「我发起的」，可直接点击「复制提示词」', 'success');
      }
      await navigateAfterShareCreated({
        subTab: 'sent',
        highlightId: share.id || '',
        stageVal,
      });
    } catch (err) {
      showToast(`${mode === 'link' ? '生成外链失败' : '发起接力失败'}: ${err.message}`, 'error');
    } finally {
      state.shareModal.submitting = false;
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = origText;
      }
      renderShareWizardFooter();
    }
  }

  async function openShareModal(arg, legacyTitle, legacyProjectKey) {
    const opts =
      typeof arg === 'object' && arg !== null
        ? arg
        : {
            sessionId: arg || '',
            title: legacyTitle || '',
            projectKey: legacyProjectKey || '',
          };

    const parentShare = opts.parentShare || null;
    const rawIds = Array.isArray(opts.sessionIds)
      ? opts.sessionIds.filter(Boolean)
      : Array.isArray(parentShare?.session_ids)
        ? parentShare.session_ids.filter(Boolean)
        : [];
    const primaryId = opts.sessionId || rawIds[0] || parentShare?.session_id || '';
    const sessionIds = rawIds.length > 0 ? rawIds : primaryId ? [primaryId] : [];
    const pickerMode = !parentShare && sessionIds.length === 0;
    const shareScope = opts.shareScope || parentShare?.share_scope || (sessionIds.length > 1 ? 'project' : 'session');
    const agentTypes = Array.isArray(opts.agentTypes)
      ? opts.agentTypes.filter(Boolean)
      : Array.isArray(parentShare?.agent_types)
        ? parentShare.agent_types.filter(Boolean)
        : [];
    const projectKey = opts.projectKey || parentShare?.project_key || '';
    const projectName = opts.projectName || parentShare?.project_name || '';
    const title = opts.title || (parentShare?.title ? `接力：${parentShare.title}` : '');
    const workspacePath = opts.workspacePath || '';
    const filesTouched = Array.isArray(opts.filesTouched) ? opts.filesTouched.filter(Boolean) : [];
    const upstreamCfg = {
      sessionId: primaryId,
      sessionIds,
      shareScope,
      projectKey,
      projectName,
      agentTypes,
      workspacePath,
      filesTouched,
    };

    const initialStage = parentShare
      ? parentShare.next_stage || nextRelayStage(parentShare.stage)
      : opts.stage || 'general';
    const initialMode = opts.defaultTab === 'link' ? 'link' : 'relay';
    const savedEngine = String(
      state.assistant.config?.relay_auto_analyze_engine || state.assistant.selectedEngine || ''
    ).trim();

    state.shareModal = {
      step: 1,
      mode: initialMode,
      pickerMode,
      pickerQuery: '',
      pickerSessions: [],
      pickerLoading: false,
      pickedUids: new Set(),
      pickerProjectGroups: new Map(),
      pickerExpandedProjects: new Set(),
      sessionId: primaryId,
      sessionIds,
      shareScope,
      projectKey,
      projectName,
      agentTypes,
      title,
      workspacePath,
      filesTouched,
      parentShare,
      upstreamConfig: upstreamCfg,
      mineSessions: [],
      stage: initialStage,
      selectedUserIds: new Set(),
      selectedDeptIds: new Set(),
      recipientQuery: '',
      expandedDeptIds: new Set(),
      orgTreeInitDone: false,
      titleEdited: false,
      noteEditedByUser: false,
      localArtifacts: [],
      selectedPaths: new Map(),
      stagedFiles: [],
      analyzeEngine: savedEngine,
      analyzeJob: null,
      abortedAnalyzeJobIds: new Set(),
      _analyzeSeq: 0,
      analyzeSummary: '',
      analyzeError: '',
      submitting: false,
    };

    const banner = qs('share-relay-upstream-banner');
    if (banner) {
      if (parentShare) {
        const upStage = stageLabel(parentShare.stage, parentShare.stage_label);
        banner.innerHTML = `
          <div class="relay-upstream-title">下游协作接力 · 上游节点：${escapeHtml(parentShare.title || parentShare.id)}</div>
          <div>发起人：<strong>${escapeHtml(parentShare.shared_by_name || '-')}</strong> · 上游阶段：<span class="badge badge-primary">${escapeHtml(upStage)}</span></div>
        `;
        banner.classList.remove('is-hidden');
      } else {
        banner.innerHTML = '';
        banner.classList.add('is-hidden');
      }
    }

    qs('share-modal-title').textContent = parentShare ? '继续接力' : '发起接力';
    qs('share-modal-subtitle').textContent = pickerMode
      ? '从本地或云端按项目勾选要接力的会话（支持多选或整项目接力）'
      : parentShare
        ? `下游接力 · 上游：${parentShare.title || parentShare.id}`
        : shareScope === 'project' || sessionIds.length > 1
          ? `项目打包 · ${projectName || projectKey || '所选会话'}（${sessionIds.length} 个会话）`
          : `会话：${title || primaryId}`;

    if (qs('share-session-picker-search')) qs('share-session-picker-search').value = '';
    if (qs('share-recipient-filter')) qs('share-recipient-filter').value = '';
    if (qs('share-relay-title')) qs('share-relay-title').value = title || '';

    setShareModalStage(initialStage, { forceTemplate: true });
    setShareModalMode(initialMode);

    renderStagedArtifactsList('share-staged-list', state.shareModal.stagedFiles, updateShareAttachmentsSummary);
    renderShareAttachedSummary();
    renderShareSessionPicker();
    renderShareAnalyzeCard();
    renderShareAnalyzeProgress();
    renderShareWizardStep();

    const modalBackdrop = qs('share-modal-backdrop');
    if (modalBackdrop) {
      modalBackdrop.classList.remove('is-hidden');
      modalBackdrop.setAttribute('aria-hidden', 'false');
    }

    const tasks = [
      loadColleaguesForModal(),
      populateRelaySessionSelect(parentShare, upstreamCfg),
      loadModalLocalArtifacts(),
      loadAssistantStatus(false).then(() => {
        if (!isShareModalOpen()) return;
        if (!state.shareModal.analyzeEngine && state.assistant.config?.relay_auto_analyze_engine) {
          state.shareModal.analyzeEngine = state.assistant.config.relay_auto_analyze_engine;
        }
        renderShareAnalyzeCard();
      }),
    ];
    if (pickerMode) {
      tasks.push(loadSharePickerSessions());
      const linksBox = qs('share-existing-links-list');
      if (linksBox) linksBox.innerHTML = '<span class="muted-meta">请先选择一个会话查看有效外链。</span>';
    } else {
      tasks.push(loadExistingSessionLinks(primaryId, sessionIds));
    }
    await Promise.all(tasks);
  }

  function closeShareModal() {
    abortRelayAnalyzePreview({ silent: true });
    renderShareAnalyzeProgress();
    const modalBackdrop = qs('share-modal-backdrop');
    if (!modalBackdrop) return;
    modalBackdrop.classList.add('is-hidden');
    modalBackdrop.setAttribute('aria-hidden', 'true');
  }

  async function ensureModalPickedSessionSynced(btnEl) {
    if (
      state.shareModal.pickerMode &&
      !state.shareModal.sessionId &&
      (!state.shareModal.sessionIds || state.shareModal.sessionIds.length === 0)
    ) {
      showToast('请先选择要接力的项目或会话', 'error');
      return false;
    }
    const pickedList = state.shareModal.pickerMode ? getPickedShareSessions() : [];
    const toSync = pickedList.filter(
      (s) => s.hasLocal && (!s.hasRemote || s.sync_status !== 'synced') && s.session_key
    );
    if (toSync.length === 0) return true;

    if (!isAccountLoggedIn()) {
      showToast('请先登录团队账号后再同步并接力', 'error');
      return false;
    }
    if (btnEl) {
      btnEl.textContent = toSync.length > 1 ? `正在自动同步 ${toSync.length} 个会话...` : '正在自动同步会话...';
    }
    showToast(`正在自动同步 ${toSync.length} 个会话到云端...`, 'info');
    const syncRes = await apiFetch('/api/local/sync/run', {
      method: 'POST',
      body: {
        session_keys: toSync.map((s) => s.session_key),
        flush: true,
      },
    });
    if (syncRes.flush_error) {
      showToast(`自动同步失败: ${syncRes.flush_error}`, 'error');
      return false;
    }
    toSync.forEach((s) => {
      s.hasRemote = true;
      s.sync_status = 'synced';
      s.synced_turns = s.turn_count;
    });
    renderShareSessionPicker();
    if (state.sessions.loaded) {
      loadUnifiedSessions().catch(() => {});
    }
    return true;
  }

  async function loadExistingSessionLinks(sessionId, sessionIds = null) {
    const box = qs('share-existing-links-list');
    box.innerHTML = '<span class="muted-meta">加载中...</span>';
    try {
      const ids = Array.isArray(sessionIds) && sessionIds.length > 0 ? sessionIds : sessionId ? [sessionId] : [];
      const query = ids.length > 1 ? '/api/local/remote/share-links' : `/api/local/remote/share-links?session_id=${encodeURIComponent(sessionId || '')}`;
      const res = await apiFetch(query);
      const links = Array.isArray(res.links)
        ? res.links
        : Array.isArray(res.share_links)
        ? res.share_links
        : [];
      const idSet = new Set(ids);
      const active = links.filter((l) => {
        if (l.status !== 'active') return false;
        if (idSet.size <= 1) return true;
        if (idSet.has(l.session_id)) return true;
        return Array.isArray(l.session_ids) && l.session_ids.some((sid) => idSet.has(sid));
      });
      if (active.length === 0) {
        box.innerHTML = '<span class="muted-meta">暂未创建有效只读外链。</span>';
        return;
      }
      box.innerHTML = active
        .map(
          (l) => `
        <div class="mini-link-row">
          <div class="row-gap" style="min-width:0;">
            <span class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:300px;">${escapeHtml(l.share_url || l.id)}</span>
            ${Number(l.artifact_count || 0) > 0 ? `<span class="badge badge-amber">产物 ${Number(l.artifact_count)}</span>` : ''}
          </div>
          <div class="row-gap">
            <button type="button" class="btn btn-secondary btn-xs" data-modal-copy-url="${escapeHtml(l.share_url || '')}">复制</button>
            <button type="button" class="btn btn-danger-outline btn-xs" data-modal-revoke-link="${escapeHtml(l.id)}">撤销</button>
          </div>
        </div>
      `
        )
        .join('');
    } catch (err) {
      box.innerHTML = `<span class="muted-meta">加载外链失败: ${escapeHtml(err.message)}</span>`;
    }
  }

  function openConfirmModal({
    title = '确认操作',
    desc = '',
    warning = '',
    confirmText = '确认',
    confirmDanger = true,
    onConfirm = null,
  } = {}) {
    const backdrop = qs('confirm-modal-backdrop');
    const titleEl = qs('confirm-modal-title');
    const descEl = qs('confirm-modal-desc');
    const warnEl = qs('confirm-modal-warning');
    const okBtn = qs('confirm-modal-ok-btn');
    const cancelBtn = qs('confirm-modal-cancel-btn');
    if (!backdrop || !okBtn) return;

    if (titleEl) titleEl.textContent = title;
    if (descEl) descEl.textContent = desc;
    if (warnEl) {
      if (warning) {
        warnEl.textContent = warning;
        warnEl.classList.remove('is-hidden');
      } else {
        warnEl.textContent = '';
        warnEl.classList.add('is-hidden');
      }
    }
    okBtn.textContent = confirmText;
    okBtn.className = confirmDanger ? 'btn btn-danger btn-sm' : 'btn btn-primary btn-sm';
    okBtn.disabled = false;
    if (cancelBtn) cancelBtn.disabled = false;

    state.confirmModal = {
      open: true,
      busy: false,
      onConfirm: typeof onConfirm === 'function' ? onConfirm : null,
    };
    backdrop.classList.remove('is-hidden');
    backdrop.setAttribute('aria-hidden', 'false');
    requestAnimationFrame(() => cancelBtn?.focus());
  }

  function closeConfirmModal() {
    if (state.confirmModal.busy) return;
    const backdrop = qs('confirm-modal-backdrop');
    if (!backdrop) return;
    state.confirmModal.open = false;
    state.confirmModal.onConfirm = null;
    backdrop.classList.add('is-hidden');
    backdrop.setAttribute('aria-hidden', 'true');
  }

  // Delete Confirmation Modal
  function openDeleteModal(sessionIds) {
    state.deleteModal.sessionIds = sessionIds;
    qs('delete-modal-desc').textContent =
      sessionIds.length === 1
        ? `确定要永久删除云端会话 ${sessionIds[0]} 吗？`
        : `确定要批量永久删除选中的 ${sessionIds.length} 个云端会话吗？`;
    const backdrop = qs('delete-modal-backdrop');
    if (backdrop) {
      backdrop.classList.remove('is-hidden');
      backdrop.setAttribute('aria-hidden', 'false');
    }
  }

  function closeDeleteModal() {
    const backdrop = qs('delete-modal-backdrop');
    if (!backdrop) return;
    backdrop.classList.add('is-hidden');
    backdrop.setAttribute('aria-hidden', 'true');
  }

  async function confirmDeleteRemoteSessions() {
    const ids = state.deleteModal.sessionIds;
    if (!ids.length) return;
    const btn = qs('delete-modal-confirm-btn');
    btn.disabled = true;
    try {
      if (ids.length === 1) {
        await apiFetch(`/api/local/remote/sessions?session_id=${encodeURIComponent(ids[0])}`, {
          method: 'DELETE',
        });
      } else {
        await apiFetch('/api/local/remote/sessions/batch-delete', {
          method: 'POST',
          body: { session_ids: ids },
        });
      }
      const deletedSet = new Set(ids);
      (state.sessions.merged || []).forEach((s) => {
        if (deletedSet.has(s.session_id)) {
          state.sessions.selectedUids.delete(s.uid);
        }
      });
      ids.forEach((id) => state.sessions.selectedUids.delete(`remote:${id}`));
      closeDeleteModal();
      showToast(`已删除 ${ids.length} 个云端会话`, 'success');
      loadUnifiedSessions();
    } catch (err) {
      showToast(`删除失败: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  // =========================================================
  // Tab 4: Privacy & Redaction
  // =========================================================
  function getDraftCustomTerms() {
    const raw = qs('priv-terms-textarea')?.value || '';
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  function renderPrivacyTab() {
    const policy = state.policy || {};
    const terms = Array.isArray(policy.custom_redact_terms) ? policy.custom_redact_terms : [];
    if (qs('priv-default-allow-box')) {
      qs('priv-default-allow-box').checked = policy.default_allow_project_box !== false;
    }
    if (qs('priv-terms-textarea')) {
      qs('priv-terms-textarea').value = terms.join('\n');
    }

    const rules = Array.isArray(policy.project_rules) ? policy.project_rules : [];
    const rulesCountBadge = qs('priv-rules-count-badge');
    if (rulesCountBadge) rulesCountBadge.textContent = `${rules.length} 条规则`;
    const termsCountBadge = qs('priv-terms-count-badge');
    if (termsCountBadge) termsCountBadge.textContent = `${terms.length} 条敏感词`;
    const wrap = qs('priv-rules-list');
    if (rules.length === 0) {
      wrap.innerHTML = '<div class="empty-state">尚未配置任何项目目录规则。</div>';
      return;
    }

    wrap.innerHTML = `
      <table class="rules-table">
        <thead>
          <tr>
            <th>项目名称</th>
            <th>目录路径 / Project Key</th>
            <th>当前策略</th>
            <th>更新时间</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          ${rules
            .map((r) => {
              const safePath = escapeHtml(r.path || '');
              const safeKey = escapeHtml(r.project_key || '');
              const safeName = escapeHtml(r.project_name || r.project_key || '-');
              return `
                <tr>
                  <td><strong>${safeName}</strong></td>
                  <td class="mono">${safePath || safeKey || '-'}</td>
                  <td>
                    <select class="input input-sm priv-rule-inline-select" data-path="${safePath}" data-key="${safeKey}" data-name="${safeName}">
                      <option value="allow" ${r.decision === 'allow' ? 'selected' : ''}>允许自动同步</option>
                      <option value="ask" ${r.decision === 'ask' ? 'selected' : ''}>每次询问</option>
                      <option value="deny" ${r.decision === 'deny' ? 'selected' : ''}>一律忽略</option>
                    </select>
                  </td>
                  <td class="muted-meta">${formatTime(r.updated_at)}</td>
                  <td>
                    <button type="button" class="btn btn-danger-outline btn-xs" data-del-rule-path="${safePath}" data-del-rule-key="${safeKey}">删除</button>
                  </td>
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    `;
  }

  // =========================================================
  // Tab 4: Settings (Auth, Hooks, Autostart & Privacy Policy)
  // =========================================================
  function resolveSafeHttpUrl(rawUrl, fallback = 'https://agent-reporter.modelpk.cn') {
    try {
      const parsed = new URL(String(rawUrl || '').trim() || fallback);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.toString();
      }
    } catch {
      // ignore invalid URL
    }
    return fallback;
  }

  function getPendingConnectTargets(hookTargets) {
    const targets = Array.isArray(hookTargets) ? hookTargets : [];
    return targets.filter((item) => item && item.detected && !item.installed && !item.disabled);
  }

  function renderNewAgentsBanner(hookTargets) {
    const banner = qs('set-new-agents-banner');
    const textEl = qs('set-new-agents-text');
    if (!banner || !textEl) return;
    const pending = getPendingConnectTargets(hookTargets);
    if (pending.length === 0) {
      banner.classList.add('is-hidden');
      textEl.textContent = '';
      return;
    }
    const names = pending.map((item) => agentLabel(item.target)).join('、');
    textEl.textContent = `检测到 ${pending.length} 款已安装的本地 AI 工具尚未连接：${names}`;
    banner.classList.remove('is-hidden');
  }

  function renderSettingsTab() {
    const st = state.status || {};
    const loggedIn = isAccountLoggedIn(st);

    const authBadge = qs('set-authorized-badge');
    const loginBtn = qs('set-browser-login-btn');
    const logoutBtn = qs('set-logout-btn');
    const webConsoleBtn = qs('set-open-web-console-btn');
    const pendingBanner = qs('set-login-pending-banner');
    if (authBadge) authBadge.classList.toggle('is-hidden', !loggedIn);
    if (loginBtn) loginBtn.classList.toggle('is-hidden', loggedIn);
    if (logoutBtn) logoutBtn.classList.toggle('is-hidden', !loggedIn);
    if (webConsoleBtn) {
      webConsoleBtn.href = resolveSafeHttpUrl(st.server_url || st.default_server_url);
    }
    if (loggedIn && pendingBanner) pendingBanner.classList.add('is-hidden');

    const osMap = { darwin: 'macOS (菜单栏常驻)', windows: 'Windows (系统托盘常驻)', linux: 'Linux (后台/浏览器模式)' };
    qs('set-os-label').textContent = osMap[st.os] || st.os || '-';
    qs('set-autostart-toggle').checked = Boolean(st.autostart ?? state.policy?.auto_start ?? true);
    if (qs('set-notifications-toggle')) {
      qs('set-notifications-toggle').checked = state.policy?.notifications_enabled !== false;
    }
    renderSettingsUpdateCard();

    const targets = Array.isArray(st.hook_targets) ? st.hook_targets : [];
    renderNewAgentsBanner(targets);
    const listEl = qs('set-hooks-list');
    if (targets.length === 0) {
      listEl.innerHTML = '<div class="empty-state">暂未获取到 AI 工具检测信息。</div>';
    } else {
      listEl.innerHTML = targets
        .map((item) => {
          const target = escapeHtml(item.target);
          const installed = Boolean(item.installed);
          const detected = Boolean(item.detected || installed);
          const statusBadge = installed
            ? '<span class="badge badge-success">已连接</span>'
            : detected
              ? '<span class="badge badge-primary">已检测到 · 未连接</span>'
              : '<span class="badge badge-muted">未检测到应用</span>';
          const cfgText = Array.isArray(item.config_paths) && item.config_paths.length > 1
            ? item.config_paths.join(' ; ')
            : item.config_path || '-';
          return `
            <div class="hook-card">
              <div class="row-between">
                <div class="row-gap" style="flex-wrap:wrap;">
                  ${agentBadgeHtml(item.target)}
                  ${item.variant ? `<span class="chip-muted" style="font-size:11px;padding:2px 7px;border-radius:999px;">${escapeHtml(item.variant)}</span>` : ''}
                  ${statusBadge}
                  ${item.is_custom ? '<span class="badge badge-warn">自定义位置</span>' : ''}
                  ${item.warning ? '<span class="badge badge-danger">连接异常</span>' : ''}
                </div>
                <label class="ui-switch" aria-label="切换 ${escapeHtml(agentLabel(item.target))} 连接">
                  <input type="checkbox" data-set-hook-switch="${target}" ${installed ? 'checked' : ''} />
                  <span class="ui-switch-slider"></span>
                </label>
              </div>
              <div class="hook-card-paths">
                <div class="hook-card-path-row">
                  <span class="hook-card-path-label">应用</span>
                  <span class="mono" style="word-break:break-all;">${escapeHtml(item.app_path || '未检测到安装路径')}</span>
                </div>
                <div class="hook-card-path-row">
                  <span class="hook-card-path-label">配置</span>
                  <span class="mono" style="word-break:break-all;">${escapeHtml(cfgText)}</span>
                </div>
              </div>
              ${item.warning ? `<div class="muted-meta" style="color: var(--amber); font-weight: 500;">${escapeHtml(item.warning)}</div>` : ''}
              <div class="hook-card-actions">
                <button type="button" class="btn btn-ghost btn-xs" data-config-agent-path="${target}">${detected ? '修改位置' : '指定位置'}</button>
                ${item.is_custom ? `<button type="button" class="btn btn-ghost btn-xs" data-reset-agent-path="${target}">恢复默认</button>` : ''}
              </div>
            </div>
          `;
        })
        .join('');
    }

    renderPrivacyTab();
  }

  // =========================================================
  // Drawer Helpers
  // =========================================================
  function openDrawer(kicker, title, bodyHtml, footerHtml = '') {
    qs('drawer-kicker').textContent = kicker;
    qs('drawer-title').textContent = title;
    qs('drawer-body').innerHTML = bodyHtml;
    const footerEl = qs('drawer-footer');
    if (footerHtml) {
      footerEl.innerHTML = footerHtml;
      footerEl.classList.remove('is-hidden');
    } else {
      footerEl.innerHTML = '';
      footerEl.classList.add('is-hidden');
    }
    const backdrop = qs('drawer-backdrop');
    if (backdrop) {
      backdrop.classList.remove('is-hidden');
      backdrop.setAttribute('aria-hidden', 'false');
    }
  }

  function closeDrawer() {
    const backdrop = qs('drawer-backdrop');
    if (!backdrop) return;
    backdrop.classList.add('is-hidden');
    backdrop.setAttribute('aria-hidden', 'true');
  }

  function isOverlayOpen(backdropId) {
    const el = qs(backdropId);
    return Boolean(el && !el.classList.contains('is-hidden'));
  }

  function getOverlayStack() {
    return [
      ['confirm-modal-backdrop', closeConfirmModal],
      ['template-save-modal-backdrop', closeTemplateSaveModal],
      ['engine-login-modal-backdrop', closeEngineLoginModal],
      ['engine-install-modal-backdrop', closeEngineInstallModal],
      ['delete-modal-backdrop', closeDeleteModal],
      ['share-modal-backdrop', closeShareModal],
      ['onboarding-backdrop', () => closeOnboardingModal(true)],
      ['drawer-backdrop', closeDrawer],
    ];
  }

  function hasAnyOpenOverlay() {
    return getOverlayStack().some(([id]) => isOverlayOpen(id));
  }

  function closeTopmostOverlay() {
    for (const [id, closeFn] of getOverlayStack()) {
      if (isOverlayOpen(id)) {
        closeFn();
        return true;
      }
    }
    return false;
  }

  // =========================================================
  // Event Binding
  // =========================================================
  function bindControlCenterEvents() {
    // Sidebar nav
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
    qs('sidebar-account-btn')?.addEventListener('click', () => {
      if (isAccountLoggedIn(state.status)) {
        switchTab('settings');
      } else {
        openOnboardingModal();
      }
    });

    qs('paused-resume-btn')?.addEventListener('click', async () => {
      await apiFetch('/api/local/policy/resume', { method: 'POST', body: {} });
      showToast('已恢复实时同步', 'success');
      refreshStatusAndPending();
    });

    // Overview actions
    qs('ov-analytics-scope')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-analytics-scope]');
      if (!btn) return;
      const scope = btn.dataset.analyticsScope === 'team' ? 'team' : 'mine';
      if (scope === state.analytics.scope) return;
      state.analytics.scope = scope;
      loadOverviewAnalytics();
    });

    qs('ov-analytics-presets')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.preset-btn');
      if (!btn) return;
      document.querySelectorAll('#ov-analytics-presets .preset-btn').forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      state.analytics.days = Number(btn.dataset.days || 7);
      loadOverviewAnalytics();
    });

    qs('ov-trend-metric-switch')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-metric]');
      if (!btn) return;
      state.analytics.trendMetric = btn.dataset.metric || 'tokens';
      document.querySelectorAll('#ov-trend-metric-switch [data-metric]').forEach((b) => {
        b.classList.toggle('is-active', b.dataset.metric === state.analytics.trendMetric);
      });
      renderOverviewTrendChart(state.analytics.data?.daily_trend);
    });

    qs('ov-analytics-login-btn')?.addEventListener('click', () => {
      triggerBrowserLogin(qs('set-login-pending-banner'));
    });

    qs('ov-kpi-local-sub')?.addEventListener('click', (ev) => {
      if (ev.target.closest('[data-kpi-goto-sync]')) {
        switchTab('sessions');
      }
    });

    qs('ov-mode-switch')?.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('.seg-btn');
      if (!btn) return;
      const mode = btn.dataset.mode;
      try {
        await apiFetch('/api/local/policy', {
          method: 'PUT',
          body: { ...(state.policy || {}), upload_mode: mode },
        });
        showToast('上传模式已更新', 'success');
        refreshStatusAndPending();
      } catch (err) {
        showToast(`更新模式失败: ${err.message}`, 'error');
      }
    });

    qs('ov-pause-btn')?.addEventListener('click', async () => {
      try {
        await apiFetch('/api/local/policy/pause', { method: 'POST', body: { minutes: 60 } });
        showToast('已暂停自动同步 1 小时', 'success');
        refreshStatusAndPending();
      } catch (err) {
        showToast(`操作失败: ${err.message}`, 'error');
      }
    });

    qs('ov-resume-btn')?.addEventListener('click', async () => {
      try {
        await apiFetch('/api/local/policy/resume', { method: 'POST', body: {} });
        showToast('已恢复实时同步', 'success');
        refreshStatusAndPending();
      } catch (err) {
        showToast(`操作失败: ${err.message}`, 'error');
      }
    });

    qs('ov-flush-btn')?.addEventListener('click', async () => {
      try {
        const res = await apiFetch('/api/local/queue/flush', { method: 'POST', body: {} });
        showToast(`队列上传完成（成功 ${Number(res.flushed || 0)} 条）`, 'success');
        refreshStatusAndPending();
      } catch (err) {
        showToast(`上传队列失败: ${err.message}`, 'error');
      }
    });

    qs('ov-clear-queue-btn')?.addEventListener('click', () => {
      const qCount = Number(state.status?.queue_count || 0);
      if (qCount <= 0) {
        showToast('当前本地上传队列为空', 'info');
        return;
      }
      openConfirmModal({
        title: '确认清空本地上传队列',
        desc: `确定要清空本地待发送队列中的 ${qCount} 条事件吗？`,
        warning: '清空后这些尚未上传的事件将被永久移除，如需同步需后续通过历史扫描重新上传。',
        confirmText: '确认清空',
        confirmDanger: true,
        onConfirm: async () => {
          await apiFetch('/api/local/queue/clear', { method: 'POST', body: {} });
          showToast('已清空本地上传队列', 'success');
          refreshStatusAndPending();
        },
      });
    });

    qs('ov-pending-list')?.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-ov-resolve]');
      if (!btn) return;
      const action = btn.dataset.ovResolve;
      const key = btn.dataset.key;
      const card = btn.closest('.pending-item');
      const trust = Boolean(card?.querySelector('.ov-pending-trust-cb')?.checked);
      const isBound = card?.dataset.bound !== '0';
      const allowSession = action === 'allow';
      const projectDecision =
        action === 'allow'
          ? trust
            ? 'allow'
            : ''
          : action === 'deny'
            ? isBound || trust
              ? 'deny'
              : ''
            : '';
      try {
        await apiFetch('/api/local/pending/resolve', {
          method: 'POST',
          body: { session_key: key, allow_session: allowSession, project_decision: projectDecision },
        });
        showToast('待确认会话已处理', 'success');
        refreshStatusAndPending();
      } catch (err) {
        showToast(`处理失败: ${err.message}`, 'error');
      }
    });

    // Relay Hero Tab
    document.querySelectorAll('[data-relay-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchRelaySubTab(btn.dataset.relayTab));
    });
    const debouncedRenderRelay = debounce(() => renderRelayList(), 180);
    qs('relay-search-input')?.addEventListener('input', (ev) => {
      state.relay.query = ev.target.value;
      debouncedRenderRelay();
    });
    qs('relay-stage-filter')?.addEventListener('change', (ev) => {
      state.relay.stageFilter = ev.target.value;
      renderRelayList();
    });
    document.querySelectorAll('[data-relay-status]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.relay.receivedStatusTab = btn.dataset.relayStatus || 'pending';
        syncRelayFilterBarVisibility();
        renderRelayList();
      });
    });
    qs('relay-refresh-btn')?.addEventListener('click', () => loadRelayTab());
    qs('relay-new-btn')?.addEventListener('click', () => {
      if (!isAccountLoggedIn()) {
        showToast('请先登录团队账号后再发起接力', 'error');
        return;
      }
      openShareModal({});
    });
    qs('relay-login-btn')?.addEventListener('click', () => {
      triggerBrowserLogin(qs('set-login-pending-banner'));
    });

    qs('relay-list')?.addEventListener('click', async (ev) => {
      const emptyAct = ev.target.closest('[data-relay-empty-action]');
      if (emptyAct) {
        const act = emptyAct.dataset.relayEmptyAction;
        if (act === 'login') openOnboardingModal();
        else if (act === 'sessions') switchTab('sessions');
        else if (act === 'share') qs('relay-new-share-btn')?.click();
        return;
      }
      const copyMcpBtn = ev.target.closest('[data-relay-copy-mcp]');
      if (copyMcpBtn) {
        const sh = (state.relay.receivedShares || []).find((x) => x.id === copyMcpBtn.dataset.relayCopyMcp);
        if (sh?.mcp_prompt) copyToClipboard(sh.mcp_prompt, '已复制 MCP 接力提示词');
        return;
      }
      const nextBtn = ev.target.closest('[data-relay-next]');
      if (nextBtn) {
        const sh = (state.relay.receivedShares || []).find((x) => x.id === nextBtn.dataset.relayNext);
        if (sh) openShareModal({ parentShare: sh });
        return;
      }
      const ackBtn = ev.target.closest('[data-relay-ack]');
      if (ackBtn) {
        await ackShare(ackBtn.dataset.relayAck, 'acknowledged');
        return;
      }
      const ignoreBtn = ev.target.closest('[data-relay-ignore]');
      if (ignoreBtn) {
        await ackShare(ignoreBtn.dataset.relayIgnore, 'ignored');
        return;
      }
      const restoreBtn = ev.target.closest('[data-relay-restore]');
      if (restoreBtn) {
        await ackShare(restoreBtn.dataset.relayRestore, 'pending');
        return;
      }
      const copySentBtn = ev.target.closest('[data-relay-copy-sent-mcp]');
      if (copySentBtn) {
        const sh = (state.relay.sentShares || []).find((x) => x.id === copySentBtn.dataset.relayCopySentMcp);
        if (sh?.mcp_prompt) copyToClipboard(sh.mcp_prompt, '已复制 MCP 接力提示词');
        return;
      }
      const detBtn = ev.target.closest('[data-relay-detail]');
      if (detBtn) {
        openShareDetailDrawer(detBtn.dataset.relayDetail);
        return;
      }
      const revShareBtn = ev.target.closest('[data-relay-revoke-share]');
      if (revShareBtn) {
        const shareId = revShareBtn.dataset.relayRevokeShare;
        const sh = (state.relay.sentShares || []).find((x) => x.id === shareId);
        openConfirmModal({
          title: '确认撤销团队接力',
          desc: `确定要撤销「${sh?.title || shareId}」吗？`,
          warning: '撤销后，接收方同事将无法再通过接力列表或 MCP 工具读取该次协作上下文。',
          confirmText: '确认撤销',
          confirmDanger: true,
          onConfirm: async () => {
            await apiFetch(`/api/local/remote/shares?share_id=${encodeURIComponent(shareId)}`, {
              method: 'DELETE',
            });
            showToast('已撤销协作分享', 'success');
            await loadRelayTab();
          },
        });
        return;
      }
      const copyLinkBtn = ev.target.closest('[data-relay-copy-link]');
      if (copyLinkBtn) {
        copyToClipboard(copyLinkBtn.dataset.relayCopyLink, '已复制只读分享链接');
        return;
      }
      const revLinkBtn = ev.target.closest('[data-relay-revoke-link]');
      if (revLinkBtn) {
        const linkId = revLinkBtn.dataset.relayRevokeLink;
        const lnk = (state.relay.shareLinks || []).find((x) => x.id === linkId);
        openConfirmModal({
          title: '确认撤销只读外链',
          desc: `确定要撤销外链「${lnk?.title || linkId}」吗？`,
          warning: '撤销后该只读分享链接将立即失效，外部访问者无法继续打开查看。',
          confirmText: '确认撤销',
          confirmDanger: true,
          onConfirm: async () => {
            await apiFetch(`/api/local/remote/share-links?id=${encodeURIComponent(linkId)}`, {
              method: 'DELETE',
            });
            showToast('已撤销只读外链', 'success');
            await loadRelayTab();
          },
        });
        return;
      }
      if (!ev.target.closest('button, a, input')) {
        const card = ev.target.closest('[data-share-card]');
        if (card?.dataset.shareCard) {
          openShareDetailDrawer(card.dataset.shareCard);
        }
      }
    });

    // Unified Sessions Tab
    qs('sessions-owner-scope-bar')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-sessions-scope]');
      if (!btn) return;
      const scope = btn.dataset.sessionsScope === 'team' ? 'team' : 'mine';
      if (scope === state.sessions.ownerScope) return;
      state.sessions.ownerScope = scope;
      state.sessions.selectedUids.clear();
      renderSessionsOwnerScopeBar();
      loadUnifiedSessions();
    });

    qs('sessions-date-presets')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.preset-btn');
      if (!btn) return;
      document.querySelectorAll('#sessions-date-presets .preset-btn').forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      const range = computePresetRange(btn.dataset.days || 7);
      state.sessions.days = range.days;
      state.sessions.startDate = range.startDate;
      state.sessions.endDate = range.endDate;
      if (qs('sessions-start-date')) qs('sessions-start-date').value = range.startDate;
      if (qs('sessions-end-date')) qs('sessions-end-date').value = range.endDate;
      loadUnifiedSessions();
    });

    qs('sessions-refresh-btn')?.addEventListener('click', () => {
      const start = qs('sessions-start-date')?.value || '';
      const end = qs('sessions-end-date')?.value || '';
      if (start !== state.sessions.startDate || end !== state.sessions.endDate) {
        state.sessions.startDate = start;
        state.sessions.endDate = end;
        document.querySelectorAll('#sessions-date-presets .preset-btn').forEach((b) => b.classList.remove('is-active'));
      }
      loadUnifiedSessions();
    });

    qs('sessions-agent-filter')?.addEventListener('change', (ev) => {
      state.sessions.agentFilter = ev.target.value;
      renderUnifiedSessionList();
    });
    qs('sessions-project-filter')?.addEventListener('change', (ev) => {
      state.sessions.projectFilter = ev.target.value;
      renderUnifiedSessionList();
    });
    qs('sessions-status-filter')?.addEventListener('change', (ev) => {
      state.sessions.statusFilter = ev.target.value;
      renderUnifiedSessionList();
    });
    const debouncedRenderSessions = debounce(() => renderUnifiedSessionList(), 180);
    qs('sessions-search-input')?.addEventListener('input', (ev) => {
      state.sessions.query = ev.target.value;
      debouncedRenderSessions();
    });

    qs('sessions-select-all-btn')?.addEventListener('click', () => {
      getFilteredUnifiedSessions().forEach((s) => state.sessions.selectedUids.add(s.uid));
      renderUnifiedSessionList();
    });
    qs('sessions-select-pending-btn')?.addEventListener('click', () => {
      getFilteredUnifiedSessions().forEach((s) => {
        if (s.hasLocal && s.sync_status !== 'synced') {
          state.sessions.selectedUids.add(s.uid);
        }
      });
      renderUnifiedSessionList();
    });
    qs('sessions-clear-sel-btn')?.addEventListener('click', () => {
      state.sessions.selectedUids.clear();
      renderUnifiedSessionList();
    });
    qs('sessions-expand-all-btn')?.addEventListener('click', () => {
      expandAllTreeNodes(state.sessions.collapsedNodes, qs('sessions-tree-list'), state.sessions.expandedMembers);
    });
    qs('sessions-collapse-all-btn')?.addEventListener('click', () => {
      collapseAllTreeNodes(state.sessions.collapsedNodes, qs('sessions-tree-list'), state.sessions.expandedMembers);
    });

    bindTreeInteractions(qs('sessions-tree-list'), {
      selectedSet: state.sessions.selectedUids,
      collapsedNodes: state.sessions.collapsedNodes,
      expandedMembers: state.sessions.expandedMembers,
      projectNodesMap: state.sessions.projectNodes,
      idField: 'uid',
      onSelectionChange: updateSessionsStickyBar,
    });

    const relayProjectSessions = async (list, node, btn) => {
      if (!Array.isArray(list) || list.length === 0) return;
      const agentId = node?.agentId || '';
      const projectKey = node?.projectKey || '';
      const projectName = node?.projectName || projectKey || '项目会话';
      await ensureSessionsSyncedAndRelay(
        list,
        {
          shareScope: 'project',
          projectKey,
          projectName,
          agentTypes: agentId ? [agentId] : [],
          workspacePath: node?.workspacePath || '',
          title: `${projectName}（${agentLabel(agentId)} · ${list.length} 个会话）`,
        },
        btn
      );
    };

    qs('sessions-tree-list')?.addEventListener('click', async (ev) => {
      const resetFiltersBtn = ev.target.closest('[data-reset-session-filters]');
      if (resetFiltersBtn) {
        resetUnifiedSessionFilters();
        return;
      }
      const toggleMoreBtn = ev.target.closest('[data-toggle-more-sessions]');
      if (toggleMoreBtn) {
        ev.stopPropagation();
        const nodeId = toggleMoreBtn.dataset.toggleMoreSessions;
        if (nodeId) {
          if (state.sessions.expandedProjectLeaves.has(nodeId)) {
            state.sessions.expandedProjectLeaves.delete(nodeId);
          } else {
            state.sessions.expandedProjectLeaves.add(nodeId);
          }
          renderUnifiedSessionList();
        }
        return;
      }

      const projRelaySelBtn = ev.target.closest('[data-sessions-relay-selected]');
      if (projRelaySelBtn) {
        ev.stopPropagation();
        const node = state.sessions.projectNodes.get(projRelaySelBtn.dataset.sessionsRelaySelected);
        const list = (Array.isArray(node?.sessions) ? node.sessions : []).filter((s) =>
          state.sessions.selectedUids.has(s.uid)
        );
        await relayProjectSessions(list, node, projRelaySelBtn);
        return;
      }

      const projRelayBtn = ev.target.closest('[data-sessions-relay-project]');
      if (projRelayBtn) {
        ev.stopPropagation();
        const node = state.sessions.projectNodes.get(projRelayBtn.dataset.sessionsRelayProject);
        await relayProjectSessions(node?.sessions, node, projRelayBtn);
        return;
      }

      const detailBtn = ev.target.closest('[data-session-detail]');
      if (detailBtn) {
        openUnifiedSessionDetailDrawer(detailBtn.dataset.sessionDetail);
        return;
      }

      const syncBtn = ev.target.closest('[data-session-sync]');
      if (syncBtn) {
        const s = (state.sessions.merged || []).find((x) => x.uid === syncBtn.dataset.sessionSync);
        if (s?.session_key) await runUnifiedSync([s.session_key], syncBtn);
        return;
      }

      const delBtn = ev.target.closest('[data-session-delete]');
      if (delBtn) {
        const s = (state.sessions.merged || []).find((x) => x.uid === delBtn.dataset.sessionDelete);
        if (s?.session_id) openDeleteModal([s.session_id]);
      }
    });

    qs('sessions-batch-sync-btn')?.addEventListener('click', async (ev) => {
      const keys = (state.sessions.merged || [])
        .filter((s) => state.sessions.selectedUids.has(s.uid) && s.hasLocal && s.sync_status !== 'synced' && s.session_key)
        .map((s) => s.session_key);
      if (keys.length === 0) return;
      await runUnifiedSync(keys, ev.currentTarget);
    });
    qs('sessions-batch-delete-btn')?.addEventListener('click', () => {
      const ids = (state.sessions.merged || [])
        .filter((s) => state.sessions.selectedUids.has(s.uid) && s.hasRemote && s.session_id)
        .map((s) => s.session_id);
      if (ids.length > 0) openDeleteModal(ids);
    });

    // Share / Relay Modal events (dynamic 2/3-step wizard)
    qs('share-modal-close-btn')?.addEventListener('click', closeShareModal);
    qs('share-wizard-stepper')?.addEventListener('click', (ev) => {
      const pill = ev.target.closest('[data-wizard-step]');
      if (!pill) return;
      const targetStep = Number(pill.dataset.wizardStep || 1);
      const maxStep = state.shareModal.mode === 'link' ? 2 : 3;
      if (targetStep < 1 || targetStep > maxStep) return;
      if (targetStep > 1 && !validateShareStep1()) return;
      state.shareModal.step = targetStep;
      renderShareWizardStep();
    });
    qs('share-wizard-prev-btn')?.addEventListener('click', () => {
      const cur = Number(state.shareModal.step || 1);
      if (cur > 1) {
        state.shareModal.step = cur - 1;
        renderShareWizardStep();
      }
    });
    qs('share-wizard-next-btn')?.addEventListener('click', () => {
      const cur = Number(state.shareModal.step || 1);
      const maxStep = state.shareModal.mode === 'link' ? 2 : 3;
      if (cur === 1 && !validateShareStep1()) return;
      if (cur < maxStep) {
        state.shareModal.step = cur + 1;
        renderShareWizardStep();
      }
    });
    qs('share-wizard-submit-btn')?.addEventListener('click', () => {
      submitShareWizard();
    });
    qs('share-mode-cards')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-share-mode]');
      if (!btn) return;
      setShareModalMode(btn.dataset.shareMode);
    });
    qs('share-session-picker-search')?.addEventListener('input', (ev) => {
      state.shareModal.pickerQuery = ev.target.value;
      renderShareSessionPicker();
    });
    qs('share-session-picker-list')?.addEventListener('click', (ev) => {
      const moreBtn = ev.target.closest('[data-picker-more]');
      if (moreBtn) {
        const gid = moreBtn.dataset.pickerMore;
        if (gid) {
          if (state.shareModal.pickerExpandedProjects.has(gid)) {
            state.shareModal.pickerExpandedProjects.delete(gid);
          } else {
            state.shareModal.pickerExpandedProjects.add(gid);
          }
          renderShareSessionPicker();
        }
        return;
      }
      const toggleBtn = ev.target.closest('[data-pick-proj-toggle]');
      if (toggleBtn) {
        const grp = state.shareModal.pickerProjectGroups.get(toggleBtn.dataset.pickProjToggle);
        if (!grp) return;
        const sessions = grp.projGroup?.sessions || [];
        const allSelected = sessions.length > 0 && sessions.every((s) => state.shareModal.pickedUids.has(s.uid));
        sessions.forEach((s) => {
          if (allSelected) state.shareModal.pickedUids.delete(s.uid);
          else state.shareModal.pickedUids.add(s.uid);
        });
        syncShareModalFromPickedUids();
      }
    });
    qs('share-session-picker-list')?.addEventListener('change', (ev) => {
      const projCb = ev.target.closest('[data-pick-proj-cb]');
      if (projCb) {
        const grp = state.shareModal.pickerProjectGroups.get(projCb.dataset.pickProjCb);
        if (!grp) return;
        const sessions = grp.projGroup?.sessions || [];
        sessions.forEach((s) => {
          if (projCb.checked) state.shareModal.pickedUids.add(s.uid);
          else state.shareModal.pickedUids.delete(s.uid);
        });
        syncShareModalFromPickedUids();
        return;
      }
      const uidCb = ev.target.closest('[data-pick-uid-cb]');
      if (uidCb) {
        const uid = uidCb.dataset.pickUidCb;
        if (!uid) return;
        if (uidCb.checked) state.shareModal.pickedUids.add(uid);
        else state.shareModal.pickedUids.delete(uid);
        syncShareModalFromPickedUids();
      }
    });
    qs('share-relay-title')?.addEventListener('input', () => {
      state.shareModal.titleEdited = true;
    });
    qs('share-relay-note')?.addEventListener('input', () => {
      state.shareModal.noteEditedByUser = true;
      const tplBtn = qs('share-apply-stage-template-btn');
      if (tplBtn) {
        const stageName = STAGE_LABELS[state.shareModal.stage] || '当前阶段';
        tplBtn.textContent = `应用「${stageName}」预设模板`;
      }
    });
    qs('share-apply-stage-template-btn')?.addEventListener('click', () => {
      const stageVal = state.shareModal.stage || qs('share-relay-stage')?.value || 'general';
      setShareModalStage(stageVal, { forceTemplate: true });
      showToast('已重置为当前阶段预设描述', 'info');
    });
    qs('share-relay-stage-pills')?.addEventListener('click', (ev) => {
      const pill = ev.target.closest('[data-stage]');
      if (!pill) return;
      setShareModalStage(pill.dataset.stage);
      renderShareWizardFooter();
    });
    qs('share-relay-session-select')?.addEventListener('change', (ev) => {
      const val = ev.target.value;
      if (!val || val === '__upstream__') {
        applyUpstreamSessionConfig(state.shareModal.upstreamConfig);
      } else {
        const picked = (state.shareModal.mineSessions || []).find((s) => s.session_id === val);
        if (picked) {
          state.shareModal.sessionId = picked.session_id;
          state.shareModal.sessionIds = [picked.session_id];
          state.shareModal.shareScope = 'session';
          state.shareModal.projectKey = picked.project_key || '';
          state.shareModal.projectName = picked.project_name || '';
          state.shareModal.agentTypes = picked.agent_type ? [picked.agent_type] : [];
          state.shareModal.workspacePath = picked.workspace_path || '';
          state.shareModal.filesTouched = [];
        }
      }
      renderShareAttachedSummary();
      loadExistingSessionLinks(state.shareModal.sessionId, state.shareModal.sessionIds);
      loadModalLocalArtifacts();
    });
    // Step 2: Local artifacts & manual AI recognition trigger
    qs('share-local-select-all-btn')?.addEventListener('click', () => {
      const selectable = (state.shareModal.localArtifacts || []).filter((it) => !it.too_large);
      const selMap = state.shareModal.selectedPaths;
      const allSelected = selectable.length > 0 && selectable.every((it) => selMap.has(it.path));
      if (allSelected) {
        selMap.clear();
      } else {
        selectable.forEach((it) => {
          if (!selMap.has(it.path)) {
            selMap.set(it.path, {
              item: it,
              note: it.ai_recommended && it.ai_note ? it.ai_note : '',
            });
          }
        });
      }
      renderModalLocalArtifactsLists();
    });
    qs('share-local-rescan-btn')?.addEventListener('click', () => loadModalLocalArtifacts());
    bindArtifactDropzone({
      dropzoneId: 'share-dropzone',
      inputId: 'share-files-input',
      listId: 'share-staged-list',
      getItems: () => state.shareModal.stagedFiles,
      onChange: updateShareAttachmentsSummary,
    });

    qs('share-relay-agent-engine')?.addEventListener('change', (ev) => {
      state.shareModal.analyzeEngine = String(ev.target.value || '').trim();
      renderShareAnalyzeCard();
      persistRelayAnalyzeEnginePreference();
    });

    qs('share-analyze-artifacts-btn')?.addEventListener('click', () => {
      startRelayAnalyzePreview();
    });

    qs('share-analyze-abort-btn')?.addEventListener('click', () => {
      abortRelayAnalyzePreview({ silent: false });
    });

    qs('share-relay-agent-login-btn')?.addEventListener('click', () => {
      const info = getRelayAgentReadiness();
      if (info.selectedEngine) {
        openEngineLoginModal(info.selectedEngine, {
          pendingAction: { action: 'relay_analyze_preview' },
        });
      }
    });

    qs('share-relay-agent-guide')?.addEventListener('click', async (ev) => {
      const connectBtn = ev.target.closest('[data-relay-connect-hooks]');
      if (connectBtn) {
        const rawTargets = String(connectBtn.dataset.relayConnectHooks || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (rawTargets.length === 0) return;
        const origText = connectBtn.textContent;
        connectBtn.disabled = true;
        connectBtn.textContent = '连接中...';
        try {
          await apiFetch('/api/local/hooks/install', {
            method: 'POST',
            body: { targets: rawTargets },
          });
          showToast(`已成功连接 ${rawTargets.length} 款本地 AI 工具`, 'success');
          await Promise.all([refreshStatusAndPending(), loadAssistantStatus(false)]);
          onAgentConnectionsChanged();
          renderShareAnalyzeCard();
        } catch (err) {
          showToast(`连接本地工具失败: ${err.message}`, 'error');
        } finally {
          connectBtn.disabled = false;
          connectBtn.textContent = origText;
        }
        return;
      }

      const installBtn = ev.target.closest('[data-relay-open-install]');
      if (installBtn) {
        const targetId = installBtn.dataset.relayOpenInstall || '';
        openEngineInstallModal(targetId, { action: 'relay_analyze_preview' });
        return;
      }

      const switchBtn = ev.target.closest('[data-relay-switch-engine]');
      if (switchBtn) {
        const nextId = switchBtn.dataset.relaySwitchEngine || '';
        if (nextId) {
          state.shareModal.analyzeEngine = nextId;
          renderShareAnalyzeCard();
          persistRelayAnalyzeEnginePreference();
        }
        return;
      }

      const goSettingsBtn = ev.target.closest('[data-relay-go-settings]');
      if (goSettingsBtn) {
        closeShareModal();
        switchTab('settings');
        requestAnimationFrame(() => {
          qs('settings-hooks-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
        return;
      }

      const recheckBtn = ev.target.closest('[data-relay-recheck-engines]');
      if (recheckBtn) {
        const origText = recheckBtn.textContent;
        recheckBtn.disabled = true;
        recheckBtn.textContent = '检测中...';
        try {
          await Promise.all([loadStatus(), loadAssistantStatus(false)]);
          renderShareAnalyzeCard();
          const info = getRelayAgentReadiness();
          if (info.readiness === 'ready') {
            showToast(`已检测到本地 Agent：${info.selectedEngine?.name || '可用'}`, 'success');
          } else {
            showToast('已完成重新检测', 'info');
          }
        } finally {
          recheckBtn.disabled = false;
          recheckBtn.textContent = origText;
        }
      }
    });

    // Step 3: Org-tree recipient picker
    qs('share-selected-recipients-bar')?.addEventListener('click', (ev) => {
      const rmDept = ev.target.closest('[data-remove-dept]');
      if (rmDept) {
        state.shareModal.selectedDeptIds.delete(String(rmDept.dataset.removeDept || ''));
        renderModalRecipientTree();
        return;
      }
      const rmUser = ev.target.closest('[data-remove-user]');
      if (rmUser) {
        state.shareModal.selectedUserIds.delete(String(rmUser.dataset.removeUser || ''));
        renderModalRecipientTree();
        return;
      }
      if (ev.target.closest('[data-clear-recipients]')) {
        state.shareModal.selectedDeptIds.clear();
        state.shareModal.selectedUserIds.clear();
        renderModalRecipientTree();
      }
    });

    qs('share-recent-recipients-wrap')?.addEventListener('click', (ev) => {
      const chip = ev.target.closest('[data-pick-user]');
      if (!chip) return;
      const uid = String(chip.dataset.pickUser || '');
      if (!uid) return;
      if (state.shareModal.selectedUserIds.has(uid)) state.shareModal.selectedUserIds.delete(uid);
      else state.shareModal.selectedUserIds.add(uid);
      renderModalRecipientTree();
    });

    qs('share-recipient-filter')?.addEventListener('input', (ev) => {
      state.shareModal.recipientQuery = ev.target.value;
      renderModalRecipientTree();
    });

    qs('share-org-tree-toggle-all-btn')?.addEventListener('click', () => {
      const data = state.remote.colleagues || {};
      const users = Array.isArray(data.users) ? data.users : [];
      const depts = Array.isArray(data.departments) ? data.departments : [];
      const { roots, deptById } = buildColleaguesOrgTree(depts, users);
      const expandableIds = Array.from(deptById.keys());
      if (roots.some((r) => r.id === '__unassigned__')) {
        expandableIds.push('__unassigned__');
      }
      if (expandableIds.length === 0) return;
      state.shareModal.orgTreeInitDone = true;
      const allExpanded = state.shareModal.expandedDeptIds.size >= expandableIds.length;
      if (allExpanded) {
        state.shareModal.expandedDeptIds.clear();
      } else {
        for (const id of expandableIds) state.shareModal.expandedDeptIds.add(id);
      }
      renderModalRecipientTree();
    });

    qs('share-org-tree')?.addEventListener('click', (ev) => {
      const toggleBtn = ev.target.closest('[data-toggle-dept]');
      if (!toggleBtn) return;
      const deptId = String(toggleBtn.dataset.toggleDept || '');
      if (!deptId) return;
      state.shareModal.orgTreeInitDone = true;
      if (state.shareModal.expandedDeptIds.has(deptId)) {
        state.shareModal.expandedDeptIds.delete(deptId);
      } else {
        state.shareModal.expandedDeptIds.add(deptId);
      }
      renderModalRecipientTree();
    });

    qs('share-org-tree')?.addEventListener('change', (ev) => {
      const deptCb = ev.target.closest('[data-pick-dept-cb]');
      if (deptCb) {
        const did = String(deptCb.dataset.pickDeptCb || '');
        if (!did) return;
        if (deptCb.checked) state.shareModal.selectedDeptIds.add(did);
        else state.shareModal.selectedDeptIds.delete(did);
        renderModalRecipientTree();
        return;
      }
      const userCb = ev.target.closest('[data-pick-user-cb]');
      if (userCb) {
        const uid = String(userCb.dataset.pickUserCb || '');
        if (!uid) return;
        if (userCb.checked) state.shareModal.selectedUserIds.add(uid);
        else state.shareModal.selectedUserIds.delete(uid);
        renderModalRecipientTree();
      }
    });

    qs('share-existing-links-list')?.addEventListener('click', (ev) => {
      const copyBtn = ev.target.closest('[data-modal-copy-url]');
      if (copyBtn) return copyToClipboard(copyBtn.dataset.modalCopyUrl, '已复制分享链接');
      const revBtn = ev.target.closest('[data-modal-revoke-link]');
      if (revBtn) {
        const linkId = revBtn.dataset.modalRevokeLink;
        openConfirmModal({
          title: '确认撤销只读外链',
          desc: '确定要撤销这条只读分享外链吗？',
          warning: '撤销后该外链将立即失效，外部访问者无法继续查看。',
          confirmText: '确认撤销',
          confirmDanger: true,
          onConfirm: async () => {
            await apiFetch(`/api/local/remote/share-links?id=${encodeURIComponent(linkId)}`, {
              method: 'DELETE',
            });
            showToast('已撤销外链', 'success');
            loadExistingSessionLinks(state.shareModal.sessionId, state.shareModal.sessionIds);
            if (state.activeTab === 'relay') loadRelayTab();
          },
        });
      }
    });

    // Unified Confirmation Modal
    qs('confirm-modal-close-btn')?.addEventListener('click', closeConfirmModal);
    qs('confirm-modal-cancel-btn')?.addEventListener('click', closeConfirmModal);
    qs('confirm-modal-ok-btn')?.addEventListener('click', async () => {
      if (state.confirmModal.busy || typeof state.confirmModal.onConfirm !== 'function') {
        closeConfirmModal();
        return;
      }
      const okBtn = qs('confirm-modal-ok-btn');
      const cancelBtn = qs('confirm-modal-cancel-btn');
      const fn = state.confirmModal.onConfirm;
      state.confirmModal.busy = true;
      if (okBtn) okBtn.disabled = true;
      if (cancelBtn) cancelBtn.disabled = true;
      try {
        await fn();
        state.confirmModal.busy = false;
        closeConfirmModal();
      } catch (err) {
        state.confirmModal.busy = false;
        showToast(err?.message || '操作失败', 'error');
      } finally {
        state.confirmModal.busy = false;
        if (okBtn) okBtn.disabled = false;
        if (cancelBtn) cancelBtn.disabled = false;
      }
    });

    // Delete Modal
    qs('delete-modal-close-btn')?.addEventListener('click', closeDeleteModal);
    qs('delete-modal-cancel-btn')?.addEventListener('click', closeDeleteModal);
    qs('delete-modal-confirm-btn')?.addEventListener('click', () => confirmDeleteRemoteSessions());

    // Privacy Rules (inside Settings, auto-saves on change)
    qs('priv-rule-pick-dir-btn')?.addEventListener('click', async () => {
      const btn = qs('priv-rule-pick-dir-btn');
      if (btn) btn.disabled = true;
      try {
        const res = await apiFetch('/api/local/agents/pick-path', {
          method: 'POST',
          body: { kind: 'dir', title: '选择项目文件夹' },
        });
        if (res?.ok && !res?.cancelled && res?.path) {
          if (qs('priv-rule-path')) qs('priv-rule-path').value = res.path;
          const nameInput = qs('priv-rule-name');
          if (nameInput && !nameInput.value.trim()) {
            nameInput.value = basenameOfPath(res.path);
          }
        }
      } catch (err) {
        showToast(`选择文件夹失败: ${err.message}`, 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    qs('priv-add-rule-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const path = qs('priv-rule-path').value.trim();
      const name = qs('priv-rule-name').value.trim();
      const decision = qs('priv-rule-decision').value;
      if (!path) return;
      try {
        await apiFetch('/api/local/policy/project-rule', {
          method: 'POST',
          body: { path, project_name: name, decision },
        });
        qs('priv-rule-path').value = '';
        qs('priv-rule-name').value = '';
        showToast('项目规则已添加', 'success');
        refreshStatusAndPending();
      } catch (err) {
        showToast(`添加规则失败: ${err.message}`, 'error');
      }
    });

    qs('priv-rules-list')?.addEventListener('change', async (ev) => {
      const sel = ev.target.closest('.priv-rule-inline-select');
      if (!sel) return;
      try {
        await apiFetch('/api/local/policy/project-rule', {
          method: 'POST',
          body: {
            path: sel.dataset.path,
            project_key: sel.dataset.key,
            project_name: sel.dataset.name,
            decision: sel.value,
          },
        });
        showToast(`已更新为「${decisionLabel(sel.value)}」`, 'success');
        refreshStatusAndPending();
      } catch (err) {
        showToast(`更新规则失败: ${err.message}`, 'error');
      }
    });

    qs('priv-rules-list')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-del-rule-path]');
      if (!btn) return;
      const rulePath = btn.dataset.delRulePath;
      const ruleKey = btn.dataset.delRuleKey;
      openConfirmModal({
        title: '确认删除项目目录规则',
        desc: `确定要删除 ${rulePath || ruleKey || '该项目'} 的同步规则吗？`,
        warning: '删除后该项目的新会话将恢复按默认同步策略处理。',
        confirmText: '确认删除',
        confirmDanger: true,
        onConfirm: async () => {
          await apiFetch('/api/local/policy/project-rule', {
            method: 'DELETE',
            body: { path: rulePath, project_key: ruleKey },
          });
          showToast('项目规则已删除', 'success');
          refreshStatusAndPending();
        },
      });
    });

    qs('priv-save-terms-btn')?.addEventListener('click', async () => {
      try {
        await apiFetch('/api/local/policy', {
          method: 'PUT',
          body: {
            ...(state.policy || {}),
            custom_redact_terms: getDraftCustomTerms(),
          },
        });
        showToast('脱敏词库已保存', 'success');
        refreshStatusAndPending();
      } catch (err) {
        showToast(`保存词库失败: ${err.message}`, 'error');
      }
    });

    qs('priv-test-redact-btn')?.addEventListener('click', async () => {
      const text = qs('priv-redact-input').value;
      try {
        const res = await apiFetch('/api/local/redact/preview', {
          method: 'POST',
          body: { text, custom_terms: getDraftCustomTerms() },
        });
        qs('priv-redact-output').textContent = res.redacted_text ?? res.text ?? '';
      } catch (err) {
        showToast(`脱敏测试失败: ${err.message}`, 'error');
      }
    });

    qs('priv-default-allow-box')?.addEventListener('change', (ev) => {
      savePolicyPatch({ default_allow_project_box: ev.target.checked }, '弹窗默认选项已更新');
    });

    // Settings Tab (Clean Auth + Switch Connections + Scan/Config + Autostart)
    qs('set-server-url-input')?.addEventListener('input', () => {
      state.serverConfig.setDirty = true;
    });
    qs('set-server-url-input')?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        saveServerUrl({
          inputEl: qs('set-server-url-input'),
          hintEl: qs('set-server-url-hint'),
          saveBtn: qs('set-save-server-btn'),
        });
      }
    });
    qs('set-save-server-btn')?.addEventListener('click', () => {
      saveServerUrl({
        inputEl: qs('set-server-url-input'),
        hintEl: qs('set-server-url-hint'),
        saveBtn: qs('set-save-server-btn'),
      });
    });
    qs('set-reset-server-btn')?.addEventListener('click', () => {
      saveServerUrl({
        inputEl: qs('set-server-url-input'),
        hintEl: qs('set-server-url-hint'),
        saveBtn: qs('set-save-server-btn'),
        resetDefault: true,
      });
    });

    qs('set-browser-login-btn')?.addEventListener('click', () => {
      triggerBrowserLogin(
        qs('set-login-pending-banner'),
        qs('set-server-url-input')?.value?.trim() || ''
      );
    });

    qs('set-logout-btn')?.addEventListener('click', () => {
      openConfirmModal({
        title: '确认退出登录',
        desc: '确定要退出当前团队账号并清除本地授权凭证吗？',
        warning: '退出后将暂停云端会话同步与协作接力；配置的服务端地址与本地项目规则会保留，随时可重新登录或切换账号。',
        confirmText: '确认退出',
        confirmDanger: true,
        onConfirm: async () => {
          await apiFetch('/api/local/auth/logout', { method: 'POST', body: {} });
          resetRemoteViewsAfterServerSwitch();
          showToast('已退出登录，可重新授权或切换其他账号', 'success');
          await refreshStatusAndPending();
        },
      });
    });

    qs('set-scan-agents-btn')?.addEventListener('click', (ev) => {
      runAgentScan(true, ev.currentTarget);
    });

    qs('set-connect-new-agents-btn')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const pending = getPendingConnectTargets(state.status?.hook_targets);
      if (pending.length === 0) return;
      const targets = pending.map((item) => item.target);
      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '连接中...';
      try {
        await apiFetch('/api/local/hooks/install', {
          method: 'POST',
          body: { targets },
        });
        showToast(`已一键连接 ${targets.length} 款 AI 工具`, 'success');
        await refreshStatusAndPending();
        onAgentConnectionsChanged();
      } catch (err) {
        showToast(`一键连接失败: ${err.message}`, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = origText;
      }
    });

    qs('set-hooks-list')?.addEventListener('change', (ev) => {
      const sw = ev.target.closest('[data-set-hook-switch]');
      if (!sw) return;
      toggleHookTarget(sw.dataset.setHookSwitch, sw.checked, sw);
    });

    qs('set-hooks-list')?.addEventListener('click', (ev) => {
      const cfgBtn = ev.target.closest('[data-config-agent-path]');
      if (cfgBtn) {
        openAgentPathDrawer(cfgBtn.dataset.configAgentPath);
        return;
      }
      const resetBtn = ev.target.closest('[data-reset-agent-path]');
      if (resetBtn) {
        resetAgentPath(resetBtn.dataset.resetAgentPath);
      }
    });

    qs('set-autostart-toggle')?.addEventListener('change', (ev) => {
      toggleAutostart(ev.target.checked, ev.target);
    });
    qs('set-notifications-toggle')?.addEventListener('change', (ev) => {
      const enabled = Boolean(ev.target.checked);
      savePolicyPatch(
        { notifications_enabled: enabled },
        enabled ? '已开启系统桌面通知' : '已关闭系统桌面通知'
      );
    });

    qs('set-quit-app-btn')?.addEventListener('click', async () => {
      try {
        await apiFetch('/api/local/quit', { method: 'POST', body: {} }).catch(() => {});
      } finally {
        try {
          window.webkit?.messageHandlers?.agentFlow?.postMessage({ action: 'quitApp' });
        } catch {
          // ignore
        }
        try {
          window.close();
        } catch {
          // ignore
        }
      }
    });

    // Guided Onboarding Wizard & Overview Setup Banner
    qs('ov-setup-wizard-btn')?.addEventListener('click', openOnboardingModal);

    qs('ob-close-btn')?.addEventListener('click', () => closeOnboardingModal(true));
    qs('ob-edit-server-btn')?.addEventListener('click', () => {
      state.onboarding.showServerEdit = !state.onboarding.showServerEdit;
      syncOnboardingModalState();
      if (state.onboarding.showServerEdit) {
        qs('ob-server-url-input')?.focus();
      }
    });
    qs('ob-cancel-server-btn')?.addEventListener('click', () => {
      state.onboarding.showServerEdit = false;
      syncOnboardingModalState();
    });
    qs('ob-server-url-input')?.addEventListener('input', () => {
      state.serverConfig.obDirty = true;
    });
    qs('ob-server-url-input')?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        saveServerUrl({
          inputEl: qs('ob-server-url-input'),
          hintEl: qs('ob-server-url-hint'),
          saveBtn: qs('ob-save-server-btn'),
        });
      }
    });
    qs('ob-save-server-btn')?.addEventListener('click', () => {
      saveServerUrl({
        inputEl: qs('ob-server-url-input'),
        hintEl: qs('ob-server-url-hint'),
        saveBtn: qs('ob-save-server-btn'),
      });
    });
    qs('ob-reset-server-btn')?.addEventListener('click', () => {
      saveServerUrl({
        inputEl: qs('ob-server-url-input'),
        hintEl: qs('ob-server-url-hint'),
        saveBtn: qs('ob-save-server-btn'),
        resetDefault: true,
      });
    });
    qs('ob-browser-login-btn')?.addEventListener('click', () => {
      state.onboarding.showExchange = true;
      qs('ob-exchange-wrap')?.classList.remove('is-hidden');
      triggerBrowserLogin(
        qs('ob-login-pending-hint'),
        qs('ob-server-url-input')?.value?.trim() || ''
      );
    });
    qs('ob-toggle-exchange-btn')?.addEventListener('click', () => {
      state.onboarding.showExchange = !state.onboarding.showExchange;
      qs('ob-exchange-wrap')?.classList.toggle('is-hidden', !state.onboarding.showExchange);
      if (state.onboarding.showExchange) {
        qs('ob-exchange-code-input')?.focus();
      }
    });
    qs('ob-exchange-code-btn')?.addEventListener('click', submitOnboardingExchangeCode);
    qs('ob-exchange-code-input')?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        submitOnboardingExchangeCode();
      }
    });

    // Drawer & unified backdrop / Escape dismissal
    qs('drawer-close-btn')?.addEventListener('click', closeDrawer);
    [
      ['drawer-backdrop', closeDrawer],
      ['share-modal-backdrop', closeShareModal],
      ['delete-modal-backdrop', closeDeleteModal],
      ['template-save-modal-backdrop', closeTemplateSaveModal],
      ['confirm-modal-backdrop', closeConfirmModal],
      ['onboarding-backdrop', () => closeOnboardingModal(true)],
      ['engine-login-modal-backdrop', closeEngineLoginModal],
      ['engine-install-modal-backdrop', closeEngineInstallModal],
    ].forEach(([backdropId, closeFn]) => {
      const el = qs(backdropId);
      el?.addEventListener('click', (ev) => {
        if (ev.target === el) closeFn();
      });
    });

    window.addEventListener('beforeunload', () => {
      state.sseState.unloading = true;
    });

    qs('sse-reconnect-btn')?.addEventListener('click', () => {
      if (state.sseState.timer) {
        clearTimeout(state.sseState.timer);
        state.sseState.timer = null;
      }
      setSSEBannerVisible(false);
      connectSSE();
      refreshStatusAndPending();
    });

    document.addEventListener('keydown', (ev) => {
      if (ev.isComposing) return;
      if (ev.key === 'Escape') {
        if (closeTopmostOverlay()) {
          ev.preventDefault();
        }
        return;
      }
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && !ev.shiftKey) {
        if (hasAnyOpenOverlay()) return;
        const shortcutTabs = {
          '1': 'relay',
          '2': 'sessions',
          '3': 'overview',
          '4': 'assistant',
          '5': 'settings',
        };
        if (shortcutTabs[ev.key]) {
          ev.preventDefault();
          switchTab(shortcutTabs[ev.key]);
          return;
        }
        if (ev.key.toLowerCase() === 'k') {
          ev.preventDefault();
          if (state.activeTab === 'relay') {
            const el = qs('relay-search-input');
            el?.focus();
            el?.select?.();
          } else if (state.activeTab === 'sessions') {
            const el = qs('sessions-search-input');
            el?.focus();
            el?.select?.();
          } else if (state.activeTab === 'assistant' && state.assistant.subTab === 'chat') {
            qs('asst-chat-input')?.focus();
          } else {
            switchTab('sessions');
            requestAnimationFrame(() => {
              const el = qs('sessions-search-input');
              el?.focus();
              el?.select?.();
            });
          }
        }
      }
    });

    qs('set-check-update-btn')?.addEventListener('click', () => checkAppUpdate(true));
    qs('set-apply-update-btn')?.addEventListener('click', applyAppUpdate);
    qs('set-download-update-btn')?.addEventListener('click', async () => {
      const url = state.update.check?.download_url || '';
      await apiFetch('/api/local/update/open-download', { method: 'POST', body: { url } }).catch((err) => {
        showToast(err.message || '打开下载链接失败', 'error');
      });
    });

    bindAssistantEvents();
  }

  // =========================================================
  // App Version & In-App Updater
  // =========================================================
  async function checkAppUpdate(manual = false) {
    if (state.update.checking) return;
    state.update.checking = true;
    renderSettingsUpdateCard();
    try {
      const res = await apiFetch('/api/local/update/check');
      state.update.check = res.check || null;
      state.update.releaseNotes = res.release_notes || null;
      if (res.progress && res.progress.status && res.progress.status !== 'idle') {
        state.update.progress = res.progress;
        state.update.applying = Boolean(res.in_progress);
      }
      if (manual) {
        if (res.check?.has_update) {
          showToast(`发现新版本 v${res.check.remote_version}`, 'info');
        } else if (res.check?.remote_version) {
          showToast(`当前已是最新版本 v${res.check.current_version || res.check.remote_version}`, 'success');
        }
      }
    } catch (err) {
      if (manual) {
        showToast(`检查更新失败: ${err.message}`, 'error');
      }
    } finally {
      state.update.checking = false;
      renderSettingsUpdateCard();
    }
  }

  async function applyAppUpdate() {
    if (state.update.applying) return;
    state.update.applying = true;
    state.update.progress = { status: 'checking', percent: 0, message: '正在发起更新...' };
    renderSettingsUpdateCard();
    try {
      const res = await apiFetch('/api/local/update/apply', {
        method: 'POST',
        body: { force: false },
      });
      if (res.progress) {
        state.update.progress = res.progress;
      }
    } catch (err) {
      state.update.applying = false;
      state.update.progress = { status: 'error', error: err.message, message: err.message };
      showToast(`启动更新失败: ${err.message}`, 'error');
    } finally {
      renderSettingsUpdateCard();
    }
  }

  function handleAppUpdateProgress(p) {
    state.update.progress = p;
    const st = p?.status || '';
    if (st === 'restarting') {
      state.update.applying = false;
      showToast(p.message || '更新完成，正在重启应用...', 'success');
    } else if (st === 'manual_required') {
      state.update.applying = false;
      showToast(p.message || '已打开安装包，请拖拽完成安装', 'info');
    } else if (st === 'done') {
      state.update.applying = false;
      showToast(p.message || '当前已是最新版本', 'success');
    } else if (st === 'error') {
      state.update.applying = false;
      showToast(`更新失败: ${p.error || p.message || '未知错误'}`, 'error');
    } else {
      state.update.applying = true;
    }
    renderSettingsUpdateCard();
  }

  function renderSettingsUpdateCard() {
    const st = state.status || {};
    const chk = state.update.check;
    const prog = state.update.progress;

    const verEl = qs('set-app-version');
    if (verEl) {
      verEl.textContent = st.version ? `v${st.version}` : '-';
    }
    const platEl = qs('set-app-platform');
    if (platEl) {
      const platLabel = chk?.platform || [st.os, st.arch].filter(Boolean).join('/');
      platEl.textContent = platLabel || '-';
    }

    const navBadge = qs('nav-update-badge');
    if (navBadge) {
      navBadge.classList.toggle('is-hidden', !chk?.has_update);
    }

    const badge = qs('set-update-badge');
    const detail = qs('set-update-detail');
    const checkBtn = qs('set-check-update-btn');
    const applyBtn = qs('set-apply-update-btn');
    const dlBtn = qs('set-download-update-btn');

    if (checkBtn) {
      checkBtn.disabled = state.update.checking || state.update.applying;
      checkBtn.textContent = state.update.checking ? '检查中...' : '检查更新';
    }

    if (badge) {
      if (state.update.checking) {
        badge.textContent = '检查中';
        badge.className = 'badge badge-muted';
      } else if (chk?.has_update) {
        badge.textContent = `有新版本 v${chk.remote_version}`;
        badge.className = 'badge badge-warn';
      } else if (chk?.remote_version) {
        badge.textContent = '已是最新';
        badge.className = 'badge badge-success';
      } else {
        badge.textContent = '未检查';
        badge.className = 'badge badge-muted';
      }
    }

    if (detail) {
      if (chk?.has_update) {
        if (chk.update_mode === 'delta') {
          const hops = Number(chk.delta_hops || 1);
          const deltaBytes = Number(chk.delta_total_size || 0);
          const rawMB = deltaBytes / (1024 * 1024);
          const mb = deltaBytes > 0 ? (rawMB >= 0.1 ? rawMB.toFixed(1) : Math.max(0.01, rawMB).toFixed(2)) : '0.0';
          detail.textContent = `服务端最新版本：v${chk.remote_version}（增量更新 · ${hops} 跳差分 · ${mb} MB）`;
        } else {
          const sizeMB = chk.remote_size ? ` · ${(chk.remote_size / (1024 * 1024)).toFixed(1)} MB` : '';
          detail.textContent = `服务端最新版本：v${chk.remote_version}（${chk.filename || '-'}${sizeMB}）`;
        }
      } else if (chk?.remote_version) {
        detail.textContent = `当前 v${st.version || chk.current_version} 已与服务端版本 v${chk.remote_version} 同步`;
      } else {
        detail.textContent = '点击「检查更新」获取服务端最新发布版本';
      }
    }

    if (applyBtn) {
      const showApply = Boolean(chk?.has_update && chk?.can_auto_install);
      applyBtn.classList.toggle('is-hidden', !showApply);
      applyBtn.disabled = state.update.applying;
      applyBtn.textContent = state.update.applying ? '更新中...' : '立即更新并重启';
    }
    if (dlBtn) {
      dlBtn.classList.toggle('is-hidden', !chk?.has_update);
    }

    const rnLink = qs('set-release-notes-link');
    if (rnLink) {
      const serverBase = resolveSafeHttpUrl(st.server_url || st.default_server_url).replace(/\/+$/, '');
      rnLink.href = `${serverBase}/#release-notes`;
    }

    const notesBox = qs('set-update-notes-box');
    if (notesBox) {
      const rn = state.update.releaseNotes;
      const items = Array.isArray(rn?.highlights) ? rn.highlights : [];
      if (chk?.has_update && rn && (rn.summary || items.length > 0)) {
        const listHtml = items
          .slice(0, 5)
          .map((item) => `<li>${escapeHtml(item?.text || '')}</li>`)
          .join('');
        notesBox.innerHTML = `
          ${rn.summary ? `<div class="update-notes-summary">${escapeHtml(rn.tag || `v${chk.remote_version}`)} 更新内容：${escapeHtml(rn.summary)}</div>` : ''}
          ${listHtml ? `<ul class="update-notes-list">${listHtml}</ul>` : ''}
        `;
        notesBox.classList.remove('is-hidden');
      } else {
        notesBox.innerHTML = '';
        notesBox.classList.add('is-hidden');
      }
    }

    const progWrap = qs('set-update-progress-wrap');
    const progBar = qs('set-update-progress-bar');
    const progText = qs('set-update-progress-text');
    if (progWrap && progBar && progText) {
      const showProg = Boolean(prog && prog.status && prog.status !== 'idle');
      progWrap.classList.toggle('is-hidden', !showProg);
      if (showProg) {
        const pct = Math.max(0, Math.min(100, Number(prog.percent || 0)));
        progBar.style.width = `${pct}%`;
        progText.textContent = prog.error ? `失败：${prog.error}` : prog.message || prog.status;
      }
    }
  }

  // =========================================================
  // AI Assistant Tab (Local CLI + Built-in MCP + Reports)
  // =========================================================
  function renderMarkdown(raw) {
    const src = String(raw || '').replace(/\r\n/g, '\n');
    if (!src.trim()) return '';

    const codeBlocks = [];
    const withPlaceholders = src.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = codeBlocks.length;
      const safeLang = escapeHtml(lang || '');
      const safeCode = escapeHtml(code.replace(/\n$/, ''));
      codeBlocks.push(`<pre><code${safeLang ? ` data-lang="${safeLang}"` : ''}>${safeCode}</code></pre>`);
      return `\u0000CODEBLOCK_${idx}\u0000`;
    });

    const formatInline = (line) => {
      let s = escapeHtml(line);
      const inlineCodes = [];
      s = s.replace(/`([^`]+)`/g, (_, c) => {
        const i = inlineCodes.length;
        inlineCodes.push(`<code>${c}</code>`);
        return `\u0000INLINECODE_${i}\u0000`;
      });
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
      s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
      s = s.replace(/\u0000INLINECODE_(\d+)\u0000/g, (_, i) => inlineCodes[Number(i)] || '');
      return s;
    };

    const lines = withPlaceholders.split('\n');
    const html = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      const cbMatch = /^\u0000CODEBLOCK_(\d+)\u0000$/.exec(trimmed);
      if (cbMatch) {
        html.push(codeBlocks[Number(cbMatch[1])] || '');
        i += 1;
        continue;
      }
      if (!trimmed) {
        i += 1;
        continue;
      }
      if (/^---+$/.test(trimmed) || /^\*\*\*+$/.test(trimmed)) {
        html.push('<hr />');
        i += 1;
        continue;
      }
      const hMatch = /^(#{1,4})\s+(.*)$/.exec(trimmed);
      if (hMatch) {
        const lvl = hMatch[1].length;
        html.push(`<h${lvl}>${formatInline(hMatch[2])}</h${lvl}>`);
        i += 1;
        continue;
      }
      if (trimmed.startsWith('>')) {
        const quoteLines = [];
        while (i < lines.length && lines[i].trim().startsWith('>')) {
          quoteLines.push(formatInline(lines[i].trim().replace(/^>\s?/, '')));
          i += 1;
        }
        html.push(`<blockquote>${quoteLines.join('<br />')}</blockquote>`);
        continue;
      }
      if (trimmed.startsWith('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|/.test(lines[i + 1])) {
        const parseRow = (rowStr) =>
          rowStr
            .trim()
            .replace(/^\|/, '')
            .replace(/\|$/, '')
            .split('|')
            .map((cell) => formatInline(cell.trim()));
        const headers = parseRow(lines[i]);
        i += 2; // skip header + separator
        const rows = [];
        while (i < lines.length && lines[i].trim().includes('|')) {
          rows.push(parseRow(lines[i]));
          i += 1;
        }
        const ths = headers.map((h) => `<th>${h}</th>`).join('');
        const trs = rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('');
        html.push(`<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`);
        continue;
      }
      if (/^[-*+]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
          items.push(`<li>${formatInline(lines[i].trim().replace(/^[-*+]\s+/, ''))}</li>`);
          i += 1;
        }
        html.push(`<ul>${items.join('')}</ul>`);
        continue;
      }
      if (/^\d+\.\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          items.push(`<li>${formatInline(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>`);
          i += 1;
        }
        html.push(`<ol>${items.join('')}</ol>`);
        continue;
      }
      const para = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(#{1,4}\s+|[-*+]\s+|\d+\.\s+|>\s?|---+$|\*\*\*+$|\u0000CODEBLOCK_\d+\u0000$)/.test(lines[i].trim())
      ) {
        para.push(formatInline(lines[i]));
        i += 1;
      }
      html.push(`<p>${para.join('<br />')}</p>`);
    }
    return html.join('\n');
  }

  function updateAssistantNavBadge() {
    const badge = qs('nav-assistant-badge');
    if (!badge) return;
    const count = state.assistant.unreadReports || 0;
    badge.textContent = String(count);
    badge.classList.toggle('is-hidden', count <= 0);
  }

  async function loadAssistantTab() {
    if (!state.assistant.initialized) {
      state.assistant.initialized = true;
      await Promise.all([loadAssistantStatus(true), loadAssistantChats(), loadAssistantReports()]);
    } else {
      loadAssistantStatus(false);
    }
    switchAssistantSubTab(state.assistant.subTab);
  }

  function switchAssistantSubTab(subTab) {
    state.assistant.subTab = subTab === 'reports' ? 'reports' : 'chat';
    qs('tab-assistant')?.classList.toggle('asst-mode-chat', state.assistant.subTab === 'chat');
    document.querySelectorAll('[data-asst-subtab]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.asstSubtab === state.assistant.subTab);
    });
    qs('asst-pane-chat')?.classList.toggle('is-hidden', state.assistant.subTab !== 'chat');
    qs('asst-pane-reports')?.classList.toggle('is-hidden', state.assistant.subTab !== 'reports');
    if (state.assistant.subTab === 'reports') {
      state.assistant.unreadReports = 0;
      updateAssistantNavBadge();
      loadAssistantReports();
    }
  }

  async function loadAssistantStatus(checkMcp = false) {
    try {
      const url = checkMcp ? '/api/local/assistant/status?check_mcp=1' : '/api/local/assistant/status';
      const data = await apiFetch(url);
      state.assistant.engines = Array.isArray(data.engines) ? data.engines : [];
      if (checkMcp || !state.assistant.mcp) {
        state.assistant.mcp = data.mcp || null;
      }
      state.assistant.roleContext = data.role_context || null;
      state.assistant.config = data.config || {};
      state.assistant.templates = Array.isArray(data.templates) ? data.templates : [];
      state.assistant.defaultDailyPrompt = data.default_daily_prompt || '';
      state.assistant.defaultWeeklyPrompt = data.default_weekly_prompt || '';

      if (!state.assistant.selectedEngine || !state.assistant.userPickedEngine) {
        state.assistant.selectedEngine = pickPreferredAssistantEngine(
          state.assistant.engines,
          state.assistant.selectedEngine || data.config?.default_engine || ''
        );
      }
      if (data.config?.default_permission) {
        state.assistant.permissionMode = data.config.default_permission;
      }
      renderAssistantHeader();
      renderAssistantEngineSelectors();
      renderAssistantTemplates();
      renderAssistantScheduleForm();
      if (isShareModalOpen()) {
        renderShareAnalyzeCard();
      }
    } catch (err) {
      showToast(`加载 AI 助手状态失败: ${err.message}`, 'error');
    }
  }

  function renderAssistantHeader() {
    const rc = state.assistant.roleContext;
    const scopeBadge = qs('asst-scope-badge');
    if (scopeBadge) {
      scopeBadge.textContent = rc?.scope_label || '未登录';
      scopeBadge.className = rc?.is_admin ? 'badge badge-info' : 'badge badge-muted';
    }

    const mcp = state.assistant.mcp;
    const mcpBadge = qs('asst-mcp-badge');
    const mcpMeta = qs('asst-mcp-endpoint-meta');
    const goLoginBtn = qs('asst-go-login-btn');
    if (mcpBadge) {
      if (!mcp || !mcp.configured) {
        mcpBadge.textContent = 'MCP 未配置';
        mcpBadge.className = 'badge badge-muted';
      } else if (mcp.connected) {
        mcpBadge.textContent = `MCP 已连通 (${mcp.tool_count || 0} 工具)`;
        mcpBadge.className = 'badge badge-success';
      } else if (mcp.error) {
        mcpBadge.textContent = 'MCP 连接异常';
        mcpBadge.className = 'badge badge-danger';
        mcpBadge.title = mcp.error;
      } else {
        mcpBadge.textContent = 'MCP 就绪';
        mcpBadge.className = 'badge badge-info';
      }
    }
    if (mcpMeta) {
      mcpMeta.textContent = mcp?.endpoint ? `内置 MCP: ${mcp.endpoint}` : '请先登录团队账号以启用 MCP';
    }
    if (goLoginBtn) {
      goLoginBtn.classList.toggle('is-hidden', Boolean(mcp && mcp.configured));
    }

    const scopeBanner = qs('asst-report-scope-banner');
    if (scopeBanner && rc) {
      if (rc.is_admin) {
        scopeBanner.innerHTML = `<strong>管理员融合模式：</strong>当前身份为 <code>${escapeHtml(rc.role)}</code>（${escapeHtml(rc.scope_label)}）。生成日/周报时将自动合并为一份文档：包含「一、个人工作进展」与「二、团队/部门整体进展」。`;
      } else {
        scopeBanner.innerHTML = `<strong>个人汇报模式：</strong>当前可见范围为 ${escapeHtml(rc.scope_label)}，日/周报将自动通过 MCP 汇总您的个人工作动态。`;
      }
    }
  }

  function pickPreferredAssistantEngine(engines, preferredId = '') {
    const list = Array.isArray(engines) ? engines : [];
    const pref = String(preferredId || '').trim();
    if (pref) {
      const exact = list.find((e) => e.id === pref);
      if (exact && exact.available) return exact.id;
    }
    const connected = list.find((e) => e.available && e.hook_installed);
    if (connected) return connected.id;
    const anyAvail = list.find((e) => e.available);
    if (anyAvail) return anyAvail.id;
    if (pref && list.some((e) => e.id === pref)) return pref;
    return list[0]?.id || '';
  }

  function renderAssistantEngineSelectors() {
    const engines = state.assistant.engines || [];
    const defaultEng = getSelectedAssistantEngine();
    const buildOptions = (selectedVal, allowEmptyAuto = false) => {
      const opts = [];
      if (allowEmptyAuto) {
        opts.push(`<option value="">跟随默认引擎${defaultEng ? `（${escapeHtml(defaultEng.name)}）` : ''}</option>`);
      }
      for (const eng of engines) {
        const statusTag = eng.available
          ? eng.hook_installed
            ? '✓ 已连接'
            : '✓ 可用'
          : '未安装';
        const sel = eng.id === selectedVal ? ' selected' : '';
        opts.push(`<option value="${escapeHtml(eng.id)}"${sel}>${escapeHtml(eng.name)} (${escapeHtml(eng.command)} · ${statusTag})</option>`);
      }
      return opts.join('');
    };

    const chatSelect = qs('asst-engine-select');
    if (chatSelect) {
      chatSelect.innerHTML = buildOptions(state.assistant.selectedEngine, false);
    }
    const dailySelect = qs('asst-daily-engine');
    if (dailySelect) {
      dailySelect.innerHTML = buildOptions(state.assistant.config?.daily_report?.engine || '', true);
    }
    const weeklySelect = qs('asst-weekly-engine');
    if (weeklySelect) {
      weeklySelect.innerHTML = buildOptions(state.assistant.config?.weekly_report?.engine || '', true);
    }

    document.querySelectorAll('[data-asst-perm]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.asstPerm === state.assistant.permissionMode);
    });

    const banner = qs('asst-engine-hint-banner');
    const cur = getSelectedAssistantEngine();
    const toolbarLoginBtn = qs('asst-engine-login-btn');
    if (toolbarLoginBtn) {
      toolbarLoginBtn.classList.toggle('is-hidden', !(cur && cur.available));
      if (cur && cur.available) {
        toolbarLoginBtn.title = `打开本地终端登录 ${cur.name} (${cur.login_cmd || cur.command})`;
      }
    }
    if (banner) {
      const anyAvail = engines.some((e) => e.available);
      if (!anyAvail) {
        const targetId = escapeHtml(cur?.id || engines[0]?.id || '');
        banner.innerHTML = `<div class="asst-hint-banner-row"><span>未检测到可用的本地 AI CLI（claude / codex / agy / cursor-agent / codebuddy），请先安装至少一个本地工具。</span><button type="button" class="btn btn-primary btn-xs" data-open-engine-install="${targetId}">查看安装引导</button></div>`;
        banner.classList.remove('is-hidden');
      } else if (cur && !cur.available) {
        banner.innerHTML = `<div class="asst-hint-banner-row"><span>当前选择的 <strong>${escapeHtml(cur.name)}</strong> 未在本地检测到 <code>${escapeHtml(cur.command)}</code>。</span><button type="button" class="btn btn-primary btn-xs" data-open-engine-install="${escapeHtml(cur.id)}">查看安装引导</button></div>`;
        banner.classList.remove('is-hidden');
      } else {
        banner.classList.add('is-hidden');
      }
    }
  }

  function getSelectedAssistantEngine(engineIdOverride = '') {
    const engines = state.assistant.engines || [];
    const targetId = String(engineIdOverride || state.assistant.selectedEngine || qs('asst-engine-select')?.value || '').trim();
    if (targetId) {
      const found = engines.find((e) => e.id === targetId);
      if (found) return found;
    }
    return engines[0] || null;
  }

  function openEngineInstallModal(engineOrId, pendingAction = null) {
    const engines = state.assistant.engines || [];
    const requestedId =
      typeof engineOrId === 'object' && engineOrId !== null ? engineOrId.id : String(engineOrId || '').trim();
    let target = engines.find((e) => e.id === requestedId) || null;
    if (!target && typeof engineOrId === 'object' && engineOrId !== null && engineOrId.id) {
      target = engineOrId;
    }
    if (!target) {
      target = engines.find((e) => !e.available) || engines[0] || null;
    }
    state.assistant.installModal = {
      open: true,
      activeEngineId: target?.id || '',
      pendingAction,
      checking: false,
      recheckNotice: '',
    };
    renderEngineInstallModal();
    const backdrop = qs('engine-install-modal-backdrop');
    if (backdrop) {
      backdrop.classList.remove('is-hidden');
      backdrop.setAttribute('aria-hidden', 'false');
    }
  }

  function closeEngineInstallModal() {
    state.assistant.installModal.open = false;
    state.assistant.installModal.pendingAction = null;
    state.assistant.installModal.recheckNotice = '';
    const backdrop = qs('engine-install-modal-backdrop');
    if (backdrop) {
      backdrop.classList.add('is-hidden');
      backdrop.setAttribute('aria-hidden', 'true');
    }
  }

  function renderEngineInstallModal() {
    const modal = state.assistant.installModal;
    const engines = state.assistant.engines || [];
    const cur =
      engines.find((e) => e.id === modal.activeEngineId) ||
      (modal.pendingAction?.engineInfo && modal.pendingAction.engineInfo.id === modal.activeEngineId
        ? modal.pendingAction.engineInfo
        : null) ||
      engines[0] ||
      null;
    if (cur && cur.id !== modal.activeEngineId) {
      modal.activeEngineId = cur.id;
    }

    const titleEl = qs('engine-install-modal-title');
    const subEl = qs('engine-install-modal-subtitle');
    if (titleEl) {
      titleEl.textContent = cur ? `${cur.name} 未安装，按以下指引安装后即可使用` : '需要安装本地 AI 工具';
    }
    if (subEl) {
      subEl.textContent =
        modal.pendingAction?.action === 'report'
          ? '安装并登录完成后点击「重新检测」，将自动继续生成日/周报；也可直接切换为本机已安装工具。'
          : modal.pendingAction?.action === 'chat'
            ? '您的提问已保留在输入框，安装完成并点击「重新检测」后将自动发送；也可直接切换为本机已安装工具。'
            : modal.pendingAction?.action === 'relay_analyze_preview' ||
                modal.pendingAction?.action === 'relay_auto_artifacts' ||
                modal.pendingAction?.action === 'relay_auto_artifacts_connect'
              ? '安装并登录本地 Agent CLI 后点击「重新检测」，即可智能识别本轮移交产物；也可直接切换为本机已安装工具。'
              : 'AI 助手直接调用您本机安装的 AI CLI 工具与内置 AgentFlow MCP 协作。';
    }

    const tabsEl = qs('engine-install-tabs');
    if (tabsEl) {
      tabsEl.innerHTML = engines
        .map((eng) => {
          const activeCls = eng.id === cur?.id ? ' is-active' : '';
          const mark = eng.available ? '✓' : '未安装';
          return `<button type="button" class="engine-install-tab${activeCls}" data-install-engine-tab="${escapeHtml(eng.id)}">${escapeHtml(eng.name)} <span class="muted-meta">${mark}</span></button>`;
        })
        .join('');
    }

    const statusEl = qs('engine-install-status-box');
    if (statusEl) {
      if (!cur) {
        statusEl.className = 'engine-install-status-box';
        statusEl.textContent = '暂未检测到支持的本地引擎元数据，请点击下方重新检测。';
      } else if (cur.available) {
        statusEl.className = 'engine-install-status-box is-ready';
        statusEl.innerHTML = `<strong>✓ 已检测到 ${escapeHtml(cur.name)}</strong>（命令 <code>${escapeHtml(cur.command)}</code>${cur.binary_path ? ` · 路径 <code>${escapeHtml(cur.binary_path)}</code>` : ''}），可直接用于 AI 助手对话与报告生成。`;
      } else {
        statusEl.className = 'engine-install-status-box';
        statusEl.innerHTML = `未在本机 PATH 或常用安装目录检测到 <strong>${escapeHtml(cur.name)}</strong> 的命令 <code>${escapeHtml(cur.command)}</code>。请按下方步骤安装并完成登录授权。`;
      }
    }

    const cmdWrap = qs('engine-install-cmd-wrap');
    const cmdCode = qs('engine-install-cmd-code');
    const cmdText = String(cur?.install_cmd || '').trim();
    if (cmdWrap && cmdCode) {
      if (cmdText) {
        cmdCode.textContent = cmdText;
        cmdWrap.classList.remove('is-hidden');
      } else {
        cmdCode.textContent = '';
        cmdWrap.classList.add('is-hidden');
      }
    }

    const stepsList = qs('engine-install-steps-list');
    const docLink = qs('engine-install-doc-link');
    const steps = Array.isArray(cur?.install_steps) && cur.install_steps.length > 0
      ? cur.install_steps
      : cur?.install_hint
        ? [`参考安装指引：${cur.install_hint}`, '完成后回到本页面点击「重新检测本地引擎」']
        : ['请先安装对应 CLI 工具并添加到 PATH，再点击「重新检测本地引擎」'];
    if (stepsList) {
      stepsList.innerHTML = steps.map((s) => `<li>${escapeHtml(s)}</li>`).join('');
    }
    if (docLink) {
      if (cur?.install_url) {
        docLink.href = cur.install_url;
        docLink.classList.remove('is-hidden');
      } else {
        docLink.href = '#';
        docLink.classList.add('is-hidden');
      }
    }

    const switchWrap = qs('engine-install-switch-wrap');
    const switchList = qs('engine-install-switch-list');
    const availableOthers = engines.filter((e) => e.available);
    if (switchWrap && switchList) {
      if (availableOthers.length > 0) {
        const suffix =
          modal.pendingAction?.action === 'report'
            ? '并生成报告'
            : modal.pendingAction?.action === 'chat'
              ? '并发送'
              : modal.pendingAction?.action === 'relay_analyze_preview'
                ? '并识别产物'
                : modal.pendingAction?.action === 'relay_auto_artifacts'
                  ? '并分析产物'
                  : modal.pendingAction?.action === 'relay_auto_artifacts_connect'
                    ? '用于流转分析'
                    : '';
        switchList.innerHTML = availableOthers
          .map(
            (e) =>
              `<button type="button" class="btn btn-secondary btn-xs" data-switch-available-engine="${escapeHtml(e.id)}">改用 ${escapeHtml(e.name)} (${escapeHtml(e.command)})${suffix ? ` ${suffix}` : ''}</button>`
          )
          .join('');
        switchWrap.classList.remove('is-hidden');
      } else {
        switchList.innerHTML = '';
        switchWrap.classList.add('is-hidden');
      }
    }

    const recheckHint = qs('engine-install-recheck-hint');
    if (recheckHint) {
      if (modal.recheckNotice) {
        recheckHint.textContent = modal.recheckNotice;
        recheckHint.classList.remove('is-hidden');
      } else {
        recheckHint.textContent = '';
        recheckHint.classList.add('is-hidden');
      }
    }

    const loginBtn = qs('engine-install-login-btn');
    if (loginBtn) {
      loginBtn.classList.toggle('is-hidden', !(cur && cur.available));
    }

    const recheckBtn = qs('engine-install-recheck-btn');
    if (recheckBtn) {
      recheckBtn.disabled = Boolean(modal.checking);
      recheckBtn.textContent = modal.checking ? '检测中...' : '重新检测本地引擎';
    }
  }

  function looksLikeEngineAuthError(text) {
    const low = String(text || '').toLowerCase();
    if (!low.trim()) return false;
    const patterns = [
      'not logged in',
      'please log in',
      'please login',
      'please sign in',
      'must be logged in',
      'login required',
      'authentication required',
      'not authenticated',
      'unauthenticated',
      'please run /login',
      'run /login',
      'claude auth login',
      'codex login',
      'cursor-agent login',
      'agy login',
      'invalid api key',
      'invalid_api_key',
      'missing api key',
      'oauth token has expired',
      'token has expired',
      'token expired',
      '401 unauthorized',
      '请先登录',
      '未登录',
      '需要登录',
      '登录已过期',
      '登录失效',
      '重新登录',
      '授权已过期',
      '请完成登录',
    ];
    return patterns.some((p) => low.includes(p));
  }

  function openEngineLoginModal(engineOrId, opts = {}) {
    const engines = state.assistant.engines || [];
    const requestedId =
      typeof engineOrId === 'object' && engineOrId !== null
        ? engineOrId.id
        : String(engineOrId || state.assistant.selectedEngine || '').trim();
    let target = engines.find((e) => e.id === requestedId) || null;
    if (!target && typeof engineOrId === 'object' && engineOrId !== null && engineOrId.id) {
      target = engineOrId;
    }
    if (!target) {
      target = getSelectedAssistantEngine() || engines[0] || null;
    }
    if (target && !target.available) {
      openEngineInstallModal(target, opts.pendingAction || null);
      return;
    }

    state.assistant.loginModal = {
      open: true,
      engineId: target?.id || requestedId || '',
      errorDetail: String(opts.errorDetail || '').trim(),
      pendingAction: opts.pendingAction || null,
      launching: false,
      terminalHint: '',
    };
    renderEngineLoginModal();
    const backdrop = qs('engine-login-modal-backdrop');
    if (backdrop) {
      backdrop.classList.remove('is-hidden');
      backdrop.setAttribute('aria-hidden', 'false');
    }
  }

  function closeEngineLoginModal() {
    state.assistant.loginModal.open = false;
    state.assistant.loginModal.pendingAction = null;
    state.assistant.loginModal.errorDetail = '';
    state.assistant.loginModal.terminalHint = '';
    const backdrop = qs('engine-login-modal-backdrop');
    if (backdrop) {
      backdrop.classList.add('is-hidden');
      backdrop.setAttribute('aria-hidden', 'true');
    }
  }

  function renderEngineLoginModal() {
    const modal = state.assistant.loginModal;
    const engines = state.assistant.engines || [];
    const cur = engines.find((e) => e.id === modal.engineId) || getSelectedAssistantEngine() || engines[0] || null;
    if (cur && cur.id !== modal.engineId) {
      modal.engineId = cur.id;
    }

    const titleEl = qs('engine-login-modal-title');
    const subEl = qs('engine-login-modal-subtitle');
    const heroTitle = qs('engine-login-hero-title');
    const heroDesc = qs('engine-login-hero-desc');
    if (titleEl) {
      titleEl.textContent = cur ? `需要登录 ${cur.name}` : '需要登录本地 AI 工具';
    }
    if (subEl) {
      subEl.textContent = modal.pendingAction?.action
        ? '在本地终端完成账号登录授权后，点击「已完成登录，立即重试」即可自动继续之前的操作。'
        : '点击下方按钮直接打开本地终端运行登录命令，完成账号授权即可正常对话与生成报告。';
    }
    if (heroTitle) {
      heroTitle.textContent = cur ? `一键打开终端登录 ${cur.name}` : '打开本机终端完成登录';
    }
    if (heroDesc) {
      heroDesc.textContent = cur?.login_cmd
        ? `将自动打开终端窗口并运行 ${cur.login_cmd}`
        : 'AgentFlow 将自动打开终端引导登录流程。';
    }

    const errBox = qs('engine-login-error-box');
    if (errBox) {
      if (modal.errorDetail) {
        errBox.textContent = `引擎返回提示：${modal.errorDetail}`;
        errBox.classList.remove('is-hidden');
      } else {
        errBox.textContent = '';
        errBox.classList.add('is-hidden');
      }
    }

    const hintEl = qs('engine-login-terminal-hint');
    if (hintEl) {
      if (modal.terminalHint) {
        hintEl.textContent = modal.terminalHint;
        hintEl.classList.remove('is-hidden');
      } else {
        hintEl.textContent = '';
        hintEl.classList.add('is-hidden');
      }
    }

    const openTermBtn = qs('engine-login-open-terminal-btn');
    if (openTermBtn) {
      openTermBtn.disabled = Boolean(modal.launching || !cur?.available);
      openTermBtn.textContent = modal.launching ? '正在打开终端...' : '打开本地终端登录';
    }

    const cmdWrap = qs('engine-login-cmd-wrap');
    const cmdCode = qs('engine-login-cmd-code');
    const loginCmd = String(cur?.login_cmd || cur?.command || '').trim();
    if (cmdWrap && cmdCode) {
      if (loginCmd) {
        cmdCode.textContent = loginCmd;
        cmdWrap.classList.remove('is-hidden');
      } else {
        cmdCode.textContent = '';
        cmdWrap.classList.add('is-hidden');
      }
    }

    const stepsList = qs('engine-login-steps-list');
    const steps = Array.isArray(cur?.login_steps) && cur.login_steps.length > 0
      ? cur.login_steps
      : [
          `点击上方「打开本地终端登录」（或手动在终端运行 ${loginCmd || '对应登录命令'}）`,
          '按终端及浏览器提示完成账号授权或密钥配置',
          '回到 AgentFlow 点击「已完成登录，立即重试」',
        ];
    if (stepsList) {
      stepsList.innerHTML = steps.map((s) => `<li>${escapeHtml(s)}</li>`).join('');
    }

    const switchWrap = qs('engine-login-switch-wrap');
    const switchList = qs('engine-login-switch-list');
    const others = engines.filter((e) => e.available && e.id !== cur?.id);
    if (switchWrap && switchList) {
      if (others.length > 0) {
        const suffix =
          modal.pendingAction?.action === 'report'
            ? '并生成报告'
            : modal.pendingAction?.action === 'chat'
              ? '并发送'
              : modal.pendingAction?.action === 'relay_analyze_preview'
                ? '并重试识别'
                : modal.pendingAction?.action === 'relay_auto_artifacts'
                  ? '并重试分析'
                  : '';
        switchList.innerHTML = others
          .map(
            (e) =>
              `<button type="button" class="btn btn-secondary btn-xs" data-login-switch-engine="${escapeHtml(e.id)}">改用 ${escapeHtml(e.name)} (${escapeHtml(e.command)})${suffix ? ` ${suffix}` : ''}</button>`
          )
          .join('');
        switchWrap.classList.remove('is-hidden');
      } else {
        switchList.innerHTML = '';
        switchWrap.classList.add('is-hidden');
      }
    }

    const retryBtn = qs('engine-login-retry-btn');
    if (retryBtn) {
      retryBtn.classList.toggle('is-hidden', !modal.pendingAction);
    }
  }

  async function launchEngineTerminalLogin(engineId, { fromModal = false } = {}) {
    const targetId = String(engineId || state.assistant.loginModal.engineId || state.assistant.selectedEngine || '').trim();
    if (!targetId) {
      showToast('请先选择本地 AI 引擎', 'error');
      return;
    }
    if (fromModal) {
      state.assistant.loginModal.launching = true;
      state.assistant.loginModal.terminalHint = '';
      renderEngineLoginModal();
    }
    try {
      const res = await apiFetch('/api/local/assistant/engine/login', {
        method: 'POST',
        body: { engine: targetId },
      });
      showToast(res.message || '已打开本地终端引导登录', 'success');
      if (fromModal || state.assistant.loginModal.open) {
        state.assistant.loginModal.terminalHint = `已在 ${res.terminal || '本地终端'} 中启动「${res.login_cmd || targetId}」。请在弹出的终端窗口完成登录，再点击下方「已完成登录，立即重试」。`;
      }
    } catch (err) {
      if (err?.data?.code === 'engine_not_installed') {
        const pending = state.assistant.loginModal.pendingAction;
        if (state.assistant.loginModal.open) closeEngineLoginModal();
        openEngineInstallModal(err.data.engine || targetId, pending);
        return;
      }
      showToast(err.message || '打开终端失败', 'error');
      if (fromModal || state.assistant.loginModal.open) {
        state.assistant.loginModal.terminalHint = `自动打开终端失败：${err.message || '未知错误'}。请点击下方「复制登录命令」在您的终端中手动运行。`;
      }
    } finally {
      if (fromModal || state.assistant.loginModal.open) {
        state.assistant.loginModal.launching = false;
        renderEngineLoginModal();
      }
    }
  }

  async function resumePendingActionAfterEngineReady(pendingAction) {
    if (!pendingAction) return;
    if (pendingAction.action === 'chat') {
      await sendAssistantMessage(pendingAction.overridePrompt || pendingAction.prompt || '');
    } else if (pendingAction.action === 'report') {
      await triggerReportGenerate(pendingAction.reportKind || 'daily');
    } else if (pendingAction.action === 'relay_analyze_preview') {
      if (state.assistant.selectedEngine) {
        state.shareModal.analyzeEngine = state.assistant.selectedEngine;
        persistRelayAnalyzeEnginePreference();
      }
      renderShareAnalyzeCard();
      if (isShareModalOpen()) {
        await startRelayAnalyzePreview();
      }
    } else if (pendingAction.action === 'relay_auto_artifacts_connect') {
      if (state.assistant.selectedEngine) {
        state.shareModal.analyzeEngine = state.assistant.selectedEngine;
        persistRelayAnalyzeEnginePreference();
      }
      renderShareAnalyzeCard();
      showToast('本地 Agent 已就绪，可点击「智能识别本轮产物」进行只读分析', 'success');
    }
  }

  function renderAssistantTemplates() {
    const list = state.assistant.templates || [];
    const cardsEl = qs('asst-template-cards');
    const stripEl = qs('asst-quick-templates');
    if (cardsEl) {
      cardsEl.innerHTML = list
        .map((t) => {
          const delBtn = !t.builtin
            ? `<button type="button" class="prompt-card-del" data-del-tpl="${escapeHtml(t.id)}" title="删除模板">×</button>`
            : '';
          return `
            <div class="prompt-card" data-use-tpl="${escapeHtml(t.id)}">
              ${delBtn}
              <div class="prompt-card-title">${escapeHtml(t.name)}</div>
              <div class="prompt-card-desc">${escapeHtml(t.description || t.prompt.slice(0, 60))}</div>
            </div>`;
        })
        .join('');
    }
    if (stripEl) {
      stripEl.innerHTML = list
        .map((t) => `<button type="button" class="quick-tpl-pill" data-insert-tpl="${escapeHtml(t.id)}">${escapeHtml(t.name)}</button>`)
        .join('');
    }
  }

  function renderAssistantScheduleForm() {
    const cfg = state.assistant.config || {};
    const daily = cfg.daily_report || {};
    const weekly = cfg.weekly_report || {};
    if (qs('asst-daily-enabled')) qs('asst-daily-enabled').checked = Boolean(daily.enabled);
    if (qs('asst-daily-time')) qs('asst-daily-time').value = daily.time || '18:00';
    if (qs('asst-daily-workdays')) qs('asst-daily-workdays').checked = daily.workdays_only !== false;
    if (qs('asst-daily-prompt')) {
      qs('asst-daily-prompt').value = daily.prompt || '';
      qs('asst-daily-prompt').placeholder = state.assistant.defaultDailyPrompt || '';
    }
    if (qs('asst-daily-status')) {
      qs('asst-daily-status').textContent = daily.last_run_period
        ? `上次：${daily.last_run_period} (${daily.last_status || '-'})`
        : '尚未定时生成';
    }

    if (qs('asst-weekly-enabled')) qs('asst-weekly-enabled').checked = Boolean(weekly.enabled);
    if (qs('asst-weekly-weekday')) qs('asst-weekly-weekday').value = String(weekly.weekday ?? 5);
    if (qs('asst-weekly-time')) qs('asst-weekly-time').value = weekly.time || '17:30';
    if (qs('asst-weekly-prompt')) {
      qs('asst-weekly-prompt').value = weekly.prompt || '';
      qs('asst-weekly-prompt').placeholder = state.assistant.defaultWeeklyPrompt || '';
    }
    if (qs('asst-weekly-status')) {
      qs('asst-weekly-status').textContent = weekly.last_run_period
        ? `上次：${weekly.last_run_period} (${weekly.last_status || '-'})`
        : '尚未定时生成';
    }
  }

  async function loadAssistantChats() {
    try {
      const data = await apiFetch('/api/local/assistant/chats');
      state.assistant.chats = Array.isArray(data.chats) ? data.chats : [];
      renderAssistantChatList();
      if (!state.assistant.activeChat && state.assistant.chats.length > 0) {
        await openAssistantChat(state.assistant.chats[0].id);
      } else {
        renderAssistantChatMessages();
      }
    } catch {
      // ignore
    }
  }

  function renderAssistantChatList() {
    const el = qs('asst-chat-list');
    if (!el) return;
    const chats = state.assistant.chats || [];
    if (chats.length === 0) {
      el.innerHTML = `<div class="muted-meta" style="padding:10px;">暂无历史对话，直接在右侧提问即可开始。</div>`;
      return;
    }
    const activeId = state.assistant.activeChat?.id || '';
    el.innerHTML = chats
      .map((c) => {
        const activeCls = c.id === activeId ? ' is-active' : '';
        return `
          <div class="chat-list-item${activeCls}" data-open-chat="${escapeHtml(c.id)}">
            <div class="chat-list-item-main">
              <div class="chat-list-title">${escapeHtml(c.title || '新对话')}</div>
              <div class="chat-list-meta">${escapeHtml(c.engine || '-')} · ${c.message_count || 0} 条</div>
            </div>
            <button type="button" class="chat-list-del" data-del-chat="${escapeHtml(c.id)}" title="删除对话">×</button>
          </div>`;
      })
      .join('');
  }

  async function openAssistantChat(id) {
    try {
      const data = await apiFetch(`/api/local/assistant/chats/detail?id=${encodeURIComponent(id)}`);
      state.assistant.activeChat = data.chat || null;
      state.assistant.autoScroll = true;
      if (data.chat?.engine) {
        state.assistant.selectedEngine = data.chat.engine;
      }
      if (data.chat?.permission_mode) {
        state.assistant.permissionMode = data.chat.permission_mode;
      }
      renderAssistantEngineSelectors();
      renderAssistantChatList();
      renderAssistantChatMessages({ forceScroll: true });
    } catch (err) {
      showToast(`打开对话失败: ${err.message}`, 'error');
    }
  }

  function startNewAssistantChat() {
    state.assistant.activeChat = null;
    state.assistant.autoScroll = true;
    renderAssistantChatList();
    renderAssistantChatMessages({ forceScroll: true });
    qs('asst-chat-input')?.focus();
  }

  function renderAssistantChatMessages(opts = {}) {
    const chat = state.assistant.activeChat;
    const titleEl = qs('asst-active-chat-title');
    const metaEl = qs('asst-active-chat-meta');
    const emptyEl = qs('asst-empty-prompts');
    const msgsEl = qs('asst-chat-messages');
    const scrollEl = qs('asst-chat-scroll');
    if (!msgsEl || !emptyEl) return;

    const msgs = chat?.messages || [];
    if (titleEl) titleEl.textContent = chat?.title || '新对话';
    if (metaEl) {
      metaEl.textContent = chat ? `${chat.engine || ''} · ${chat.permission_mode === 'full' ? '允许执行/编辑' : '只读 + MCP'}` : '';
    }

    const isEmpty = msgs.length === 0;
    emptyEl.classList.toggle('is-hidden', !isEmpty);
    msgsEl.classList.toggle('is-hidden', isEmpty);
    if (isEmpty) {
      msgsEl.innerHTML = '';
      return;
    }

    const busy = Boolean(state.assistant.streamingRunId);
    msgsEl.innerHTML = msgs
      .map((m, idx) => {
        const isUser = m.role === 'user';
        const roleLabel = isUser ? '我' : `助手 (${escapeHtml(m.engine || chat?.engine || '-')})`;
        const dur = m.duration_ms ? ` · ${(m.duration_ms / 1000).toFixed(1)}s` : '';
        const statusTag = m.status === 'streaming' ? ' · 生成中...' : m.status === 'aborted' ? ' · 已停止' : '';
        const toolsHtml =
          !isUser && Array.isArray(m.tool_calls) && m.tool_calls.length > 0
            ? `<div class="tool-call-list">${m.tool_calls
                .map((tc) => {
                  const cls = tc.status === 'running' ? ' is-running' : tc.status === 'error' ? ' is-error' : '';
                  const prefix = tc.server ? `${tc.server}/` : '';
                  return `<span class="tool-chip${cls}">${escapeHtml(prefix + tc.name)} (${escapeHtml(tc.status)})</span>`;
                })
                .join('')}</div>`
            : '';

        let bodyHtml = '';
        let hasPrevUser = false;
        if (!isUser) {
          for (let k = idx - 1; k >= 0; k -= 1) {
            if (msgs[k]?.role === 'user' && String(msgs[k]?.content || '').trim()) {
              hasPrevUser = true;
              break;
            }
          }
        }
        const msgEngineId = m.engine || chat?.engine || state.assistant.selectedEngine || '';
        const isAuthErr =
          !isUser &&
          m.status === 'error' &&
          (Boolean(m.auth_required) || looksLikeEngineAuthError(m.error || m.content));
        const authCardHtml = isAuthErr
          ? `<div class="assistant-auth-card">
              <div class="assistant-auth-card-head">需要完成本地 ${escapeHtml(msgEngineId || 'AI CLI')} 登录授权</div>
              <div class="assistant-auth-card-desc">检测到本地工具尚未登录或凭证已过期，可点击下方按钮直接拉起本地终端完成登录。</div>
              <div class="assistant-auth-card-actions">
                <button type="button" class="btn btn-primary btn-xs" data-open-terminal-login="${escapeHtml(msgEngineId)}">打开终端登录</button>
                <button type="button" class="btn btn-secondary btn-xs" data-open-login-guide="${escapeHtml(msgEngineId)}" data-msg-id="${escapeHtml(m.id)}">查看登录指引</button>
                ${hasPrevUser ? `<button type="button" class="btn btn-ghost btn-xs" data-regen-msg="${escapeHtml(m.id)}"${busy ? ' disabled' : ''}>已登录，重试</button>` : ''}
              </div>
            </div>`
          : '';

        if (isUser) {
          bodyHtml = escapeHtml(m.content || '');
        } else if (m.status === 'error' && !m.content) {
          bodyHtml = `<span style="color:var(--rose)">执行失败：${escapeHtml(m.error || '未知错误')}</span>${authCardHtml}`;
        } else if (!m.content && m.status === 'streaming') {
          bodyHtml = '<span class="muted-meta">正在调用本地 CLI 与 MCP 查询中...</span>';
        } else {
          bodyHtml =
            renderMarkdown(m.content || '') +
            (m.error ? `<p style="color:var(--rose);margin-top:8px;">异常：${escapeHtml(m.error)}</p>` : '') +
            authCardHtml;
        }

        let actionsHtml = '';
        if (m.status !== 'streaming') {
          const actionBtns = [];
          if (String(m.content || '').trim()) {
            actionBtns.push(
              `<button type="button" class="chat-msg-action-btn" data-copy-msg="${escapeHtml(m.id)}" title="${isUser ? '复制提问' : '复制 Markdown'}">复制</button>`
            );
          }
          if (!isUser && hasPrevUser) {
            actionBtns.push(
              `<button type="button" class="chat-msg-action-btn" data-regen-msg="${escapeHtml(m.id)}"${busy ? ' disabled' : ''} title="使用当前引擎重新生成">重新生成</button>`
            );
          }
          if (actionBtns.length > 0) {
            actionsHtml = `<span class="chat-msg-actions">${actionBtns.join('')}</span>`;
          }
        }

        return `
          <div class="chat-msg ${isUser ? 'chat-msg-user' : 'chat-msg-assistant'}" data-msg-id="${escapeHtml(m.id)}">
            <div class="chat-msg-meta"><span>${roleLabel}${statusTag}${dur}</span>${actionsHtml}</div>
            <div class="chat-bubble ${isUser ? '' : 'md-body'}">${toolsHtml}${bodyHtml}</div>
          </div>`;
      })
      .join('');

    if (scrollEl && (opts.forceScroll || state.assistant.autoScroll)) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
    }
    syncStreamingButtons();
  }

  function syncStreamingButtons() {
    const busy = Boolean(state.assistant.streamingRunId);
    qs('asst-send-btn')?.classList.toggle('is-hidden', busy);
    qs('asst-abort-btn')?.classList.toggle('is-hidden', !busy);
  }

  async function sendAssistantMessage(overridePrompt = '') {
    if (state.assistant.streamingRunId) return;
    const inputEl = qs('asst-chat-input');
    const prompt = String(overridePrompt || inputEl?.value || '').trim();
    if (!prompt) return;

    if ((state.assistant.engines || []).length === 0) {
      await loadAssistantStatus(false);
    }
    const selectedEng = getSelectedAssistantEngine();
    if (selectedEng && !selectedEng.available) {
      openEngineInstallModal(selectedEng, {
        action: 'chat',
        prompt,
        overridePrompt,
      });
      return;
    }

    if (!overridePrompt && inputEl) {
      inputEl.value = '';
    }

    try {
      const res = await apiFetch('/api/local/assistant/chat/send', {
        method: 'POST',
        body: {
          chat_id: state.assistant.activeChat?.id || '',
          prompt,
          engine: state.assistant.selectedEngine,
          permission_mode: state.assistant.permissionMode,
        },
      });
      state.assistant.activeChat = res.chat;
      state.assistant.autoScroll = true;
      state.assistant.streamingRunId = res.run_id || '';
      state.assistant.streamingChatId = res.chat_id || '';
      state.assistant.streamingMessageId = res.message_id || '';
      syncStreamingButtons();
      renderAssistantChatMessages({ forceScroll: true });
      loadAssistantChats();
    } catch (err) {
      if (inputEl && !overridePrompt) {
        inputEl.value = prompt;
      }
      if (err?.data?.code === 'engine_not_installed') {
        openEngineInstallModal(err.data.engine || selectedEng, {
          action: 'chat',
          prompt,
          overridePrompt,
          engineInfo: err.data.engine || null,
        });
        return;
      }
      showToast(err.message || '发送失败', 'error');
    }
  }

  async function abortAssistantRun() {
    const runId = state.assistant.streamingRunId;
    if (!runId) return;
    await apiFetch('/api/local/assistant/chat/abort', {
      method: 'POST',
      body: { run_id: runId },
    }).catch(() => {});
  }

  function handleAssistantChatDelta(payload) {
    const chat = state.assistant.activeChat;
    if (!chat || chat.id !== payload.chat_id) return;
    const msg = (chat.messages || []).find((m) => m.id === payload.message_id);
    if (!msg) return;

    if (payload.delta) {
      msg.content = (msg.content || '') + payload.delta;
    }
    if (payload.tool_event) {
      if (!Array.isArray(msg.tool_calls)) msg.tool_calls = [];
      const tc = payload.tool_event;
      const idx = msg.tool_calls.findIndex((item) => item.name === tc.name && item.status === 'running' && tc.status !== 'running');
      if (idx >= 0) {
        msg.tool_calls[idx].status = tc.status;
      } else {
        msg.tool_calls.push(tc);
      }
    }
    renderAssistantChatMessages();
  }

  function handleAssistantChatDone(payload) {
    if (state.assistant.streamingRunId === payload.run_id) {
      state.assistant.streamingRunId = '';
      state.assistant.streamingChatId = '';
      state.assistant.streamingMessageId = '';
      syncStreamingButtons();
    }
    const chat = state.assistant.activeChat;
    let shouldOpenLogin = false;
    let loginEngine = payload.engine || chat?.engine || state.assistant.selectedEngine || '';
    let retryPrompt = '';
    if (chat && chat.id === payload.chat_id) {
      if (payload.external_session_id) {
        chat.external_session_id = payload.external_session_id;
      }
      const msgs = chat.messages || [];
      const msgIdx = msgs.findIndex((m) => m.id === payload.message_id);
      const msg = msgIdx >= 0 ? msgs[msgIdx] : null;
      if (msg) {
        if (payload.content) msg.content = payload.content;
        if (Array.isArray(payload.tool_calls) && payload.tool_calls.length > 0) {
          msg.tool_calls = payload.tool_calls;
        }
        msg.status = payload.status || 'done';
        msg.error = payload.error || '';
        msg.auth_required = Boolean(payload.auth_required);
        msg.duration_ms = payload.duration_ms || 0;
        if (payload.engine) msg.engine = payload.engine;

        if (msg.status === 'error' && (msg.auth_required || looksLikeEngineAuthError(msg.error || msg.content))) {
          shouldOpenLogin = true;
          loginEngine = payload.engine || msg.engine || chat.engine || state.assistant.selectedEngine || '';
          for (let k = msgIdx - 1; k >= 0; k -= 1) {
            if (msgs[k]?.role === 'user' && String(msgs[k]?.content || '').trim()) {
              retryPrompt = String(msgs[k].content).trim();
              break;
            }
          }
        }
      }
      renderAssistantChatMessages();
    }
    loadAssistantChats();
    if (shouldOpenLogin) {
      openEngineLoginModal(loginEngine, {
        errorDetail: payload.error || payload.auth_hint?.reason || '',
        pendingAction: retryPrompt ? { action: 'chat', prompt: retryPrompt } : null,
      });
    }
  }

  function openTemplateSaveModal(promptText) {
    const backdrop = qs('template-save-modal-backdrop');
    const nameEl = qs('tpl-save-name-input');
    const descEl = qs('tpl-save-desc-input');
    const promptEl = qs('tpl-save-prompt-input');
    if (!backdrop || !nameEl || !promptEl) return;

    const cleanPrompt = String(promptText || '').trim();
    const suggestedName = cleanPrompt.replace(/\s+/g, ' ').slice(0, 16);
    nameEl.value = suggestedName;
    if (descEl) descEl.value = '';
    promptEl.value = cleanPrompt;

    backdrop.classList.remove('is-hidden');
    backdrop.setAttribute('aria-hidden', 'false');
    requestAnimationFrame(() => {
      nameEl.focus();
      nameEl.select();
    });
  }

  function closeTemplateSaveModal() {
    const backdrop = qs('template-save-modal-backdrop');
    if (!backdrop) return;
    backdrop.classList.add('is-hidden');
    backdrop.setAttribute('aria-hidden', 'true');
  }

  async function confirmSavePromptTemplate() {
    const nameEl = qs('tpl-save-name-input');
    const descEl = qs('tpl-save-desc-input');
    const promptEl = qs('tpl-save-prompt-input');
    const btn = qs('tpl-save-confirm-btn');
    const name = (nameEl?.value || '').trim();
    const description = (descEl?.value || '').trim();
    const prompt = (promptEl?.value || '').trim();

    if (!name) {
      showToast('请输入模板名称', 'error');
      nameEl?.focus();
      return;
    }
    if (!prompt) {
      showToast('提示词内容不能为空', 'error');
      promptEl?.focus();
      return;
    }

    if (btn) btn.disabled = true;
    try {
      const custom = [
        ...(state.assistant.config?.custom_templates || []),
        { name, description, prompt },
      ];
      await saveAssistantConfigPatch({ ...(state.assistant.config || {}), custom_templates: custom }, '已保存常用提示词');
      closeTemplateSaveModal();
      await loadAssistantStatus(false);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function saveCurrentPromptAsTemplate() {
    const inputText = (qs('asst-chat-input')?.value || '').trim();
    const lastUser = [...(state.assistant.activeChat?.messages || [])].reverse().find((m) => m.role === 'user')?.content || '';
    const promptText = inputText || lastUser;
    if (!promptText) {
      showToast('请先在输入框输入提示词或发送一条提问', 'error');
      return;
    }
    openTemplateSaveModal(promptText);
  }

  async function deleteCustomTemplate(tplId) {
    const custom = (state.assistant.config?.custom_templates || []).filter((t) => t.id !== tplId);
    await saveAssistantConfigPatch({ ...(state.assistant.config || {}), custom_templates: custom }, '已删除模板');
    await loadAssistantStatus(false);
  }

  async function saveAssistantConfigPatch(cfgObj, toastMsg) {
    try {
      const res = await apiFetch('/api/local/assistant/config', {
        method: 'PUT',
        body: cfgObj,
      });
      state.assistant.config = res.config || cfgObj;
      if (toastMsg) showToast(toastMsg, 'success');
    } catch (err) {
      if (toastMsg) {
        showToast(`保存配置失败: ${err.message}`, 'error');
      }
    }
  }

  function persistAssistantPreferences() {
    if (!state.assistant.config) return;
    const cur = state.assistant.config;
    const nextCfg = {
      ...cur,
      default_engine: state.assistant.selectedEngine || cur.default_engine || '',
      default_permission: state.assistant.permissionMode || cur.default_permission || 'read-only',
    };
    saveAssistantConfigPatch(nextCfg, '');
  }

  async function saveAssistantSchedule(toastMessage = '定时日/周报配置已保存') {
    const cur = state.assistant.config || {};
    const payload = {
      ...cur,
      default_engine: state.assistant.selectedEngine || cur.default_engine,
      default_permission: state.assistant.permissionMode || cur.default_permission || 'read-only',
      daily_report: {
        enabled: Boolean(qs('asst-daily-enabled')?.checked),
        time: qs('asst-daily-time')?.value || '18:00',
        workdays_only: Boolean(qs('asst-daily-workdays')?.checked),
        engine: qs('asst-daily-engine')?.value || '',
        prompt: qs('asst-daily-prompt')?.value || '',
      },
      weekly_report: {
        enabled: Boolean(qs('asst-weekly-enabled')?.checked),
        weekday: Number(qs('asst-weekly-weekday')?.value ?? 5),
        time: qs('asst-weekly-time')?.value || '17:30',
        engine: qs('asst-weekly-engine')?.value || '',
        prompt: qs('asst-weekly-prompt')?.value || '',
      },
    };
    await saveAssistantConfigPatch(payload, typeof toastMessage === 'string' ? toastMessage : '定时日/周报配置已保存');
    renderAssistantScheduleForm();
  }

  async function triggerReportGenerate(kind) {
    if ((state.assistant.engines || []).length === 0) {
      await loadAssistantStatus(false);
    }
    const selectEl = kind === 'weekly' ? qs('asst-weekly-engine') : qs('asst-daily-engine');
    const engine = selectEl?.value || state.assistant.selectedEngine;
    const prompt = kind === 'weekly' ? qs('asst-weekly-prompt')?.value || '' : qs('asst-daily-prompt')?.value || '';
    const engines = state.assistant.engines || [];
    const anyAvail = engines.some((e) => e.available);
    const targetEng = engine ? getSelectedAssistantEngine(engine) : getSelectedAssistantEngine();
    if ((targetEng && !targetEng.available) || !anyAvail) {
      openEngineInstallModal(targetEng, {
        action: 'report',
        reportKind: kind,
      });
      return;
    }
    try {
      const res = await apiFetch('/api/local/assistant/reports/generate', {
        method: 'POST',
        body: { kind, engine, prompt },
      });
      showToast(`已开始生成${kind === 'weekly' ? '周报' : '日报'}...`, 'info');
      await loadAssistantReports(res.report?.id || '');
    } catch (err) {
      if (err?.data?.code === 'engine_not_installed') {
        openEngineInstallModal(err.data.engine || targetEng, {
          action: 'report',
          reportKind: kind,
          engineInfo: err.data.engine || null,
        });
        return;
      }
      showToast(err.message || '触发生成失败', 'error');
    }
  }

  async function loadAssistantReports(selectId = '') {
    try {
      const kind = state.assistant.reportFilter || 'all';
      const data = await apiFetch(`/api/local/assistant/reports?kind=${encodeURIComponent(kind)}&limit=50`);
      state.assistant.reports = Array.isArray(data.reports) ? data.reports : [];
      if (selectId) {
        const found = state.assistant.reports.find((r) => r.id === selectId);
        if (found) state.assistant.activeReport = found;
      } else if (state.assistant.activeReport) {
        const updated = state.assistant.reports.find((r) => r.id === state.assistant.activeReport.id);
        if (updated) state.assistant.activeReport = updated;
      } else if (state.assistant.reports.length > 0) {
        state.assistant.activeReport = state.assistant.reports[0];
      }
      renderAssistantReportsList();
      renderAssistantReportPreview();
    } catch {
      // ignore
    }
  }

  function renderAssistantReportsList() {
    const el = qs('asst-reports-list');
    if (!el) return;
    const list = state.assistant.reports || [];
    if (list.length === 0) {
      el.innerHTML = `<div class="muted-meta" style="padding:12px;">暂无历史报告。</div>`;
      return;
    }
    const activeId = state.assistant.activeReport?.id || '';
    el.innerHTML = list
      .map((r) => {
        const statusText = r.status === 'running' ? '生成中...' : r.status === 'error' ? '失败' : '已完成';
        const trigText = r.triggered_by === 'catchup' ? ' · 补跑' : r.triggered_by === 'schedule' ? ' · 定时' : '';
        return `
          <div class="report-item${r.id === activeId ? ' is-active' : ''}" data-open-report="${escapeHtml(r.id)}">
            <div class="report-item-title">${escapeHtml(r.title || r.period_key)}</div>
            <div class="report-item-meta">
              <span>${escapeHtml(r.engine || '-')} · ${statusText}${trigText}</span>
              <span>${escapeHtml((r.created_at || '').slice(0, 10))}</span>
            </div>
          </div>`;
      })
      .join('');
  }

  function renderAssistantReportPreview() {
    const rep = state.assistant.activeReport;
    const head = qs('asst-report-preview-head');
    const body = qs('asst-report-preview-body');
    if (!head || !body) return;

    if (!rep) {
      head.classList.add('is-hidden');
      body.innerHTML = `<div class="muted-meta">选择左侧一条报告预览详情，或点击上方「立即生成日报 / 周报」。</div>`;
      return;
    }

    head.classList.remove('is-hidden');
    if (qs('asst-report-preview-title')) qs('asst-report-preview-title').textContent = rep.title || rep.period_key;
    if (qs('asst-report-preview-meta')) {
      const dur = rep.duration_ms ? ` · 耗时 ${(rep.duration_ms / 1000).toFixed(1)}s` : '';
      qs('asst-report-preview-meta').textContent = `${rep.scope_label || ''} · ${rep.engine || ''}${dur}`;
    }

    if (rep.status === 'running') {
      body.innerHTML = `<div class="muted-meta">正在通过本地 CLI 与 AgentFlow MCP 生成报告，请稍候...</div>`;
    } else if (rep.status === 'error') {
      const repAuth = Boolean(rep.auth_required) || looksLikeEngineAuthError(rep.error || '');
      const authHtml = repAuth
        ? `<div class="assistant-auth-card">
            <div class="assistant-auth-card-head">需要完成本地 ${escapeHtml(rep.engine || 'AI CLI')} 登录授权</div>
            <div class="assistant-auth-card-desc">检测到本地工具未登录或凭证过期，可一键打开终端完成授权后重新生成。</div>
            <div class="assistant-auth-card-actions">
              <button type="button" class="btn btn-primary btn-xs" data-open-terminal-login="${escapeHtml(rep.engine || '')}">打开终端登录</button>
              <button type="button" class="btn btn-secondary btn-xs" data-open-login-guide="${escapeHtml(rep.engine || '')}" data-report-id="${escapeHtml(rep.id)}">查看登录指引</button>
              <button type="button" class="btn btn-ghost btn-xs" data-retry-report-kind="${escapeHtml(rep.kind || 'daily')}">已登录，重新生成</button>
            </div>
          </div>`
        : '';
      body.innerHTML = `<p style="color:var(--rose);">生成失败：${escapeHtml(rep.error || '未知错误')}</p>${authHtml}`;
    } else {
      body.innerHTML = renderMarkdown(rep.content || '');
    }
  }

  function bindAssistantEvents() {
    document.querySelectorAll('[data-asst-subtab]').forEach((btn) => {
      btn.addEventListener('click', () => switchAssistantSubTab(btn.dataset.asstSubtab));
    });

    qs('asst-mcp-sync-btn')?.addEventListener('click', async () => {
      const btn = qs('asst-mcp-sync-btn');
      if (btn) btn.disabled = true;
      try {
        const res = await apiFetch('/api/local/assistant/mcp/sync', { method: 'POST', body: {} });
        state.assistant.mcp = res.mcp || null;
        if (Array.isArray(res.engines)) state.assistant.engines = res.engines;
        renderAssistantHeader();
        renderAssistantEngineSelectors();
        if (res.mcp?.connected) {
          showToast(`MCP 连通成功，共 ${res.mcp.tool_count || 0} 个可用工具`, 'success');
        } else {
          showToast(res.mcp?.error || 'MCP 连接未就绪', 'error');
        }
      } catch (err) {
        showToast(err.message || 'MCP 检测失败', 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    qs('asst-engine-select')?.addEventListener('change', (ev) => {
      state.assistant.selectedEngine = ev.target.value;
      state.assistant.userPickedEngine = true;
      renderAssistantEngineSelectors();
      persistAssistantPreferences();
    });

    qs('asst-engine-hint-banner')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-open-engine-install]');
      if (!btn) return;
      openEngineInstallModal(btn.dataset.openEngineInstall || state.assistant.selectedEngine, null);
    });

    qs('asst-engine-login-btn')?.addEventListener('click', () => {
      const cur = getSelectedAssistantEngine();
      openEngineLoginModal(cur || state.assistant.selectedEngine, { pendingAction: null });
    });
    qs('asst-go-login-btn')?.addEventListener('click', () => openOnboardingModal());

    qs('engine-install-close-btn')?.addEventListener('click', closeEngineInstallModal);
    qs('engine-install-cancel-btn')?.addEventListener('click', closeEngineInstallModal);
    qs('engine-install-login-btn')?.addEventListener('click', () => {
      const modal = state.assistant.installModal;
      const pending = modal.pendingAction;
      const engId = modal.activeEngineId || state.assistant.selectedEngine;
      closeEngineInstallModal();
      openEngineLoginModal(engId, { pendingAction: pending });
    });

    qs('engine-login-close-btn')?.addEventListener('click', closeEngineLoginModal);
    qs('engine-login-cancel-btn')?.addEventListener('click', closeEngineLoginModal);
    qs('engine-login-open-terminal-btn')?.addEventListener('click', () => {
      launchEngineTerminalLogin(state.assistant.loginModal.engineId, { fromModal: true });
    });
    qs('engine-login-copy-cmd-btn')?.addEventListener('click', () => {
      const cmd = qs('engine-login-cmd-code')?.textContent || '';
      if (cmd) copyToClipboard(cmd, '已复制登录命令');
    });
    qs('engine-login-switch-wrap')?.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-login-switch-engine]');
      if (!btn) return;
      const nextId = btn.dataset.loginSwitchEngine || '';
      const eng = (state.assistant.engines || []).find((e) => e.id === nextId && e.available);
      if (!eng) return;
      const pending = state.assistant.loginModal.pendingAction;
      state.assistant.selectedEngine = eng.id;
      if (
        pending?.action === 'relay_analyze_preview' ||
        pending?.action === 'relay_auto_artifacts' ||
        pending?.action === 'relay_auto_artifacts_connect'
      ) {
        state.shareModal.analyzeEngine = eng.id;
        persistRelayAnalyzeEnginePreference();
      }
      if (pending?.action === 'report') {
        const repSel = pending.reportKind === 'weekly' ? qs('asst-weekly-engine') : qs('asst-daily-engine');
        if (repSel && repSel.value) {
          repSel.value = eng.id;
        }
      }
      renderAssistantEngineSelectors();
      persistAssistantPreferences();
      closeEngineLoginModal();
      showToast(`已切换本地引擎为 ${eng.name}`, 'success');
      await resumePendingActionAfterEngineReady(pending);
    });
    qs('engine-login-retry-btn')?.addEventListener('click', async () => {
      const pending = state.assistant.loginModal.pendingAction;
      closeEngineLoginModal();
      await resumePendingActionAfterEngineReady(pending);
    });
    qs('engine-install-tabs')?.addEventListener('click', (ev) => {
      const tabBtn = ev.target.closest('[data-install-engine-tab]');
      if (!tabBtn) return;
      state.assistant.installModal.activeEngineId = tabBtn.dataset.installEngineTab || '';
      state.assistant.installModal.recheckNotice = '';
      renderEngineInstallModal();
    });
    qs('engine-install-copy-cmd-btn')?.addEventListener('click', () => {
      const cmd = qs('engine-install-cmd-code')?.textContent || '';
      if (cmd) copyToClipboard(cmd, '已复制安装命令');
    });
    qs('engine-install-switch-wrap')?.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-switch-available-engine]');
      if (!btn) return;
      const nextId = btn.dataset.switchAvailableEngine || '';
      const eng = (state.assistant.engines || []).find((e) => e.id === nextId && e.available);
      if (!eng) return;
      const pending = state.assistant.installModal.pendingAction;
      state.assistant.selectedEngine = eng.id;
      if (
        pending?.action === 'relay_analyze_preview' ||
        pending?.action === 'relay_auto_artifacts' ||
        pending?.action === 'relay_auto_artifacts_connect'
      ) {
        state.shareModal.analyzeEngine = eng.id;
        persistRelayAnalyzeEnginePreference();
      }
      if (pending?.action === 'report') {
        const repSel = pending.reportKind === 'weekly' ? qs('asst-weekly-engine') : qs('asst-daily-engine');
        if (repSel && repSel.value) {
          repSel.value = eng.id;
        }
      }
      renderAssistantEngineSelectors();
      persistAssistantPreferences();
      closeEngineInstallModal();
      showToast(`已切换本地引擎为 ${eng.name}`, 'success');
      await resumePendingActionAfterEngineReady(pending);
    });
    qs('engine-install-recheck-btn')?.addEventListener('click', async () => {
      if (state.assistant.installModal.checking) return;
      state.assistant.installModal.checking = true;
      state.assistant.installModal.recheckNotice = '';
      renderEngineInstallModal();
      await loadAssistantStatus(false);
      state.assistant.installModal.checking = false;

      const modal = state.assistant.installModal;
      const activeEng = (state.assistant.engines || []).find((e) => e.id === modal.activeEngineId);
      const anyReady = (state.assistant.engines || []).find((e) => e.available);
      if (activeEng && activeEng.available) {
        const pending = modal.pendingAction;
        state.assistant.selectedEngine = activeEng.id;
        if (
          pending?.action === 'relay_analyze_preview' ||
          pending?.action === 'relay_auto_artifacts' ||
          pending?.action === 'relay_auto_artifacts_connect'
        ) {
          state.shareModal.analyzeEngine = activeEng.id;
          persistRelayAnalyzeEnginePreference();
        }
        if (pending?.action === 'report') {
          const repSel = pending.reportKind === 'weekly' ? qs('asst-weekly-engine') : qs('asst-daily-engine');
          if (repSel && repSel.value) {
            repSel.value = activeEng.id;
          }
        }
        renderAssistantEngineSelectors();
        closeEngineInstallModal();
        showToast(`已检测到 ${activeEng.name}，正在继续...`, 'success');
        await resumePendingActionAfterEngineReady(pending);
      } else if (!modal.pendingAction && anyReady) {
        state.assistant.installModal.recheckNotice = `已检测到可用引擎 ${anyReady.name}，当前选择的 ${activeEng?.name || ''} 仍未检测到。`;
        renderEngineInstallModal();
      } else {
        const cmdName = activeEng?.command || '对应 CLI';
        state.assistant.installModal.recheckNotice = `仍未检测到 ${cmdName}。请确认已完成安装并登录，若刚修改过系统 PATH 请重启 AgentFlow 后再试。`;
        renderEngineInstallModal();
      }
    });

    document.querySelectorAll('[data-asst-perm]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.assistant.permissionMode = btn.dataset.asstPerm === 'full' ? 'full' : 'read-only';
        renderAssistantEngineSelectors();
        persistAssistantPreferences();
      });
    });

    qs('asst-chat-scroll')?.addEventListener('scroll', (ev) => {
      const el = ev.currentTarget;
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      state.assistant.autoScroll = dist <= 48;
    });

    qs('asst-chat-messages')?.addEventListener('click', async (ev) => {
      const termBtn = ev.target.closest('[data-open-terminal-login]');
      if (termBtn) {
        await launchEngineTerminalLogin(termBtn.dataset.openTerminalLogin || state.assistant.selectedEngine, { fromModal: false });
        return;
      }
      const guideBtn = ev.target.closest('[data-open-login-guide]');
      if (guideBtn) {
        const msgs = state.assistant.activeChat?.messages || [];
        const msgId = guideBtn.dataset.msgId || '';
        const idx = msgs.findIndex((m) => m.id === msgId);
        const msg = idx >= 0 ? msgs[idx] : null;
        let prevPrompt = '';
        for (let k = idx - 1; k >= 0; k -= 1) {
          if (msgs[k]?.role === 'user' && String(msgs[k]?.content || '').trim()) {
            prevPrompt = String(msgs[k].content).trim();
            break;
          }
        }
        openEngineLoginModal(guideBtn.dataset.openLoginGuide || msg?.engine || state.assistant.selectedEngine, {
          errorDetail: msg?.error || '',
          pendingAction: prevPrompt ? { action: 'chat', prompt: prevPrompt } : null,
        });
        return;
      }
      const copyBtn = ev.target.closest('[data-copy-msg]');
      if (copyBtn) {
        const msgId = copyBtn.dataset.copyMsg;
        const msg = (state.assistant.activeChat?.messages || []).find((m) => m.id === msgId);
        if (msg?.content) {
          copyToClipboard(msg.content, msg.role === 'user' ? '已复制提问内容' : '已复制回复内容');
        }
        return;
      }
      const regenBtn = ev.target.closest('[data-regen-msg]');
      if (regenBtn) {
        if (state.assistant.streamingRunId) return;
        const msgId = regenBtn.dataset.regenMsg;
        const msgs = state.assistant.activeChat?.messages || [];
        const idx = msgs.findIndex((m) => m.id === msgId);
        if (idx <= 0) return;
        let promptToRun = '';
        for (let k = idx - 1; k >= 0; k -= 1) {
          if (msgs[k]?.role === 'user' && String(msgs[k]?.content || '').trim()) {
            promptToRun = String(msgs[k].content).trim();
            break;
          }
        }
        if (promptToRun) {
          await sendAssistantMessage(promptToRun);
        }
      }
    });

    qs('asst-new-chat-btn')?.addEventListener('click', startNewAssistantChat);
    qs('asst-send-btn')?.addEventListener('click', () => sendAssistantMessage());
    qs('asst-abort-btn')?.addEventListener('click', abortAssistantRun);
    qs('asst-save-template-btn')?.addEventListener('click', saveCurrentPromptAsTemplate);
    qs('tpl-save-close-btn')?.addEventListener('click', closeTemplateSaveModal);
    qs('tpl-save-cancel-btn')?.addEventListener('click', closeTemplateSaveModal);
    qs('tpl-save-confirm-btn')?.addEventListener('click', confirmSavePromptTemplate);
    qs('tpl-save-name-input')?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        confirmSavePromptTemplate();
      }
    });

    qs('asst-chat-input')?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        sendAssistantMessage();
      }
    });

    qs('asst-chat-list')?.addEventListener('click', async (ev) => {
      const delBtn = ev.target.closest('[data-del-chat]');
      if (delBtn) {
        ev.stopPropagation();
        const id = delBtn.dataset.delChat;
        const chatItem = (state.assistant.chats || []).find((c) => c.id === id);
        openConfirmModal({
          title: '确认删除对话',
          desc: `确定要删除对话「${chatItem?.title || '新对话'}」吗？`,
          warning: '删除后本地对话记录将永久移除，无法恢复。',
          confirmText: '确认删除',
          confirmDanger: true,
          onConfirm: async () => {
            await apiFetch(`/api/local/assistant/chats?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
            if (state.assistant.activeChat?.id === id) state.assistant.activeChat = null;
            showToast('对话已删除', 'success');
            await loadAssistantChats();
          },
        });
        return;
      }
      const item = ev.target.closest('[data-open-chat]');
      if (item) {
        await openAssistantChat(item.dataset.openChat);
      }
    });

    qs('asst-template-cards')?.addEventListener('click', (ev) => {
      const delBtn = ev.target.closest('[data-del-tpl]');
      if (delBtn) {
        ev.stopPropagation();
        const tplId = delBtn.dataset.delTpl;
        const tpl = (state.assistant.templates || []).find((t) => t.id === tplId);
        openConfirmModal({
          title: '确认删除常用提示词',
          desc: `确定要删除常用提示词「${tpl?.name || '该模板'}」吗？`,
          confirmText: '确认删除',
          confirmDanger: true,
          onConfirm: async () => {
            await deleteCustomTemplate(tplId);
          },
        });
        return;
      }
      const card = ev.target.closest('[data-use-tpl]');
      if (!card) return;
      const tpl = (state.assistant.templates || []).find((t) => t.id === card.dataset.useTpl);
      if (tpl) sendAssistantMessage(tpl.prompt);
    });

    qs('asst-quick-templates')?.addEventListener('click', (ev) => {
      const pill = ev.target.closest('[data-insert-tpl]');
      if (!pill) return;
      const tpl = (state.assistant.templates || []).find((t) => t.id === pill.dataset.insertTpl);
      const inputEl = qs('asst-chat-input');
      if (tpl && inputEl) {
        inputEl.value = tpl.prompt;
        inputEl.focus();
      }
    });

    qs('asst-daily-reset-btn')?.addEventListener('click', () => {
      if (qs('asst-daily-prompt')) qs('asst-daily-prompt').value = state.assistant.defaultDailyPrompt || '';
    });
    qs('asst-weekly-reset-btn')?.addEventListener('click', () => {
      if (qs('asst-weekly-prompt')) qs('asst-weekly-prompt').value = state.assistant.defaultWeeklyPrompt || '';
    });
    qs('asst-daily-enabled')?.addEventListener('change', (ev) => {
      saveAssistantSchedule(ev.target.checked ? '定时日报已开启' : '定时日报已关闭');
    });
    qs('asst-weekly-enabled')?.addEventListener('change', (ev) => {
      saveAssistantSchedule(ev.target.checked ? '定时周报已开启' : '定时周报已关闭');
    });
    qs('asst-save-schedule-btn')?.addEventListener('click', () => saveAssistantSchedule());
    qs('asst-daily-run-btn')?.addEventListener('click', () => triggerReportGenerate('daily'));
    qs('asst-weekly-run-btn')?.addEventListener('click', () => triggerReportGenerate('weekly'));
    qs('asst-reports-refresh-btn')?.addEventListener('click', () => loadAssistantReports());

    document.querySelectorAll('[data-rep-kind]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.assistant.reportFilter = btn.dataset.repKind || 'all';
        document.querySelectorAll('[data-rep-kind]').forEach((b) => {
          b.classList.toggle('is-active', b.dataset.repKind === state.assistant.reportFilter);
        });
        loadAssistantReports();
      });
    });

    qs('asst-reports-list')?.addEventListener('click', (ev) => {
      const item = ev.target.closest('[data-open-report]');
      if (!item) return;
      const rep = (state.assistant.reports || []).find((r) => r.id === item.dataset.openReport);
      if (rep) {
        state.assistant.activeReport = rep;
        renderAssistantReportsList();
        renderAssistantReportPreview();
      }
    });

    qs('asst-report-preview-body')?.addEventListener('click', async (ev) => {
      const termBtn = ev.target.closest('[data-open-terminal-login]');
      if (termBtn) {
        await launchEngineTerminalLogin(termBtn.dataset.openTerminalLogin || state.assistant.selectedEngine, { fromModal: false });
        return;
      }
      const guideBtn = ev.target.closest('[data-open-login-guide]');
      if (guideBtn) {
        const rep = state.assistant.activeReport;
        openEngineLoginModal(guideBtn.dataset.openLoginGuide || rep?.engine || state.assistant.selectedEngine, {
          errorDetail: rep?.error || '',
          pendingAction: { action: 'report', reportKind: rep?.kind || 'daily' },
        });
        return;
      }
      const retryBtn = ev.target.closest('[data-retry-report-kind]');
      if (retryBtn) {
        await triggerReportGenerate(retryBtn.dataset.retryReportKind || 'daily');
      }
    });

    qs('asst-report-copy-btn')?.addEventListener('click', () => {
      const rep = state.assistant.activeReport;
      if (rep?.content) copyToClipboard(rep.content, '已复制报告 Markdown');
    });

    qs('asst-report-export-btn')?.addEventListener('click', () => {
      const rep = state.assistant.activeReport;
      if (!rep) return;
      const tokenParam = state.token ? `&token=${encodeURIComponent(state.token)}` : '';
      window.open(`/api/local/assistant/reports/export?id=${encodeURIComponent(rep.id)}${tokenParam}`, '_blank');
    });

    qs('asst-report-delete-btn')?.addEventListener('click', () => {
      const rep = state.assistant.activeReport;
      if (!rep) return;
      openConfirmModal({
        title: '确认删除历史报告',
        desc: `确定要删除「${rep.title || rep.period_key || '该报告'}」吗？`,
        warning: '删除后本地保存的 Markdown 报告文件将被移除。',
        confirmText: '确认删除',
        confirmDanger: true,
        onConfirm: async () => {
          await apiFetch(`/api/local/assistant/reports?id=${encodeURIComponent(rep.id)}`, { method: 'DELETE' });
          state.assistant.activeReport = null;
          showToast('报告已删除', 'success');
          await loadAssistantReports();
        },
      });
    });
  }

  function navigateToTarget({ tab = '', subtab = '', chat_id = '', report_id = '', status = '' } = {}) {
    const cleanTab = String(tab || '').trim();
    const cleanSubtab = String(subtab || '').trim();
    const cleanChatId = String(chat_id || '').trim();
    const cleanReportId = String(report_id || '').trim();
    const cleanStatus = String(status || '').trim();

    const targetTab = cleanTab ? normalizeTabName(cleanTab) : state.activeTab;
    if (cleanTab) {
      switchTab(targetTab);
    }

    if (targetTab === 'relay') {
      if (cleanStatus && ['pending', 'acknowledged', 'handed_off', 'ignored'].includes(cleanStatus)) {
        state.relay.receivedStatusTab = cleanStatus;
      }
      if (cleanSubtab && ['received', 'sent', 'links'].includes(cleanSubtab)) {
        switchRelaySubTab(cleanSubtab);
      } else if (cleanStatus) {
        switchRelaySubTab('received');
      }
    } else if (targetTab === 'assistant') {
      if (cleanSubtab === 'reports' || cleanReportId) {
        switchAssistantSubTab('reports');
        loadAssistantReports(cleanReportId || '');
      } else {
        switchAssistantSubTab('chat');
        if (cleanChatId) {
          openAssistantChat(cleanChatId);
        }
      }
    }
  }

  window.__agentFlowNavigate = navigateToTarget;

  // =========================================================
  // Bootstrap
  // =========================================================
  function bootstrap() {
    initToken();
    const params = new URLSearchParams(window.location.search);
    const view = (params.get('view') || '').trim();

    if (view === 'consent') {
      state.mode = 'consent';
      state.consentSessionKey = (params.get('session_key') || '').trim();
      document.title = 'AgentFlow · 会话同步确认';
      document.body.className = 'mode-consent';
      qs('consent-view').classList.remove('is-hidden');
      qs('app-shell').classList.add('is-hidden');
      if (typeof window.__snapConsentWindow === 'function') {
        window.__snapConsentWindow();
        requestAnimationFrame(() => window.__snapConsentWindow());
      }
      bindConsentActions();
      connectSSE();
      loadConsentSession(state.consentSessionKey);
      return;
    }

    state.mode = 'control';
    document.body.className = 'mode-control-center';
    qs('app-shell').classList.remove('is-hidden');
    qs('consent-view').classList.add('is-hidden');

    // Initialize local calendar date inputs for unified Sessions tab
    const sessInit = computePresetRange(7);
    state.sessions.days = sessInit.days;
    state.sessions.startDate = sessInit.startDate;
    state.sessions.endDate = sessInit.endDate;
    if (qs('sessions-start-date')) qs('sessions-start-date').value = sessInit.startDate;
    if (qs('sessions-end-date')) qs('sessions-end-date').value = sessInit.endDate;

    bindControlCenterEvents();
    connectSSE();

    window.addEventListener('hashchange', () => {
      const h = window.location.hash.replace(/^#/, '');
      if (h) {
        switchTab(normalizeTabName(h));
      }
    });

    const hashTab = window.location.hash.replace(/^#/, '');
    const queryTab = (params.get('tab') || '').trim();
    const candidate = queryTab || hashTab || 'relay';
    const initialTab = normalizeTabName(candidate);
    if (initialTab !== 'overview') {
      refreshStatusAndPending();
    }
    switchTab(initialTab);

    const initSubtab = (params.get('subtab') || '').trim();
    const initChatId = (params.get('chat_id') || '').trim();
    const initReportId = (params.get('report_id') || '').trim();
    const initStatus = (params.get('status') || '').trim();
    if (initSubtab || initChatId || initReportId || initStatus) {
      navigateToTarget({
        tab: initialTab,
        subtab: initSubtab,
        chat_id: initChatId,
        report_id: initReportId,
        status: initStatus,
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
  } else {
    bootstrap();
  }
})();
