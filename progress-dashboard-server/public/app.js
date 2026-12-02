const AGENT_META = {
  "claude-code": { label: "Claude Code", color: "#ea580c", cls: "agent-claude-code" },
  antigravity: { label: "Antigravity", color: "#2563eb", cls: "agent-antigravity" },
  codex: { label: "Codex", color: "#059669", cls: "agent-codex" },
  cursor: { label: "Cursor", color: "#7c3aed", cls: "agent-cursor" },
  workbuddy: { label: "WorkBuddy", color: "#0891b2", cls: "agent-workbuddy" }
};

const ROLE_LABELS = {
  super_admin: "平台超管",
  admin: "平台超管",
  org_admin: "企业管理员",
  dept_admin: "部门管理员",
  employee: "员工个人"
};

const SHARE_STAGE_META = {
  product: { label: "产品规划", next: "design", cls: "share-stage-product" },
  design: { label: "设计出图", next: "dev", cls: "share-stage-design" },
  dev: { label: "开发实现", next: "qa", cls: "share-stage-dev" },
  qa: { label: "测试验收", next: "ops", cls: "share-stage-qa" },
  ops: { label: "发布运维", next: "general", cls: "share-stage-ops" },
  general: { label: "通用协作", next: "general", cls: "share-stage-general" }
};

const MODEL_COLORS = ["#2563eb", "#4f46e5", "#059669", "#d97706", "#0891b2", "#7c3aed", "#db2777"];
const STORAGE_AUTH_KEY = "mr_admin_api_key";

function formatLocalYmd(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function computeDatePreset(preset) {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (preset === "today") {
    const s = formatLocalYmd(today);
    return { startDate: s, endDate: s };
  }
  if (preset === "yesterday") {
    const yest = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    const s = formatLocalYmd(yest);
    return { startDate: s, endDate: s };
  }
  if (preset === "this_month") {
    const first = new Date(today.getFullYear(), today.getMonth(), 1);
    return { startDate: formatLocalYmd(first), endDate: formatLocalYmd(today) };
  }
  if (preset === "last_month") {
    const first = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const last = new Date(today.getFullYear(), today.getMonth(), 0);
    return { startDate: formatLocalYmd(first), endDate: formatLocalYmd(last) };
  }
  // Default: this_week (Monday to today)
  const dayOffset = (today.getDay() + 6) % 7;
  const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - dayOffset);
  return { startDate: formatLocalYmd(monday), endDate: formatLocalYmd(today) };
}

const initialWeekRange = computeDatePreset("this_week");

const state = {
  days: 7,
  datePreset: "this_week",
  startDate: initialWeekRange.startDate,
  endDate: initialWeekRange.endDate,
  department: "",
  departmentId: "",
  employeeId: "",
  orgFilterLabel: "",
  orgFilterTrees: [],
  orgFilterSearch: "",
  orgFilterCollapsedIds: new Set(),
  model: "",
  knownDepartments: new Set(),
  knownModels: [],
  trendMetric: "tokens",
  adminApiKey: localStorage.getItem(STORAGE_AUTH_KEY) || "",
  authRequired: false,
  loginRequired: true,
  authMethod: "none",
  currentUser: null,
  dismissedPwdWarn: false,
  activeView: "overview",
  selectedEnterpriseId: "",
  enterprises: [],
  overview: null,
  projects: [],
  projectTreeRows: [],
  projectSessionRows: [],
  projectTreeGroupMode: "project",
  projectTreeSearch: "",
  projectTreeCollapsed: new Set(),
  projectSessionExpanded: new Set(),
  projectDetailViewMode: "sessions",
  selectedProjectNode: null,
  projectDetailSeq: 0,
  employees: [],
  mcpConfig: null,
  personalMcpToken: "",
  activeMcpClient: "claude-code",
  activeMcpTransport: "http",
  landingOs: "darwin-arm64",
  guideOs: "darwin-arm64",
  orgTreeData: null,
  collapsedDeptIds: new Set(),
  ingestKeyRevealed: false,
  orgModalState: null,
  sharesBox: "received",
  sharesStage: "",
  sharesQuery: "",
  sharesUnackOnly: false,
  sharesList: [],
  sharesCounts: { received: 0, unacknowledged: 0, sent: 0 },
  selectedShareId: "",
  selectedShareDetail: null,
  shareDetailSeq: 0,
  shareColleagues: null,
  shareableSessions: [],
  shareModalState: null,
  pendingCliAuth: null,
  cliAuthSubmitting: false,
  toastTimer: null
};

const el = {
  landingPage: document.getElementById("landing-page"),
  btnOpenLogin: document.getElementById("btn-open-login"),
  btnHeroLogin: document.getElementById("btn-hero-login"),
  landingCmdInstall: document.getElementById("landing-cmd-install"),
  landingCmdLogin: document.getElementById("landing-cmd-login"),
  landingLoginNote: document.getElementById("landing-login-note"),

  appShell: document.getElementById("app-shell"),
  scopeBadge: document.getElementById("scope-badge"),
  mainViewTabs: document.getElementById("main-view-tabs"),
  enterpriseSwitcherWrap: document.getElementById("enterprise-switcher-wrap"),
  enterpriseSwitcher: document.getElementById("enterprise-switcher"),

  viewOverview: document.getElementById("view-overview"),
  viewShares: document.getElementById("view-shares"),
  viewOrg: document.getElementById("view-org"),
  viewGuide: document.getElementById("view-guide"),
  sharesUnreadBadge: document.getElementById("shares-unread-badge"),
  btnOpenCreateShare: document.getElementById("btn-open-create-share"),
  btnSharesMcpGuide: document.getElementById("btn-shares-mcp-guide"),
  sharesBoxTabs: document.getElementById("shares-box-tabs"),
  sharesBoxRecvCount: document.getElementById("shares-box-recv-count"),
  sharesBoxSentCount: document.getElementById("shares-box-sent-count"),
  sharesStageFilters: document.getElementById("shares-stage-filters"),
  sharesSearchInput: document.getElementById("shares-search-input"),
  btnSharesUnackToggle: document.getElementById("btn-shares-unack-toggle"),
  sharesList: document.getElementById("shares-list"),
  shareDetailPane: document.getElementById("share-detail-pane"),

  overviewScopePill: document.getElementById("overview-scope-pill"),
  overviewDeptFilterGroup: document.getElementById("overview-dept-filter-group"),
  orgPickerWrap: document.getElementById("org-picker-wrap"),
  btnOrgFilterTrigger: document.getElementById("btn-org-filter-trigger"),
  orgFilterLabel: document.getElementById("org-filter-label"),
  orgFilterPopover: document.getElementById("org-filter-popover"),
  orgFilterSearch: document.getElementById("org-filter-search"),
  btnOrgFilterAll: document.getElementById("btn-org-filter-all"),
  orgFilterTree: document.getElementById("org-filter-tree"),
  overviewDatePresets: document.getElementById("overview-date-presets"),
  filterStartDate: document.getElementById("filter-start-date"),
  filterEndDate: document.getElementById("filter-end-date"),
  modelFilter: document.getElementById("model-filter"),
  btnOverviewFilterReset: document.getElementById("btn-overview-filter-reset"),

  accountBar: document.getElementById("account-bar"),
  btnAccountMenu: document.getElementById("btn-account-menu"),
  accountAvatar: document.getElementById("account-avatar"),
  accountName: document.getElementById("account-name"),
  accountRoleLabel: document.getElementById("account-role-label"),
  accountDropdown: document.getElementById("account-dropdown"),
  dropdownUserName: document.getElementById("dropdown-user-name"),
  dropdownUserScope: document.getElementById("dropdown-user-scope"),
  btnChangePassword: document.getElementById("btn-change-password"),
  btnLogout: document.getElementById("btn-logout"),

  defaultPwdBanner: document.getElementById("default-pwd-banner"),
  btnBannerChangePwd: document.getElementById("btn-banner-change-pwd"),
  btnBannerDismiss: document.getElementById("btn-banner-dismiss"),

  healthPill: document.getElementById("health-pill"),
  healthText: document.getElementById("health-text"),
  btnRefresh: document.getElementById("btn-refresh"),
  btnAuth: document.getElementById("btn-auth"),
  btnMcpGuide: document.getElementById("btn-mcp-guide"),
  errorBanner: document.getElementById("error-banner"),
  errorBannerText: document.getElementById("error-banner-text"),
  btnErrorAuth: document.getElementById("btn-error-auth"),
  btnErrorRetry: document.getElementById("btn-error-retry"),
  emptyOnboarding: document.getElementById("empty-onboarding"),
  onboardingTitle: document.getElementById("onboarding-title"),
  onboardingDesc: document.getElementById("onboarding-desc"),
  btnOnboarding30d: document.getElementById("btn-onboarding-30d"),
  btnOnboardingGuide: document.getElementById("btn-onboarding-guide"),
  btnOnboardingMcp: document.getElementById("btn-onboarding-mcp"),

  kpiTokensValue: document.getElementById("kpi-tokens-value"),
  kpiTokensSub: document.getElementById("kpi-tokens-sub"),
  kpiCostValue: document.getElementById("kpi-cost-value"),
  kpiCostSub: document.getElementById("kpi-cost-sub"),
  kpiProjectsLabel: document.getElementById("kpi-projects-label"),
  kpiProjectsValue: document.getElementById("kpi-projects-value"),
  kpiProjectsSub: document.getElementById("kpi-projects-sub"),
  kpiEmployeesLabel: document.getElementById("kpi-employees-label"),
  kpiEmployeesValue: document.getElementById("kpi-employees-value"),
  kpiEmployeesSub: document.getElementById("kpi-employees-sub"),

  trendChartContainer: document.getElementById("trend-chart-container"),
  agentChartContainer: document.getElementById("agent-chart-container"),
  modelChartContainer: document.getElementById("model-chart-container"),

  projectsSectionTitle: document.getElementById("projects-section-title"),
  projectsCountBadge: document.getElementById("projects-count-badge"),
  projectTreeSearch: document.getElementById("project-tree-search"),
  projectTreeGroupToggle: document.getElementById("project-tree-group-toggle"),
  projectTreeList: document.getElementById("project-tree-list"),
  projectDetailPane: document.getElementById("project-detail-pane"),

  employeesSectionTitle: document.getElementById("employees-section-title"),
  employeesSectionDesc: document.getElementById("employees-section-desc"),
  employeesContainer: document.getElementById("employees-container"),
  employeesCountBadge: document.getElementById("employees-count-badge"),

  orgSuperBar: document.getElementById("org-super-bar"),
  btnCreateEnterprise: document.getElementById("btn-create-enterprise"),
  orgEnterpriseList: document.getElementById("org-enterprise-list"),
  orgEntName: document.getElementById("org-ent-name"),
  orgEntSlug: document.getElementById("org-ent-slug"),
  orgReadonlyBadge: document.getElementById("org-readonly-badge"),
  orgEntDesc: document.getElementById("org-ent-desc"),
  btnExpandAllTree: document.getElementById("btn-expand-all-tree"),
  btnCollapseAllTree: document.getElementById("btn-collapse-all-tree"),
  btnCreateRootDept: document.getElementById("btn-create-root-dept"),
  btnCreateOrgUser: document.getElementById("btn-create-org-user"),
  orgIngestBox: document.getElementById("org-ingest-box"),
  orgIngestKeyValue: document.getElementById("org-ingest-key-value"),
  btnToggleIngestKey: document.getElementById("btn-toggle-ingest-key"),
  btnCopyIngestKey: document.getElementById("btn-copy-ingest-key"),
  btnCopyIngestCmd: document.getElementById("btn-copy-ingest-cmd"),
  btnRotateIngestKey: document.getElementById("btn-rotate-ingest-key"),
  orgTreeSubtitle: document.getElementById("org-tree-subtitle"),
  orgTreeStats: document.getElementById("org-tree-stats"),
  orgTreeContainer: document.getElementById("org-tree-container"),
  orgUnassignedSection: document.getElementById("org-unassigned-section"),
  orgUnassignedCount: document.getElementById("org-unassigned-count"),
  orgUnassignedContainer: document.getElementById("org-unassigned-container"),

  guideCmdOnboard: document.getElementById("guide-cmd-onboard"),
  guideOnboardHint: document.getElementById("guide-onboard-hint"),
  guideCmdAddonUpdate: document.getElementById("guide-cmd-addon-update"),
  guideCmdAddonDoctor: document.getElementById("guide-cmd-addon-doctor"),
  guideCmdAddonSync: document.getElementById("guide-cmd-addon-sync"),
  guideCmdAddonInit: document.getElementById("guide-cmd-addon-init"),
  guideCmdAddonManage: document.getElementById("guide-cmd-addon-manage"),

  lastUpdated: document.getElementById("last-updated"),

  drawerBackdrop: document.getElementById("drawer-backdrop"),
  drawer: document.getElementById("detail-drawer"),
  drawerKicker: document.getElementById("drawer-kicker"),
  drawerTitle: document.getElementById("drawer-title"),
  drawerSubtitle: document.getElementById("drawer-subtitle"),
  drawerBody: document.getElementById("drawer-body"),
  btnDrawerClose: document.getElementById("btn-drawer-close"),

  modalBackdrop: document.getElementById("modal-backdrop"),
  loginModal: document.getElementById("login-modal"),
  btnLoginClose: document.getElementById("btn-login-close"),
  loginForm: document.getElementById("login-form"),
  loginUsername: document.getElementById("login-username"),
  loginPassword: document.getElementById("login-password"),
  loginError: document.getElementById("login-error"),
  btnLoginSubmit: document.getElementById("btn-login-submit"),
  loginApikeySection: document.getElementById("login-apikey-section"),
  btnToggleApikeyLogin: document.getElementById("btn-toggle-apikey-login"),
  loginApikeyForm: document.getElementById("login-apikey-form"),
  loginApikeyInput: document.getElementById("login-apikey-input"),
  cliLoginNotice: document.getElementById("cli-login-notice"),
  cliLoginNoticeCode: document.getElementById("cli-login-notice-code"),

  cliAuthModal: document.getElementById("cli-auth-modal"),
  btnCliClose: document.getElementById("btn-cli-close"),
  cliAuthError: document.getElementById("cli-auth-error"),
  cliAuthPendingBox: document.getElementById("cli-auth-pending-box"),
  cliAuthCodeDisplay: document.getElementById("cli-auth-code-display"),
  cliAuthUserInfo: document.getElementById("cli-auth-user-info"),
  btnCliCancel: document.getElementById("btn-cli-cancel"),
  btnCliApprove: document.getElementById("btn-cli-approve"),
  cliAuthSuccess: document.getElementById("cli-auth-success"),
  btnCliDone: document.getElementById("btn-cli-done"),

  mcpModal: document.getElementById("mcp-modal"),
  btnMcpClose: document.getElementById("btn-mcp-close"),
  mcpTokenBox: document.getElementById("mcp-token-box"),
  mcpScopeTag: document.getElementById("mcp-scope-tag"),
  btnRotateMcpToken: document.getElementById("btn-rotate-mcp-token"),
  mcpTokenResult: document.getElementById("mcp-token-result"),
  mcpGeneratedToken: document.getElementById("mcp-generated-token"),
  btnCopyMcpToken: document.getElementById("btn-copy-mcp-token"),
  mcpClientHint: document.getElementById("mcp-client-hint"),
  mcpTransportToggle: document.getElementById("mcp-transport-toggle"),
  mcpConfigCode: document.getElementById("mcp-config-code"),
  btnCopyMcp: document.getElementById("btn-copy-mcp"),

  authModal: document.getElementById("auth-modal"),
  btnAuthClose: document.getElementById("btn-auth-close"),
  authForm: document.getElementById("auth-form"),
  authKeyInput: document.getElementById("auth-key-input"),
  btnAuthClear: document.getElementById("btn-auth-clear"),

  passwordModal: document.getElementById("password-modal"),
  btnPasswordClose: document.getElementById("btn-password-close"),
  btnPasswordCancel: document.getElementById("btn-password-cancel"),
  passwordForm: document.getElementById("password-form"),
  pwdCurrent: document.getElementById("pwd-current"),
  pwdNext: document.getElementById("pwd-next"),
  pwdConfirm: document.getElementById("pwd-confirm"),
  pwdError: document.getElementById("pwd-error"),

  orgModal: document.getElementById("org-modal"),
  orgModalTitle: document.getElementById("org-modal-title"),
  orgModalSubtitle: document.getElementById("org-modal-subtitle"),
  btnOrgModalClose: document.getElementById("btn-org-modal-close"),
  btnOrgModalCancel: document.getElementById("btn-org-modal-cancel"),
  orgModalForm: document.getElementById("org-modal-form"),
  orgModalError: document.getElementById("org-modal-error"),
  orgModalFields: document.getElementById("org-modal-fields"),
  btnOrgModalSubmit: document.getElementById("btn-org-modal-submit"),

  shareModal: document.getElementById("share-modal"),
  shareModalTitle: document.getElementById("share-modal-title"),
  shareModalSubtitle: document.getElementById("share-modal-subtitle"),
  btnShareModalClose: document.getElementById("btn-share-modal-close"),
  btnShareModalCancel: document.getElementById("btn-share-modal-cancel"),
  shareModalForm: document.getElementById("share-modal-form"),
  shareModalError: document.getElementById("share-modal-error"),
  shareParentBanner: document.getElementById("share-parent-banner"),
  shareParentText: document.getElementById("share-parent-text"),
  shareSessionLockedCard: document.getElementById("share-session-locked-card"),
  shareLockedTitle: document.getElementById("share-locked-title"),
  shareLockedSub: document.getElementById("share-locked-sub"),
  btnShareChangeSession: document.getElementById("btn-share-change-session"),
  shareSessionPickerGroup: document.getElementById("share-session-picker-group"),
  shareSessionSelect: document.getElementById("share-session-select"),
  shareStagePills: document.getElementById("share-stage-pills"),
  shareTitleInput: document.getElementById("share-title-input"),
  shareNoteInput: document.getElementById("share-note-input"),
  shareRecipientSearch: document.getElementById("share-recipient-search"),
  shareSelectedChips: document.getElementById("share-selected-chips"),
  shareDeptOptions: document.getElementById("share-dept-options"),
  shareUserOptions: document.getElementById("share-user-options"),
  btnShareModalSubmit: document.getElementById("btn-share-modal-submit"),

  toast: document.getElementById("toast")
};

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function formatInt(value) {
  return Math.round(num(value)).toLocaleString("zh-CN");
}

function formatCompactTokens(value) {
  const n = num(value);
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}K`;
  return formatInt(n);
}

function formatUsd(value) {
  const n = num(value);
  if (n === 0) return "$0.00";
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(2)}K`;
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function parseProjectDisplay(projectKey, projectName) {
  const key = String(projectKey || "").trim();
  const rawName = String(projectName || key || "未命名项目").trim();
  const prefixMatch = rawName.match(/^临时会话\s*(?:[·•:\-：]\s*)?(.*)$/);
  const isTemp = key.startsWith("general:") || Boolean(prefixMatch);
  let label = prefixMatch ? String(prefixMatch[1] || "").trim() : rawName;
  if (!label) {
    label = isTemp ? "未命名会话" : (key || "未命名项目");
  }
  return { isTemp, label };
}

function renderTempBadge(large = false) {
  return `<span class="temp-badge${large ? " temp-badge-lg" : ""}">临时</span>`;
}

function formatDuration(ms) {
  const n = num(ms);
  if (n <= 0) return "";
  if (n < 1000) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(1)}s`;
}

function formatDateTime(iso) {
  if (!iso) return "--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
}

function formatRelativeTime(iso) {
  if (!iso) return "暂无记录";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const diffSec = Math.floor((Date.now() - d.getTime()) / 1000);
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 2592000) return `${Math.floor(diffSec / 86400)} 天前`;
  return formatDateTime(iso);
}

function formatShortDate(dateStr) {
  if (!dateStr) return "";
  const parts = String(dateStr).split("-");
  if (parts.length === 3) return `${parts[1]}/${parts[2]}`;
  return String(dateStr);
}

function getAgentMeta(agentType) {
  const key = String(agentType || "").toLowerCase();
  return AGENT_META[key] || {
    label: agentType || "未知智能体",
    color: "#64748b",
    cls: "agent-default"
  };
}

function renderAgentBadge(agentType) {
  const meta = getAgentMeta(agentType);
  return `<span class="agent-badge ${meta.cls}">${escapeHtml(meta.label)}</span>`;
}

function getAgentSvgInner(agentType) {
  switch (String(agentType || "").toLowerCase()) {
    case "antigravity":
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.5L18.5 19.5L12 15.5L5.5 19.5L12 3.5Z"/></svg>`;
    case "claude-code":
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 3v18M4.2 7.5l15.6 9M19.8 7.5l-15.6 9"/></svg>`;
    case "codex":
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="5 8 10 12 5 16"/><line x1="12" y1="16" x2="19" y2="16"/></svg>`;
    case "workbuddy":
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4a7.5 7.5 0 0 1 7.5 7.5c0 4.1-3.4 7.5-7.5 7.5H5.5L4 20.5V11.5A7.5 7.5 0 0 1 12 4z"/><circle cx="9.5" cy="11.5" r="0.9" fill="currentColor"/><circle cx="14.5" cy="11.5" r="0.9" fill="currentColor"/></svg>`;
    case "cursor":
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linejoin="round" aria-hidden="true"><path d="M5 3.5L18.5 10.5L12.4 12.6L10.3 18.7L5 3.5Z"/></svg>`;
    default:
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><circle cx="12" cy="12" r="5"/></svg>`;
  }
}

function renderAgentIcon(agentType) {
  const meta = getAgentMeta(agentType);
  return `<span class="agent-icon ${meta.cls}" title="${escapeHtml(meta.label)}" aria-label="${escapeHtml(meta.label)}">${getAgentSvgInner(agentType)}</span>`;
}

function renderAgentIcons(agentTypes) {
  const list = Array.isArray(agentTypes) ? agentTypes.filter(Boolean) : [];
  if (list.length === 0) return "";
  if (list.length === 1) return renderAgentIcon(list[0]);
  const labels = list.map((a) => getAgentMeta(a).label).join(" / ");
  const shown = list.slice(0, 3);
  const extra = list.length > 3 ? `<span class="agent-icon agent-default" title="${escapeHtml(labels)}">+${list.length - 3}</span>` : "";
  return `<span class="agent-icon-stack" title="${escapeHtml(labels)}" aria-label="${escapeHtml(labels)}">${shown.map((a) => renderAgentIcon(a)).join("")}${extra}</span>`;
}

function getCompactAvatarChar(name) {
  const text = String(name || "?").trim();
  if (!text) return "?";
  if (/[\u4e00-\u9fa5]/.test(text)) {
    return text.slice(-1);
  }
  return text.slice(0, 1).toUpperCase();
}

function getRoleLabel(role) {
  return ROLE_LABELS[role] || role || "成员";
}

function renderRoleBadge(role) {
  const cls = `role-${String(role || "employee").replace(/[^a-z0-9_]/gi, "")}`;
  return `<span class="role-badge ${cls}">${escapeHtml(getRoleLabel(role))}</span>`;
}

function getInitials(name) {
  const text = String(name || "?").trim();
  if (!text) return "?";
  if (/[\u4e00-\u9fa5]/.test(text)) {
    return text.slice(-2);
  }
  return text.slice(0, 2).toUpperCase();
}

function isSuperAdmin() {
  const role = state.currentUser?.role;
  return role === "super_admin" || role === "admin" || Boolean(state.currentUser?.permissions?.can_manage_enterprises);
}

function canManageOrg() {
  const role = state.currentUser?.role;
  return isSuperAdmin() || role === "org_admin" || Boolean(state.currentUser?.permissions?.can_manage_org);
}

function isPersonalOnly() {
  return state.currentUser?.role === "employee" || Boolean(state.currentUser?.permissions?.is_personal_only);
}

function getUserScopeLabel() {
  if (!state.currentUser) return "未登录";
  if (state.currentUser.scope_label) return state.currentUser.scope_label;
  const entName = state.currentUser.enterprise_name || "默认企业";
  if (isSuperAdmin()) return "全平台 · 全部企业";
  if (state.currentUser.role === "org_admin") return `${entName} · 全企业`;
  if (state.currentUser.role === "dept_admin") {
    return `${entName} · 仅${state.currentUser.department_name || "所管部门"}及下级部门`;
  }
  return `${entName} · 仅个人数据`;
}

function getServerOrigin() {
  if (window.location?.origin && window.location.origin !== "null") {
    return window.location.origin;
  }
  return "https://agent-reporter.modelpk.cn";
}

function showToast(message) {
  el.toast.textContent = message;
  el.toast.classList.remove("is-hidden");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    el.toast.classList.add("is-hidden");
  }, 2400);
}

async function copyText(text, successMsg = "已复制到剪贴板") {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    showToast(successMsg);
  } catch {
    showToast("复制失败，请手动选中文本复制");
  }
}

async function apiFetch(path, options = {}) {
  const headers = {
    Accept: "application/json",
    ...(options.headers || {})
  };
  if (state.adminApiKey) {
    headers.Authorization = `Bearer ${state.adminApiKey}`;
  }
  const res = await fetch(path, {
    ...options,
    headers,
    credentials: "same-origin"
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error(data?.error || data?.message || `请求失败 (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function withEnterpriseQuery(params) {
  if (isSuperAdmin() && state.selectedEnterpriseId) {
    params.set("enterprise_id", state.selectedEnterpriseId);
  }
  return params;
}

function withOverviewFilterQuery(params) {
  withEnterpriseQuery(params);
  if (state.startDate) {
    params.set("start_date", state.startDate);
  }
  if (state.endDate) {
    params.set("end_date", state.endDate);
  }
  params.set("tz_offset", String(new Date().getTimezoneOffset()));
  if (state.departmentId) {
    params.set("department_id", state.departmentId);
  } else if (state.department) {
    params.set("department", state.department);
  }
  if (state.employeeId) {
    params.set("employee_id", state.employeeId);
  }
  if (state.model) {
    params.set("model", state.model);
  }
  return params;
}

function setHealthStatus(status, label) {
  el.healthPill.classList.remove("status-loading", "status-ok", "status-err");
  el.healthPill.classList.add(status);
  el.healthText.textContent = label;
}

function showErrorBanner(message, isAuthError = false) {
  el.errorBannerText.textContent = message;
  el.errorBanner.classList.remove("is-hidden");
  el.btnErrorAuth.classList.toggle("is-hidden", !isAuthError);
}

function hideErrorBanner() {
  el.errorBanner.classList.add("is-hidden");
}

/* ==================== 未登录首页 & 插件安装指南渲染 ==================== */
function buildPluginCommands(os, opts = {}) {
  const serverUrl = opts.serverUrl || "https://agent-reporter.modelpk.cn";
  const orgSlug = opts.orgSlug || "<企业标识>";
  const ingestKey = opts.ingestKey || "<企业ingest_key>";
  const employeeId = opts.employeeId || "emp-001";
  const employeeName = opts.employeeName || "张伟";
  const email = opts.email || "zhangwei@geekcloud.cn";
  const department = opts.department || "平台架构组";

  const unixBins = {
    "darwin-arm64": "agent-reporter-darwin-arm64",
    "darwin-amd64": "agent-reporter-darwin-amd64",
    "linux-amd64": "agent-reporter-linux-amd64"
  };

  if (os === "windows") {
    const binPath = "$env:LOCALAPPDATA\\agent-reporter.exe";
    return {
      onboard: `Invoke-WebRequest -Uri "${serverUrl}/downloads/agent-reporter-windows-amd64.exe" -OutFile "${binPath}"; & "${binPath}" install --targets all; & "${binPath}" login --server ${serverUrl}`,
      onboardHint: "提示：若终端尚未将 %LOCALAPPDATA% 加入 PATH，可直接通过完整路径执行上述 Addon 命令；后续如需使用短命令，可将该目录加入环境变量 PATH。",
      addonUpdate: [
        `# 检查是否有新版本`,
        `& "${binPath}" update --check`,
        `# 下载校验 SHA-256 并自动升级`,
        `& "${binPath}" update`
      ].join("\n"),
      addonDoctor: [
        `& "${binPath}" doctor`,
        `& "${binPath}" flush`
      ].join("\n"),
      addonSync: [
        `# 重新扫描并上传本地最近 30 天（或自定义天数）记录`,
        `& "${binPath}" sync --days 30`
      ].join("\n"),
      addonInit: [
        `& "${binPath}" init \``,
        `  --server ${serverUrl} \``,
        `  --org ${orgSlug} \``,
        `  --token ${ingestKey} \``,
        `  --employee-id ${employeeId} \``,
        `  --employee-name "${employeeName}" \``,
        `  --email "${email}" \``,
        `  --department "${department}"`,
        `& "${binPath}" install --targets all`
      ].join("\n"),
      addonManage: [
        `# 仅注入指定工具 Hook（可选: claude, codex, antigravity, workbuddy, cursor）`,
        `& "${binPath}" install --targets claude,codex`,
        `# 卸载全部已注入 Hook`,
        `& "${binPath}" uninstall --targets all`
      ].join("\n")
    };
  }

  const binName = unixBins[os] || unixBins["darwin-arm64"];
  const binPath = "~/.local/bin/agent-reporter";
  return {
    onboard: `mkdir -p ~/.local/bin && curl -fsSL ${serverUrl}/downloads/${binName} -o ${binPath} && chmod +x ${binPath} && ${binPath} install --targets all && ${binPath} login --server ${serverUrl}`,
    onboardHint: "提示：安装目录为 ~/.local/bin（无需 sudo）；若常用 shell 尚未包含 ~/.local/bin，可使用完整路径执行命令或将其加入 PATH。",
    addonUpdate: [
      "# 检查是否有新版本",
      `${binPath} update --check`,
      "# 下载校验 SHA-256 并自动升级",
      `${binPath} update`
    ].join("\n"),
    addonDoctor: [
      `${binPath} doctor`,
      `${binPath} flush`
    ].join("\n"),
    addonSync: [
      "# 重新扫描并上传本地最近 30 天（或自定义天数）记录",
      `${binPath} sync --days 30`
    ].join("\n"),
    addonInit: [
      `${binPath} init \\`,
      `  --server ${serverUrl} \\`,
      `  --org ${orgSlug} \\`,
      `  --token ${ingestKey} \\`,
      `  --employee-id ${employeeId} \\`,
      `  --employee-name "${employeeName}" \\`,
      `  --email "${email}" \\`,
      `  --department "${department}"`,
      `${binPath} install --targets all`
    ].join("\n"),
    addonManage: [
      "# 仅注入指定工具 Hook（可选: claude, codex, antigravity, workbuddy, cursor）",
      `${binPath} install --targets claude,codex`,
      "# 卸载全部已注入 Hook",
      `${binPath} uninstall --targets all`
    ].join("\n")
  };
}

function getLandingServerUrl() {
  const host = window.location.hostname;
  if (!host || host === "localhost" || host === "127.0.0.1") {
    return "https://agent-reporter.modelpk.cn";
  }
  return window.location.origin;
}

function buildLandingTerminalCommands(os) {
  const serverUrl = getLandingServerUrl();
  const unixBins = {
    "darwin-arm64": "agent-reporter-darwin-arm64",
    "darwin-amd64": "agent-reporter-darwin-amd64",
    "linux-amd64": "agent-reporter-linux-amd64"
  };

  if (os === "windows") {
    return {
      install: `Invoke-WebRequest -Uri "${serverUrl}/downloads/agent-reporter-windows-amd64.exe" -OutFile ".\\agent-reporter.exe"; .\\agent-reporter.exe install --targets all`,
      login: ".\\agent-reporter.exe login",
      noteHtml:
        "在 PowerShell 执行后将自动打开浏览器确认授权 → 导入个人 API Key（<code>mr_pat_*</code>）→ 自动扫描并上传本地最近 30 天历史 Session。"
    };
  }

  const binName = unixBins[os] || unixBins["darwin-arm64"];
  return {
    install: `mkdir -p ~/.local/bin && curl -fsSL ${serverUrl}/downloads/${binName} -o ~/.local/bin/agent-reporter && chmod +x ~/.local/bin/agent-reporter && ~/.local/bin/agent-reporter install --targets all`,
    login: "~/.local/bin/agent-reporter login",
    noteHtml:
      "执行后自动打开网页登录确认 → 导入您的个人 API Key（<code>mr_pat_*</code>）→ 自动扫描并上传本地最近 30 天历史 Session。"
  };
}

function renderLandingQuickstart() {
  const cmds = buildLandingTerminalCommands(state.landingOs);
  if (el.landingCmdInstall) {
    el.landingCmdInstall.textContent = cmds.install;
  }
  if (el.landingCmdLogin) {
    el.landingCmdLogin.textContent = cmds.login;
  }
  if (el.landingLoginNote) {
    el.landingLoginNote.innerHTML = cmds.noteHtml;
  }

  document.querySelectorAll(".landing-os-btn").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.os === state.landingOs);
  });
}

function renderLoggedInGuide() {
  const user = state.currentUser || {};
  const activeEnt =
    state.enterprises.find((e) => e.id === (state.selectedEnterpriseId || user.enterprise_id)) ||
    state.orgTreeData?.enterprise ||
    {};
  const cmds = buildPluginCommands(state.guideOs, {
    serverUrl: getServerOrigin(),
    orgSlug: activeEnt.slug || user.enterprise_slug || "default",
    ingestKey: activeEnt.ingest_key || "<请向企业管理员获取 ingest_key>",
    employeeId: user.employee_id || user.username || "emp-001",
    employeeName: user.display_name || user.username || "开发者",
    email: user.email || `${user.username || "dev"}@example.com`,
    department: user.department_name || "研发部"
  });

  if (el.guideCmdOnboard) el.guideCmdOnboard.textContent = cmds.onboard;
  if (el.guideOnboardHint) el.guideOnboardHint.textContent = cmds.onboardHint;
  if (el.guideCmdAddonUpdate) el.guideCmdAddonUpdate.textContent = cmds.addonUpdate;
  if (el.guideCmdAddonDoctor) el.guideCmdAddonDoctor.textContent = cmds.addonDoctor;
  if (el.guideCmdAddonSync) el.guideCmdAddonSync.textContent = cmds.addonSync;
  if (el.guideCmdAddonInit) el.guideCmdAddonInit.textContent = cmds.addonInit;
  if (el.guideCmdAddonManage) el.guideCmdAddonManage.textContent = cmds.addonManage;

  document.querySelectorAll(".guide-os-btn").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.os === state.guideOs);
  });
}

/* ==================== 页面与弹窗切换 ==================== */
function showLandingPage() {
  closeDrawer();
  closeModals();
  el.accountDropdown.classList.add("is-hidden");
  el.btnAccountMenu.setAttribute("aria-expanded", "false");
  el.appShell.classList.add("is-hidden");
  el.landingPage.classList.remove("is-hidden");
  renderLandingQuickstart();
}

function showDashboardShell() {
  el.landingPage.classList.add("is-hidden");
  el.appShell.classList.remove("is-hidden");
  updateAccountAndScopeUI();
  switchView(state.activeView || "overview", { skipLoad: true });
}

function parseCliAuthFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const requestId = (params.get("cli_auth") || "").trim();
  const userCode = (params.get("code") || "").trim();
  if (requestId) {
    state.pendingCliAuth = { requestId, userCode };
  }
}

function clearCliAuthQuery() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("cli_auth") && !url.searchParams.has("code")) return;
  url.searchParams.delete("cli_auth");
  url.searchParams.delete("code");
  const clean = `${url.pathname}${url.searchParams.toString() ? `?${url.searchParams.toString()}` : ""}${url.hash}`;
  window.history.replaceState({}, "", clean);
}

function openLoginModal(errorMsg = "") {
  closeModals();
  el.modalBackdrop.classList.remove("is-hidden");
  el.loginModal.classList.remove("is-hidden");
  if (state.pendingCliAuth) {
    el.cliLoginNoticeCode.textContent = state.pendingCliAuth.userCode || "--";
    el.cliLoginNotice.classList.remove("is-hidden");
  } else {
    el.cliLoginNotice.classList.add("is-hidden");
  }
  if (errorMsg) {
    el.loginError.textContent = errorMsg;
    el.loginError.classList.remove("is-hidden");
  } else {
    el.loginError.classList.add("is-hidden");
  }
  el.loginUsername.focus();
}

function closeModals() {
  el.modalBackdrop.classList.add("is-hidden");
  el.loginModal.classList.add("is-hidden");
  el.mcpModal.classList.add("is-hidden");
  el.authModal.classList.add("is-hidden");
  el.passwordModal.classList.add("is-hidden");
  el.orgModal.classList.add("is-hidden");
  if (el.shareModal) el.shareModal.classList.add("is-hidden");
  el.cliAuthModal.classList.add("is-hidden");
}

function setCliAuthError(msg) {
  if (msg) {
    el.cliAuthError.textContent = msg;
    el.cliAuthError.classList.remove("is-hidden");
  } else {
    el.cliAuthError.textContent = "";
    el.cliAuthError.classList.add("is-hidden");
  }
}

async function openCliAuthModal() {
  const pending = state.pendingCliAuth;
  if (!pending?.requestId) return;

  closeModals();
  el.modalBackdrop.classList.remove("is-hidden");
  el.cliAuthModal.classList.remove("is-hidden");
  el.cliAuthPendingBox.classList.remove("is-hidden");
  el.cliAuthSuccess.classList.add("is-hidden");
  setCliAuthError("");
  el.btnCliApprove.disabled = false;

  const user = state.currentUser || {};
  const displayName = user.display_name || user.username || "当前用户";
  const username = user.username || "";
  const enterpriseName = user.enterprise_name || (isSuperAdmin() ? "全平台" : "默认企业");

  el.cliAuthCodeDisplay.textContent = pending.userCode || "--";
  el.cliAuthUserInfo.textContent = `当前登录账号：${displayName}${username ? ` (${username})` : ""} · ${enterpriseName}`;

  if (state.authMethod !== "session") {
    setCliAuthError("请使用账号密码登录后再授权终端");
    el.btnCliApprove.disabled = true;
    return;
  }

  try {
    const meta = await apiFetch(`/api/auth/cli/status?request_id=${encodeURIComponent(pending.requestId)}`);
    if (meta?.user_code) {
      pending.userCode = meta.user_code;
      el.cliAuthCodeDisplay.textContent = meta.user_code;
    }
    if (meta?.status !== "pending") {
      setCliAuthError("该终端授权请求已过期或已完成，请在终端重新执行 agent-reporter login");
      el.btnCliApprove.disabled = true;
    }
  } catch (err) {
    setCliAuthError(err.message || "授权请求不存在或已过期，请在终端重新执行 agent-reporter login");
    el.btnCliApprove.disabled = true;
  }
}

async function handleCliApprove() {
  const pending = state.pendingCliAuth;
  if (state.cliAuthSubmitting || !pending?.requestId) return;

  state.cliAuthSubmitting = true;
  el.btnCliApprove.disabled = true;
  setCliAuthError("");

  try {
    await apiFetch("/api/auth/cli/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        request_id: pending.requestId,
        user_code: pending.userCode || el.cliAuthCodeDisplay.textContent.trim()
      })
    });
    el.cliAuthPendingBox.classList.add("is-hidden");
    el.cliAuthSuccess.classList.remove("is-hidden");
    state.pendingCliAuth = null;
    clearCliAuthQuery();
    showToast("已成功授权本地终端并签发个人 API Key");
  } catch (err) {
    setCliAuthError(err.message || "授权失败，请重试");
    el.btnCliApprove.disabled = false;
  } finally {
    state.cliAuthSubmitting = false;
  }
}

function updateAccountAndScopeUI() {
  const user = state.currentUser;
  const showAccount = Boolean(user && (state.authMethod === "session" || state.authMethod === "api_key"));
  el.accountBar.classList.toggle("is-hidden", !showAccount);

  const scopeLabel = getUserScopeLabel();
  el.scopeBadge.textContent = scopeLabel;

  if (showAccount) {
    const displayName = user.display_name || user.username || "管理员";
    el.accountAvatar.textContent = getInitials(displayName);
    el.accountName.textContent = displayName;
    el.accountRoleLabel.textContent = getRoleLabel(user.role);
    el.dropdownUserName.textContent = `${displayName} (${user.username || ""})`;
    el.dropdownUserScope.textContent = scopeLabel;
    el.btnChangePassword.classList.toggle("is-hidden", state.authMethod !== "session");
    el.btnLogout.classList.toggle("is-hidden", state.authMethod !== "session" && state.authMethod !== "api_key");
  }

  const showPwdWarn = Boolean(
    state.authMethod === "session" && user?.must_change_password && !state.dismissedPwdWarn
  );
  el.defaultPwdBanner.classList.toggle("is-hidden", !showPwdWarn);

  // 企业切换器仅 super_admin 可见
  el.enterpriseSwitcherWrap.classList.toggle("is-hidden", !isSuperAdmin());

  // Overview 个人视角 vs 团队视角文案与部门筛选项适配
  if (el.overviewDeptFilterGroup) {
    el.overviewDeptFilterGroup.classList.toggle("is-hidden", isPersonalOnly());
  }
  if (isPersonalOnly()) {
    el.kpiProjectsLabel.textContent = "我参与的项目";
    el.kpiEmployeesLabel.textContent = "我的交互与会话";
    el.projectsSectionTitle.textContent = "我参与的项目进度";
    el.employeesSectionTitle.textContent = "我的 AI 使用概况";
    el.employeesSectionDesc.textContent = "查看您个人的常用智能体、参与项目数与最新工作摘要，点击展开详细轨迹";
  } else {
    el.kpiProjectsLabel.textContent = "活跃项目数";
    el.kpiEmployeesLabel.textContent = "活跃员工与交互轮次";
    el.projectsSectionTitle.textContent = "项目进度看板";
    el.employeesSectionTitle.textContent = "员工动态面板";
    el.employeesSectionDesc.textContent = "查看当前筛选范围内成员 AI 使用偏好、参与项目数与最新工作摘要，点击查看详细轨迹";
  }

  el.overviewScopePill.textContent = scopeLabel;
}

function switchView(viewName, { skipLoad = false } = {}) {
  state.activeView = viewName;
  el.mainViewTabs.querySelectorAll(".view-tab-btn").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.view === viewName);
  });

  el.viewOverview.classList.toggle("is-hidden", viewName !== "overview");
  if (el.viewShares) el.viewShares.classList.toggle("is-hidden", viewName !== "shares");
  el.viewOrg.classList.toggle("is-hidden", viewName !== "org");
  el.viewGuide.classList.toggle("is-hidden", viewName !== "guide");

  if (skipLoad) return;

  if (viewName === "overview") {
    loadDashboard();
  } else if (viewName === "shares") {
    loadSharesView();
  } else if (viewName === "org") {
    loadOrgView();
  } else if (viewName === "guide") {
    renderLoggedInGuide();
  }
}

/* ==================== Overview KPI & SVG 图表渲染（保留不重叠布局） ==================== */
const DATE_PRESET_LABELS = {
  today: "今天",
  yesterday: "昨天",
  this_week: "本周",
  this_month: "本月",
  last_month: "上月"
};

function getActiveDateRangeLabel() {
  if (state.datePreset && DATE_PRESET_LABELS[state.datePreset]) {
    return DATE_PRESET_LABELS[state.datePreset];
  }
  if (state.startDate && state.endDate) {
    if (state.startDate === state.endDate) {
      return formatShortDate(state.startDate);
    }
    return `${formatShortDate(state.startDate)} ~ ${formatShortDate(state.endDate)}`;
  }
  return `近 ${state.days} 天`;
}

function syncDateFilterUI() {
  if (el.filterStartDate) el.filterStartDate.value = state.startDate || "";
  if (el.filterEndDate) el.filterEndDate.value = state.endDate || "";
  if (el.overviewDatePresets) {
    el.overviewDatePresets.querySelectorAll(".seg-btn").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.preset === state.datePreset);
    });
  }
}

function renderKpis(overview) {
  const s = overview?.summary || {};
  const totalTokens = num(s.total_tokens);
  const inputTokens = num(s.input_tokens);
  const outputTokens = num(s.output_tokens);
  const cacheRead = num(s.cache_read_tokens);
  const cacheCreation = num(s.cache_creation_tokens);
  const reasoning = num(s.reasoning_tokens);
  const cost = num(s.estimated_cost_usd);
  const projects = num(s.active_projects);
  const employees = num(s.active_employees);
  const events = num(s.total_events);
  const sessions = num(s.total_sessions);
  const rangeLabel = getActiveDateRangeLabel();

  el.kpiTokensValue.textContent = formatCompactTokens(totalTokens);
  el.kpiTokensValue.title = `精确总计: ${formatInt(totalTokens)} tokens`;

  const tokenParts = [
    `输入 ${formatCompactTokens(inputTokens)}`,
    `输出 ${formatCompactTokens(outputTokens)}`,
    `缓存读取 ${formatCompactTokens(cacheRead)}`
  ];
  if (cacheCreation > 0) tokenParts.push(`缓存写入 ${formatCompactTokens(cacheCreation)}`);
  if (reasoning > 0) tokenParts.push(`推理 ${formatCompactTokens(reasoning)}`);
  el.kpiTokensSub.textContent = tokenParts.join(" · ");

  el.kpiCostValue.textContent = formatUsd(cost);
  const avgPerEvent = events > 0 ? cost / events : 0;
  el.kpiCostSub.textContent = events > 0
    ? `平均每次交互 ${formatUsd(avgPerEvent)} · ${rangeLabel}`
    : "按模型官方单价实时估算";

  el.kpiProjectsValue.textContent = formatInt(projects);
  el.kpiProjectsSub.textContent = projects > 0
    ? `平均每项目 ${Math.round(events / projects)} 次交互`
    : "统计周期内暂无活跃项目";

  el.kpiEmployeesValue.textContent = isPersonalOnly()
    ? `${formatInt(events)} 次`
    : `${formatInt(employees)} 人`;
  el.kpiEmployeesSub.textContent = isPersonalOnly()
    ? `共 ${formatInt(sessions)} 个会话 · ${rangeLabel}`
    : `${formatInt(events)} 次交互 · ${formatInt(sessions)} 个会话`;
}

function getTrendMetricValue(item, metric) {
  if (metric === "events") return num(item.total_events ?? item.events);
  if (metric === "cost") return num(item.estimated_cost_usd ?? item.cost_usd);
  return num(item.total_tokens ?? item.tokens);
}

function formatTrendValue(val, metric) {
  if (metric === "events") return `${formatInt(val)}`;
  if (metric === "cost") return formatUsd(val);
  return formatCompactTokens(val);
}

function renderTrendChart(dailyTrend) {
  const list = Array.isArray(dailyTrend) ? dailyTrend : [];
  if (list.length === 0) {
    el.trendChartContainer.innerHTML = `<div class="chart-empty">当前时间窗口内暂无每日趋势数据</div>`;
    return;
  }

  const metric = state.trendMetric;
  const width = 780;
  const height = 240;
  const pad = { top: 24, right: 20, bottom: 36, left: 58 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const values = list.map((d) => getTrendMetricValue(d, metric));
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
        stroke="#e2e8f0" stroke-dasharray="${i === 0 ? "none" : "3 3"}" />
      <text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#64748b" font-size="11">
        ${escapeHtml(formatTrendValue(tickVal, metric))}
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
          rx="4" fill="url(#trend-bar-grad)" opacity="0.88" style="pointer-events:none" />
        <circle cx="${cx.toFixed(1)}" cy="${y.toFixed(1)}" r="3.2" fill="#1d4ed8" stroke="#ffffff" stroke-width="1.5"
          style="pointer-events:none" />
        ${showValLabel ? `<text x="${cx.toFixed(1)}" y="${Math.max(12, y - 7).toFixed(1)}" text-anchor="middle" fill="#334155" font-size="10" font-weight="600" style="pointer-events:none">${escapeHtml(formatTrendValue(val, metric))}</text>` : ""}
        ${showXLabel ? `<text x="${cx.toFixed(1)}" y="${height - 10}" text-anchor="middle" fill="#64748b" font-size="11">${escapeHtml(dateText)}</text>` : ""}
      </g>
    `);
  });

  const polyline = list.length > 1
    ? `<polyline fill="none" stroke="#1d4ed8" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${linePoints.join(" ")}" style="pointer-events:none" />`
    : "";

  el.trendChartContainer.innerHTML = `
    <svg class="svg-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="每日趋势图">
      <defs>
        <linearGradient id="trend-bar-grad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#3b82f6" />
          <stop offset="100%" stop-color="#93c5fd" />
        </linearGradient>
      </defs>
      ${gridLines.join("")}
      ${bars.join("")}
      ${polyline}
    </svg>
    <div id="trend-tooltip" class="chart-tooltip is-hidden"></div>
  `;

  const tooltip = document.getElementById("trend-tooltip");
  const svgEl = el.trendChartContainer.querySelector("svg");
  const groups = el.trendChartContainer.querySelectorAll(".trend-bar-group");

  groups.forEach((g) => {
    g.addEventListener("mouseenter", () => {
      const idx = Number(g.dataset.index);
      const item = list[idx];
      if (!item) return;
      const tokens = num(item.total_tokens ?? item.tokens);
      const events = num(item.total_events ?? item.events);
      const cost = num(item.estimated_cost_usd ?? item.cost_usd);
      const dateStr = item.date || item.day || "";

      tooltip.innerHTML = `
        <div class="chart-tooltip-title">${escapeHtml(dateStr)}</div>
        <div>Token：<strong>${escapeHtml(formatInt(tokens))}</strong></div>
        <div>交互：<strong>${escapeHtml(formatInt(events))}</strong> 次</div>
        <div>费用：<strong>${escapeHtml(formatUsd(cost))}</strong></div>
      `;

      const rect = svgEl.getBoundingClientRect();
      const cx = (pad.left + step * idx + step / 2) / width;
      const val = values[idx];
      const yRatio = (pad.top + plotH - (val / maxVal) * plotH) / height;

      tooltip.style.left = `${Math.min(Math.max(cx * rect.width, 75), rect.width - 75)}px`;
      tooltip.style.top = `${Math.max(yRatio * rect.height, 64)}px`;
      tooltip.classList.remove("is-hidden");
    });

    g.addEventListener("mouseleave", () => {
      tooltip.classList.add("is-hidden");
    });
  });
}

function renderAgentChart(byAgent) {
  const list = Array.isArray(byAgent) ? byAgent : [];
  if (list.length === 0) {
    el.agentChartContainer.innerHTML = `<div class="chart-empty">暂无智能体分布数据</div>`;
    return;
  }

  const totalTokens = list.reduce((acc, item) => acc + num(item.total_tokens ?? item.tokens), 0);
  const totalEvents = list.reduce((acc, item) => acc + num(item.total_events ?? item.events), 0);
  const useEvents = totalTokens === 0;
  const total = useEvents ? totalEvents : totalTokens;

  const r = 58;
  const cx = 84;
  const cy = 84;
  const circumference = 2 * Math.PI * r;
  let offset = 0;

  const circles = list.map((item) => {
    const val = num(useEvents ? (item.total_events ?? item.events) : (item.total_tokens ?? item.tokens));
    const ratio = total > 0 ? val / total : 0;
    const len = ratio * circumference;
    const meta = getAgentMeta(item.agent_type || item.agent);
    const slice = `
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${meta.color}" stroke-width="22"
        stroke-dasharray="${len.toFixed(2)} ${circumference.toFixed(2)}"
        stroke-dashoffset="${(-offset).toFixed(2)}"
        transform="rotate(-90 ${cx} ${cy})" />
    `;
    offset += len;
    return slice;
  });

  const legend = list.map((item) => {
    const agent = item.agent_type || item.agent;
    const meta = getAgentMeta(agent);
    const tokens = num(item.total_tokens ?? item.tokens);
    const events = num(item.total_events ?? item.events);
    const val = useEvents ? events : tokens;
    const pct = total > 0 ? ((val / total) * 100).toFixed(1) : "0.0";

    return `
      <div class="legend-item">
        <div class="legend-left">
          <span class="legend-swatch" style="background:${meta.color}"></span>
          ${renderAgentBadge(agent)}
        </div>
        <div class="legend-right">
          <span>${escapeHtml(formatCompactTokens(tokens))}</span>
          <span>${escapeHtml(formatInt(events))} 次</span>
          <strong>${pct}%</strong>
        </div>
      </div>
    `;
  });

  el.agentChartContainer.innerHTML = `
    <div class="donut-layout">
      <div class="donut-wrap">
        <svg width="168" height="168" viewBox="0 0 168 168" role="img" aria-label="智能体占比环形图">
          <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#f1f5f9" stroke-width="22" />
          ${circles.join("")}
          <text x="${cx}" y="${cy - 4}" text-anchor="middle" fill="#0f172a" font-size="16" font-weight="700">
            ${escapeHtml(useEvents ? formatInt(totalEvents) : formatCompactTokens(totalTokens))}
          </text>
          <text x="${cx}" y="${cy + 14}" text-anchor="middle" fill="#64748b" font-size="11">
            ${useEvents ? "总交互" : "总 Token"}
          </text>
        </svg>
      </div>
      <div class="legend-list">${legend.join("")}</div>
    </div>
  `;
}

function renderModelChart(byModel) {
  const list = Array.isArray(byModel) ? byModel.slice(0, 7) : [];
  if (list.length === 0) {
    el.modelChartContainer.innerHTML = `<div class="chart-empty">暂无模型消耗分布数据</div>`;
    return;
  }

  const maxTokens = Math.max(...list.map((m) => num(m.total_tokens ?? m.tokens)), 1);
  const totalTokens = list.reduce((acc, m) => acc + num(m.total_tokens ?? m.tokens), 0);

  const rows = list.map((item, idx) => {
    const modelName = item.model || "unknown";
    const tokens = num(item.total_tokens ?? item.tokens);
    const events = num(item.total_events ?? item.events);
    const cost = num(item.estimated_cost_usd ?? item.cost_usd);
    const widthPct = Math.max(4, (tokens / maxTokens) * 100);
    const sharePct = totalTokens > 0 ? ((tokens / totalTokens) * 100).toFixed(1) : "0.0";
    const color = MODEL_COLORS[idx % MODEL_COLORS.length];

    return `
      <div class="model-bar-row">
        <div class="model-bar-meta">
          <span class="model-name">${escapeHtml(modelName)}</span>
          <span class="model-stats">${escapeHtml(formatCompactTokens(tokens))} (${sharePct}%) · ${escapeHtml(formatInt(events))} 次 · ${escapeHtml(formatUsd(cost))}</span>
        </div>
        <div class="model-bar-track">
          <div class="model-bar-fill" style="width:${widthPct.toFixed(1)}%; background:${color}"></div>
        </div>
      </div>
    `;
  });

  el.modelChartContainer.innerHTML = `<div class="model-bars">${rows.join("")}</div>`;
}

function buildProjectAgentItems(rows) {
  const map = new Map();
  for (const r of rows) {
    const agent = r.agent_type || "unknown";
    if (!map.has(agent)) {
      map.set(agent, {
        agent_type: agent,
        total_events: 0,
        total_tokens: 0,
        estimated_cost_usd: 0,
        last_activity_at: r.last_activity_at || ""
      });
    }
    const item = map.get(agent);
    item.total_events += num(r.total_events);
    item.total_tokens += num(r.total_tokens);
    item.estimated_cost_usd += num(r.estimated_cost_usd);
    if ((r.last_activity_at || "") > item.last_activity_at) {
      item.last_activity_at = r.last_activity_at || "";
    }
  }
  return Array.from(map.values()).sort(
    (a, b) => (b.last_activity_at || "").localeCompare(a.last_activity_at || "") || b.total_tokens - a.total_tokens
  );
}

function buildProjectSessionIndex(sessionRows) {
  const rows = Array.isArray(sessionRows) ? [...sessionRows] : [];
  rows.sort((a, b) => (b.last_activity_at || "").localeCompare(a.last_activity_at || "") || num(b.total_tokens) - num(a.total_tokens));
  const byAll = new Map();
  const add = (k, s) => {
    if (!byAll.has(k)) byAll.set(k, []);
    byAll.get(k).push(s);
  };
  for (const s of rows) {
    const dept = s.department || "未分配部门";
    const emp = s.employee_id || "unknown";
    const pk = s.project_key || "";
    const ag = s.agent_type || "unknown";
    add(`4:${dept}\0${emp}\0${pk}\0${ag}`, s);
    add(`3:${dept}\0${emp}\0${pk}`, s);
    add(`2:${pk}\0${ag}`, s);
    add(`1:${pk}`, s);
  }
  return byAll;
}

function getScopedSessions(projectKey, { department = "", employeeId = "", agent = "", sessionIndex = null } = {}) {
  if (sessionIndex) {
    if (department && employeeId && agent) return sessionIndex.get(`4:${department}\0${employeeId}\0${projectKey}\0${agent}`) || [];
    if (department && employeeId) return sessionIndex.get(`3:${department}\0${employeeId}\0${projectKey}`) || [];
    if (!department && !employeeId && agent) return sessionIndex.get(`2:${projectKey}\0${agent}`) || [];
    if (!department && !employeeId && !agent) return sessionIndex.get(`1:${projectKey}`) || [];
  }
  const rows = Array.isArray(state.projectSessionRows) ? state.projectSessionRows : [];
  return rows
    .filter((s) => {
      if (s.project_key !== projectKey) return false;
      if (department && (s.department || "未分配部门") !== department) return false;
      if (employeeId && (s.employee_id || "unknown") !== employeeId) return false;
      if (agent && (s.agent_type || "unknown") !== agent) return false;
      return true;
    })
    .sort((a, b) => (b.last_activity_at || "").localeCompare(a.last_activity_at || "") || num(b.total_tokens) - num(a.total_tokens));
}

function buildProjectBucketsFromRows(rows, groupMode, searchQuery, extraMatchFn = null, scopeCtx = {}) {
  const q = String(searchQuery || "").trim().toLowerCase();
  const { department = "", employeeId = "", sessionIndex = null } = scopeCtx;

  if (groupMode === "agent") {
    const agentMap = new Map();
    for (const r of rows) {
      const agent = r.agent_type || "unknown";
      const agentLabel = getAgentMeta(agent).label;
      const pk = r.project_key || "";
      const projectSessions = pk.startsWith("general:")
        ? []
        : getScopedSessions(pk, { department, employeeId, agent, sessionIndex });

      let visibleSessions = projectSessions;
      if (q) {
        const directHit =
          (extraMatchFn && extraMatchFn()) ||
          agent.toLowerCase().includes(q) ||
          agentLabel.toLowerCase().includes(q) ||
          String(r.project_name || "").toLowerCase().includes(q) ||
          pk.toLowerCase().includes(q);
        const matchedSessions = projectSessions.filter(
          (s) =>
            String(s.session_title || "").toLowerCase().includes(q) ||
            String(s.session_id || "").toLowerCase().includes(q)
        );
        if (!directHit && matchedSessions.length === 0) continue;
        if (!directHit && matchedSessions.length > 0) {
          visibleSessions = matchedSessions;
        }
      }
      if (!agentMap.has(agent)) {
        agentMap.set(agent, {
          agent_type: agent,
          total_events: 0,
          total_tokens: 0,
          last_activity_at: r.last_activity_at || "",
          projectsMap: new Map()
        });
      }
      const ag = agentMap.get(agent);
      ag.total_events += num(r.total_events);
      ag.total_tokens += num(r.total_tokens);
      if ((r.last_activity_at || "") > ag.last_activity_at) {
        ag.last_activity_at = r.last_activity_at || "";
      }

      if (!ag.projectsMap.has(pk)) {
        ag.projectsMap.set(pk, {
          project_key: pk,
          project_name: r.project_name || pk,
          git_branch: r.git_branch || "",
          total_events: 0,
          total_tokens: 0,
          total_sessions: num(r.total_sessions) || visibleSessions.length,
          last_activity_at: r.last_activity_at || "",
          sessions: visibleSessions
        });
      }
      const p = ag.projectsMap.get(pk);
      p.total_events += num(r.total_events);
      p.total_tokens += num(r.total_tokens);
      if ((r.last_activity_at || "") > p.last_activity_at) {
        p.last_activity_at = r.last_activity_at || "";
      }
    }

    return Array.from(agentMap.values())
      .map((ag) => ({
        ...ag,
        projects: Array.from(ag.projectsMap.values()).sort(
          (a, b) => (b.last_activity_at || "").localeCompare(a.last_activity_at || "") || b.total_tokens - a.total_tokens
        )
      }))
      .sort((a, b) => (b.last_activity_at || "").localeCompare(a.last_activity_at || "") || b.total_tokens - a.total_tokens);
  }

  const projMap = new Map();
  for (const r of rows) {
    const pk = r.project_key || "";
    const agent = r.agent_type || "unknown";
    const agentLabel = getAgentMeta(agent).label;
    const projectSessions = pk.startsWith("general:")
      ? []
      : getScopedSessions(pk, { department, employeeId, sessionIndex });

    let visibleSessions = projectSessions;
    if (q) {
      const directHit =
        (extraMatchFn && extraMatchFn()) ||
        String(r.project_name || "").toLowerCase().includes(q) ||
        pk.toLowerCase().includes(q) ||
        agent.toLowerCase().includes(q) ||
        agentLabel.toLowerCase().includes(q);
      const matchedSessions = projectSessions.filter(
        (s) =>
          String(s.session_title || "").toLowerCase().includes(q) ||
          String(s.session_id || "").toLowerCase().includes(q)
      );
      if (!directHit && matchedSessions.length === 0) continue;
      if (!directHit && matchedSessions.length > 0) {
        visibleSessions = matchedSessions;
      }
    }
    if (!projMap.has(pk)) {
      projMap.set(pk, {
        project_key: pk,
        project_name: r.project_name || pk,
        git_branch: r.git_branch || "",
        total_events: 0,
        total_tokens: 0,
        total_sessions: 0,
        last_activity_at: r.last_activity_at || "",
        sessions: visibleSessions,
        rows: []
      });
    }
    const p = projMap.get(pk);
    p.total_events += num(r.total_events);
    p.total_tokens += num(r.total_tokens);
    p.total_sessions += num(r.total_sessions);
    if ((r.last_activity_at || "") > p.last_activity_at) {
      p.last_activity_at = r.last_activity_at || "";
    }
    p.rows.push(r);
  }

  return Array.from(projMap.values())
    .map((p) => ({
      ...p,
      agents: buildProjectAgentItems(p.rows),
      sessions: p.sessions
    }))
    .sort((a, b) => (b.last_activity_at || "").localeCompare(a.last_activity_at || "") || b.total_tokens - a.total_tokens);
}

function buildProjectSidebarModel(treeRows, { isAdmin, groupMode, searchQuery }) {
  const rows = Array.isArray(treeRows) ? treeRows : [];
  const q = String(searchQuery || "").trim().toLowerCase();
  const sessionIndex = buildProjectSessionIndex(state.projectSessionRows);

  if (!isAdmin) {
    return {
      isAdmin: false,
      groupMode,
      items: buildProjectBucketsFromRows(rows, groupMode, q, null, { sessionIndex })
    };
  }

  const deptMap = new Map();
  for (const r of rows) {
    const dept = r.department || "未分配部门";
    if (!deptMap.has(dept)) {
      deptMap.set(dept, {
        department: dept,
        total_events: 0,
        total_tokens: 0,
        last_activity_at: r.last_activity_at || "",
        membersMap: new Map()
      });
    }
    const d = deptMap.get(dept);
    d.total_events += num(r.total_events);
    d.total_tokens += num(r.total_tokens);
    if ((r.last_activity_at || "") > d.last_activity_at) {
      d.last_activity_at = r.last_activity_at || "";
    }

    const empId = r.employee_id || "unknown";
    const empName = r.employee_name || empId;
    if (!d.membersMap.has(empId)) {
      d.membersMap.set(empId, {
        employee_id: empId,
        employee_name: empName,
        department: dept,
        total_events: 0,
        total_tokens: 0,
        last_activity_at: r.last_activity_at || "",
        rows: []
      });
    }
    const m = d.membersMap.get(empId);
    m.total_events += num(r.total_events);
    m.total_tokens += num(r.total_tokens);
    if ((r.last_activity_at || "") > m.last_activity_at) {
      m.last_activity_at = r.last_activity_at || "";
    }
    m.rows.push(r);
  }

  const departments = [];
  for (const d of deptMap.values()) {
    const deptMatches = q && d.department.toLowerCase().includes(q);
    const members = [];
    for (const m of d.membersMap.values()) {
      const memberMatches =
        deptMatches ||
        (q && (m.employee_name.toLowerCase().includes(q) || m.employee_id.toLowerCase().includes(q)));
      const items = buildProjectBucketsFromRows(m.rows, groupMode, q, () => memberMatches, {
        department: d.department,
        employeeId: m.employee_id,
        sessionIndex
      });
      if (items.length > 0) {
        members.push({ ...m, items });
      }
    }
    members.sort(
      (a, b) => (b.last_activity_at || "").localeCompare(a.last_activity_at || "") || b.total_tokens - a.total_tokens
    );
    if (members.length > 0) {
      departments.push({ ...d, members });
    }
  }
  departments.sort(
    (a, b) => (b.last_activity_at || "").localeCompare(a.last_activity_at || "") || b.total_tokens - a.total_tokens
  );

  return { isAdmin: true, groupMode, departments };
}

function isSelectedProjectNodeMatch(sel, candidate) {
  if (!sel || !candidate) return false;
  return (
    sel.projectKey === candidate.projectKey &&
    (sel.employeeId || "") === (candidate.employeeId || "") &&
    (sel.agent || "") === (candidate.agent || "") &&
    (sel.sessionId || "") === (candidate.sessionId || "")
  );
}

function findFirstProjectSelection(model) {
  if (!model) return null;
  if (model.isAdmin) {
    for (const d of model.departments || []) {
      for (const m of d.members || []) {
        if (model.groupMode === "agent") {
          for (const ag of m.items || []) {
            for (const p of ag.projects || []) {
              return {
                projectKey: p.project_key,
                projectName: p.project_name,
                employeeId: m.employee_id,
                employeeName: m.employee_name,
                department: d.department,
                agent: ag.agent_type,
                sessionId: "",
                sessionTitle: ""
              };
            }
          }
        } else {
          for (const p of m.items || []) {
            return {
              projectKey: p.project_key,
              projectName: p.project_name,
              employeeId: m.employee_id,
              employeeName: m.employee_name,
              department: d.department,
              agent: "",
              sessionId: "",
              sessionTitle: ""
            };
          }
        }
      }
    }
    return null;
  }

  if (model.groupMode === "agent") {
    for (const ag of model.items || []) {
      for (const p of ag.projects || []) {
        return {
          projectKey: p.project_key,
          projectName: p.project_name,
          employeeId: "",
          employeeName: "",
          department: "",
          agent: ag.agent_type,
          sessionId: "",
          sessionTitle: ""
        };
      }
    }
    return null;
  }

  const first = (model.items || [])[0];
  if (!first) return null;
  return {
    projectKey: first.project_key,
    projectName: first.project_name,
    employeeId: "",
    employeeName: "",
    department: "",
    agent: "",
    sessionId: "",
    sessionTitle: ""
  };
}

function renderChevronSvg() {
  return `
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4">
      <polyline points="6 9 12 15 18 9" />
    </svg>
  `;
}

function renderSidebarSessionsHtml(sessions, { projectKey, projectName, employeeId = "", employeeName = "", department = "", agent = "" } = {}) {
  if (!Array.isArray(sessions) || sessions.length === 0) return "";
  return `<div class="ptree-children">
    ${sessions
      .map((s) => {
        const candidate = {
          projectKey,
          projectName,
          employeeId,
          employeeName,
          department,
          agent: agent || "",
          sessionId: s.session_id,
          sessionTitle: s.session_title
        };
        const activeCls = isSelectedProjectNodeMatch(state.selectedProjectNode, candidate) ? "is-active" : "";
        const meta = getAgentMeta(s.agent_type);
        const sTitle = s.session_title || `会话 ${String(s.session_id || "").slice(0, 8)}`;
        return `
          <div class="ptree-row ${activeCls}">
            <span class="ptree-toggle-spacer" aria-hidden="true"></span>
            <button
              type="button"
              class="ptree-item-btn ptree-session-btn"
              title="${escapeHtml(sTitle)}"
              data-ptree-session="${escapeHtml(s.session_id)}"
              data-ptree-session-title="${escapeHtml(sTitle)}"
              data-ptree-project="${escapeHtml(projectKey)}"
              data-ptree-project-name="${escapeHtml(projectName)}"
              data-ptree-emp-id="${escapeHtml(employeeId)}"
              data-ptree-emp-name="${escapeHtml(employeeName)}"
              data-ptree-dept="${escapeHtml(department)}"
              data-ptree-agent="${escapeHtml(agent || "")}"
            >
              <span class="ptree-title-wrap">
                ${renderAgentIcon(s.agent_type)}
                <span class="ptree-session-title">${escapeHtml(sTitle)}</span>
              </span>
              <span class="ptree-meta ptree-session-meta tabular">${escapeHtml(formatInt(s.total_events))}轮 · ${escapeHtml(formatCompactTokens(s.total_tokens))}</span>
            </button>
          </div>
        `;
      })
      .join("")}
  </div>`;
}

function renderProjectBucketsHtml(items, groupMode, { employeeId = "", employeeName = "", department = "" } = {}, searching = false) {
  if (groupMode === "agent") {
    return items
      .map((ag) => {
        const nodeKey = `ag:${department}:${employeeId}:${ag.agent_type}`;
        const isCollapsed = !searching && state.projectTreeCollapsed.has(nodeKey);
        const meta = getAgentMeta(ag.agent_type);
        const childrenHtml = !isCollapsed
          ? `<div class="ptree-children">
              ${ag.projects
                .map((p) => {
                  const candidate = {
                    projectKey: p.project_key,
                    projectName: p.project_name,
                    employeeId,
                    employeeName,
                    department,
                    agent: ag.agent_type,
                    sessionId: "",
                    sessionTitle: ""
                  };
                  const activeCls = isSelectedProjectNodeMatch(state.selectedProjectNode, candidate) ? "is-active" : "";
                  const pSessions = Array.isArray(p.sessions) ? p.sessions : [];
                  const hasSessions = !p.project_key.startsWith("general:") && pSessions.length > 0;
                  const sessionNodeKey = `sess:ag:${department}:${employeeId}:${ag.agent_type}:${p.project_key}`;
                  const hasSelectedChild = Boolean(
                    state.selectedProjectNode?.sessionId &&
                    state.selectedProjectNode?.projectKey === p.project_key &&
                    (state.selectedProjectNode?.employeeId || "") === employeeId &&
                    (state.selectedProjectNode?.agent || "") === ag.agent_type
                  );
                  const sessionsExpanded = hasSessions && (searching || hasSelectedChild || state.projectSessionExpanded.has(sessionNodeKey));
                  const toggleHtml = hasSessions
                    ? `<button type="button" class="ptree-toggle ${sessionsExpanded ? "" : "is-collapsed"}" data-ptree-session-toggle="${escapeHtml(sessionNodeKey)}" aria-label="展开或收起会话列表">${renderChevronSvg()}</button>`
                    : `<span class="ptree-toggle-spacer" aria-hidden="true"></span>`;
                  const countBadge = hasSessions ? `${formatInt(pSessions.length)}会话 · ` : "";
                  const sessionsHtml = sessionsExpanded
                    ? renderSidebarSessionsHtml(pSessions, {
                        projectKey: p.project_key,
                        projectName: p.project_name,
                        employeeId,
                        employeeName,
                        department,
                        agent: ag.agent_type
                      })
                    : "";
                  const pDisp = parseProjectDisplay(p.project_key, p.project_name);
                  return `
                    <div class="ptree-node">
                      <div class="ptree-row ${activeCls}">
                        ${toggleHtml}
                        <button
                          type="button"
                          class="ptree-item-btn"
                          title="${escapeHtml(pDisp.label)}"
                          data-ptree-project="${escapeHtml(p.project_key)}"
                          data-ptree-project-name="${escapeHtml(p.project_name)}"
                          data-ptree-emp-id="${escapeHtml(employeeId)}"
                          data-ptree-emp-name="${escapeHtml(employeeName)}"
                          data-ptree-dept="${escapeHtml(department)}"
                          data-ptree-agent="${escapeHtml(ag.agent_type)}"
                          data-ptree-session-node="${escapeHtml(hasSessions ? sessionNodeKey : "")}"
                        >
                          <span class="ptree-title-wrap">
                            ${pDisp.isTemp ? renderTempBadge() : ""}
                            <span class="ptree-project-name">${escapeHtml(pDisp.label)}</span>
                          </span>
                          <span class="ptree-meta tabular">${escapeHtml(countBadge)}${escapeHtml(formatCompactTokens(p.total_tokens))}</span>
                        </button>
                      </div>
                      ${sessionsHtml}
                    </div>
                  `;
                })
                .join("")}
            </div>`
          : "";

        return `
          <div class="ptree-node">
            <div class="ptree-row">
              <button type="button" class="ptree-toggle ${isCollapsed ? "is-collapsed" : ""}" data-ptree-toggle="${escapeHtml(nodeKey)}" aria-label="展开或收起工具分组">
                ${renderChevronSvg()}
              </button>
              <div class="ptree-group-label">
                <span class="ptree-title-wrap">
                  <span class="agent-badge ${meta.cls}">${escapeHtml(meta.label)}</span>
                </span>
                <span class="ptree-meta tabular">${escapeHtml(formatInt(ag.projects.length))} 项目</span>
              </div>
            </div>
            ${childrenHtml}
          </div>
        `;
      })
      .join("");
  }

  return items
    .map((p) => {
      const multiAgent = p.agents.length > 1;
      const pSessions = Array.isArray(p.sessions) ? p.sessions : [];
      const hasSessions = !p.project_key.startsWith("general:") && pSessions.length > 0;
      const sessionNodeKey = `sess:proj:${department}:${employeeId}:${p.project_key}`;
      const hasSelectedChild = Boolean(
        state.selectedProjectNode?.sessionId &&
        state.selectedProjectNode?.projectKey === p.project_key &&
        (state.selectedProjectNode?.employeeId || "") === employeeId
      );
      const isExpanded = hasSessions && (searching || hasSelectedChild || state.projectSessionExpanded.has(sessionNodeKey));

      const projCandidate = {
        projectKey: p.project_key,
        projectName: p.project_name,
        employeeId,
        employeeName,
        department,
        agent: "",
        sessionId: "",
        sessionTitle: ""
      };
      const projActive = isSelectedProjectNodeMatch(state.selectedProjectNode, projCandidate) ? "is-active" : "";

      const toggleHtml = hasSessions
        ? `<button type="button" class="ptree-toggle ${isExpanded ? "" : "is-collapsed"}" data-ptree-session-toggle="${escapeHtml(sessionNodeKey)}" aria-label="展开或收起会话列表">${renderChevronSvg()}</button>`
        : `<span class="ptree-toggle-spacer" aria-hidden="true"></span>`;

      const agentIconsHtml = renderAgentIcons(p.agents.map((a) => a.agent_type));
      const sessionCountMeta = hasSessions ? `${formatInt(pSessions.length)}会话 · ` : "";

      const childrenHtml = isExpanded
        ? renderSidebarSessionsHtml(pSessions, {
            projectKey: p.project_key,
            projectName: p.project_name,
            employeeId,
            employeeName,
            department,
            agent: ""
          })
        : "";

      const pDisp = parseProjectDisplay(p.project_key, p.project_name);
      return `
        <div class="ptree-node">
          <div class="ptree-row ${projActive}">
            ${toggleHtml}
            <button
              type="button"
              class="ptree-item-btn"
              title="${escapeHtml(pDisp.label)}"
              data-ptree-project="${escapeHtml(p.project_key)}"
              data-ptree-project-name="${escapeHtml(p.project_name)}"
              data-ptree-emp-id="${escapeHtml(employeeId)}"
              data-ptree-emp-name="${escapeHtml(employeeName)}"
              data-ptree-dept="${escapeHtml(department)}"
              data-ptree-agent=""
              data-ptree-session-node="${escapeHtml(hasSessions ? sessionNodeKey : "")}"
            >
              <span class="ptree-title-wrap">
                ${agentIconsHtml}
                ${pDisp.isTemp ? renderTempBadge() : ""}
                <span class="ptree-project-name">${escapeHtml(pDisp.label)}</span>
              </span>
              <span class="ptree-meta tabular">${escapeHtml(sessionCountMeta)}${escapeHtml(formatCompactTokens(p.total_tokens))}</span>
            </button>
          </div>
          ${childrenHtml}
        </div>
      `;
    })
    .join("");
}

function renderProjects(projects, treeRows = state.projectTreeRows) {
  const list = Array.isArray(projects) ? projects : [];
  const rows = Array.isArray(treeRows) ? treeRows : [];
  el.projectsCountBadge.textContent = `${list.length} 个项目`;

  if (!el.projectTreeList || !el.projectDetailPane) return;

  if (el.projectTreeGroupToggle) {
    el.projectTreeGroupToggle.querySelectorAll("[data-group-mode]").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.groupMode === state.projectTreeGroupMode);
    });
  }

  if (rows.length === 0) {
    state.selectedProjectNode = null;
    el.projectTreeList.innerHTML = `<div class="section-empty">当前筛选范围内暂无项目推进记录</div>`;
    el.projectDetailPane.innerHTML = `<div class="section-empty">选择左侧项目后，在此查看推进详情、贡献者与工作时间线</div>`;
    return;
  }

  const isAdmin = !isPersonalOnly();
  const searching = Boolean(state.projectTreeSearch.trim());
  const model = buildProjectSidebarModel(rows, {
    isAdmin,
    groupMode: state.projectTreeGroupMode,
    searchQuery: state.projectTreeSearch
  });

  // Ensure selectedProjectNode still exists in current unfiltered rows (or pick first visible)
  const unfilteredModel = searching
    ? buildProjectSidebarModel(rows, { isAdmin, groupMode: state.projectTreeGroupMode, searchQuery: "" })
    : model;

  const hasCurrentSelection =
    state.selectedProjectNode &&
    rows.some((r) => {
      if (r.project_key !== state.selectedProjectNode.projectKey) return false;
      if (state.selectedProjectNode.employeeId && (r.employee_id || "unknown") !== state.selectedProjectNode.employeeId) {
        return false;
      }
      if (state.selectedProjectNode.agent && (r.agent_type || "unknown") !== state.selectedProjectNode.agent) {
        return false;
      }
      return true;
    });

  if (hasCurrentSelection && state.selectedProjectNode?.sessionId) {
    const sessExists = (state.projectSessionRows || []).some(
      (s) =>
        s.project_key === state.selectedProjectNode.projectKey &&
        s.session_id === state.selectedProjectNode.sessionId &&
        (!state.selectedProjectNode.employeeId || (s.employee_id || "unknown") === state.selectedProjectNode.employeeId) &&
        (!state.selectedProjectNode.agent || (s.agent_type || "unknown") === state.selectedProjectNode.agent)
    );
    if (!sessExists) {
      state.selectedProjectNode = { ...state.selectedProjectNode, sessionId: "", sessionTitle: "" };
    }
  }

  let selectionChanged = false;
  if (!hasCurrentSelection) {
    state.selectedProjectNode = findFirstProjectSelection(model) || findFirstProjectSelection(unfilteredModel);
    selectionChanged = Boolean(state.selectedProjectNode);
  }

  let treeHtml = "";
  if (model.isAdmin) {
    if (model.departments.length === 0) {
      treeHtml = `<div class="section-empty">未匹配到符合搜索条件的部门、成员或项目</div>`;
    } else {
      treeHtml = model.departments
        .map((d) => {
          const deptKey = `dept:${d.department}`;
          const deptCollapsed = !searching && state.projectTreeCollapsed.has(deptKey);
          const membersHtml = !deptCollapsed
            ? `<div class="ptree-children">
                ${d.members
                  .map((m) => {
                    const empKey = `emp:${d.department}:${m.employee_id}`;
                    const empCollapsed = !searching && state.projectTreeCollapsed.has(empKey);
                    const bucketsHtml = !empCollapsed
                      ? `<div class="ptree-children">
                          ${renderProjectBucketsHtml(
                            m.items,
                            model.groupMode,
                            {
                              employeeId: m.employee_id,
                              employeeName: m.employee_name,
                              department: d.department
                            },
                            searching
                          )}
                        </div>`
                      : "";

                    return `
                      <div class="ptree-node">
                        <div class="ptree-row">
                          <button type="button" class="ptree-toggle ${empCollapsed ? "is-collapsed" : ""}" data-ptree-toggle="${escapeHtml(empKey)}" aria-label="展开或收起成员项目">
                            ${renderChevronSvg()}
                          </button>
                          <div class="ptree-group-label">
                            <span class="ptree-title-wrap">
                              <span class="ptree-member-avatar">${escapeHtml(getCompactAvatarChar(m.employee_name))}</span>
                              <span class="ptree-member-name">${escapeHtml(m.employee_name)}</span>
                            </span>
                            <span class="ptree-meta tabular">${escapeHtml(formatCompactTokens(m.total_tokens))}</span>
                          </div>
                        </div>
                        ${bucketsHtml}
                      </div>
                    `;
                  })
                  .join("")}
              </div>`
            : "";

          return `
            <div class="ptree-node">
              <div class="ptree-row">
                <button type="button" class="ptree-toggle ${deptCollapsed ? "is-collapsed" : ""}" data-ptree-toggle="${escapeHtml(deptKey)}" aria-label="展开或收起部门">
                  ${renderChevronSvg()}
                </button>
                <div class="ptree-group-label">
                  <span class="ptree-dept-name">${escapeHtml(d.department)}</span>
                  <span class="ptree-meta tabular">${escapeHtml(formatInt(d.members.length))} 人 · ${escapeHtml(formatCompactTokens(d.total_tokens))}</span>
                </div>
              </div>
              ${membersHtml}
            </div>
          `;
        })
        .join("");
    }
  } else if (model.items.length === 0) {
    treeHtml = `<div class="section-empty">未匹配到符合搜索条件的项目或工具</div>`;
  } else {
    treeHtml = renderProjectBucketsHtml(model.items, model.groupMode, {}, searching);
  }

  el.projectTreeList.innerHTML = treeHtml;

  el.projectTreeList.querySelectorAll("[data-ptree-toggle]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const key = btn.dataset.ptreeToggle;
      if (!key) return;
      if (state.projectTreeCollapsed.has(key)) {
        state.projectTreeCollapsed.delete(key);
      } else {
        state.projectTreeCollapsed.add(key);
      }
      renderProjects(state.projects, state.projectTreeRows);
    });
  });

  el.projectTreeList.querySelectorAll("[data-ptree-session-toggle]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const key = btn.dataset.ptreeSessionToggle;
      if (!key) return;
      if (state.projectSessionExpanded.has(key)) {
        state.projectSessionExpanded.delete(key);
      } else {
        state.projectSessionExpanded.add(key);
      }
      renderProjects(state.projects, state.projectTreeRows);
    });
  });

  el.projectTreeList.querySelectorAll("[data-ptree-session]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const parentToggle = btn.closest(".ptree-node")?.parentElement?.previousElementSibling?.querySelector("[data-ptree-session-toggle]");
      const sessionNodeKey = parentToggle?.dataset?.ptreeSessionToggle || "";
      if (sessionNodeKey) {
        state.projectSessionExpanded.add(sessionNodeKey);
      }
      state.selectedProjectNode = {
        projectKey: btn.dataset.ptreeProject || "",
        projectName: btn.dataset.ptreeProjectName || btn.dataset.ptreeProject || "",
        employeeId: btn.dataset.ptreeEmpId || "",
        employeeName: btn.dataset.ptreeEmpName || "",
        department: btn.dataset.ptreeDept || "",
        agent: btn.dataset.ptreeAgent || "",
        sessionId: btn.dataset.ptreeSession || "",
        sessionTitle: btn.dataset.ptreeSessionTitle || ""
      };
      renderProjects(state.projects, state.projectTreeRows);
      loadProjectDetailPane(state.selectedProjectNode);
    });
  });

  el.projectTreeList.querySelectorAll("[data-ptree-project]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const candidateKey = btn.dataset.ptreeProject || "";
      const candidateEmp = btn.dataset.ptreeEmpId || "";
      const candidateAgent = btn.dataset.ptreeAgent || "";
      const wasSameProj =
        state.selectedProjectNode &&
        state.selectedProjectNode.projectKey === candidateKey &&
        (state.selectedProjectNode.employeeId || "") === candidateEmp &&
        (state.selectedProjectNode.agent || "") === candidateAgent;
      const sessionNodeKey = btn.dataset.ptreeSessionNode || "";
      if (sessionNodeKey && !wasSameProj) {
        state.projectSessionExpanded.add(sessionNodeKey);
      }
      state.selectedProjectNode = {
        projectKey: candidateKey,
        projectName: btn.dataset.ptreeProjectName || candidateKey,
        employeeId: candidateEmp,
        employeeName: btn.dataset.ptreeEmpName || "",
        department: btn.dataset.ptreeDept || "",
        agent: candidateAgent,
        sessionId: "",
        sessionTitle: ""
      };
      renderProjects(state.projects, state.projectTreeRows);
      loadProjectDetailPane(state.selectedProjectNode);
    });
  });

  if (state.selectedProjectNode && (selectionChanged || el.projectDetailPane.dataset.loaded !== "true")) {
    loadProjectDetailPane(state.selectedProjectNode);
  }
}

function updateDepartmentOptions(employees, serverDepartments) {
  state.knownDepartments.clear();
  if (Array.isArray(serverDepartments) && serverDepartments.length > 0) {
    serverDepartments.forEach((d) => {
      if (d) state.knownDepartments.add(d);
    });
  } else {
    (employees || []).forEach((emp) => {
      if (emp.department) state.knownDepartments.add(emp.department);
    });
  }
  if (state.department) {
    state.knownDepartments.add(state.department);
  }
}

function syncOrgFilterTriggerLabel() {
  if (!el.orgFilterLabel) return;
  if (state.orgFilterLabel) {
    el.orgFilterLabel.textContent = state.orgFilterLabel;
    return;
  }
  if (state.employeeId) {
    el.orgFilterLabel.textContent = state.employeeId;
    return;
  }
  if (state.department) {
    el.orgFilterLabel.textContent = state.department;
    return;
  }
  el.orgFilterLabel.textContent = "全部部门 / 成员";
}

function openOrgFilterPopover() {
  if (!el.orgFilterPopover || !el.btnOrgFilterTrigger) return;
  el.orgFilterPopover.classList.remove("is-hidden");
  el.btnOrgFilterTrigger.setAttribute("aria-expanded", "true");
  renderOrgFilterPopover();
  if (el.orgFilterSearch) {
    el.orgFilterSearch.focus();
  }
}

function closeOrgFilterPopover() {
  if (!el.orgFilterPopover || !el.btnOrgFilterTrigger) return;
  el.orgFilterPopover.classList.add("is-hidden");
  el.btnOrgFilterTrigger.setAttribute("aria-expanded", "false");
}

function filterOrgTreeNodes(nodes, q) {
  if (!q) return nodes;
  const out = [];
  for (const node of nodes || []) {
    const nodeMatch =
      String(node.name || "").toLowerCase().includes(q) ||
      String(node.code || "").toLowerCase().includes(q);
    const allMembers = Array.isArray(node.members) ? node.members : [];
    const matchedMembers = nodeMatch
      ? allMembers
      : allMembers.filter((m) =>
          [m.display_name, m.username, m.employee_id, m.email]
            .some((v) => String(v || "").toLowerCase().includes(q))
        );
    const matchedChildren = filterOrgTreeNodes(node.children || [], nodeMatch ? "" : q);
    if (nodeMatch || matchedMembers.length > 0 || matchedChildren.length > 0) {
      out.push({
        ...node,
        members: matchedMembers,
        children: matchedChildren
      });
    }
  }
  return out;
}

function renderOrgFilterMemberButton(member, deptLabel = "") {
  const empId = member.employee_id || member.username || "";
  const name = member.display_name || member.username || empId || "未知成员";
  const isActive = Boolean(empId && state.employeeId === empId);
  const subParts = [];
  if (deptLabel) subParts.push(deptLabel);
  if (member.employee_id) subParts.push(member.employee_id);
  else if (member.username) subParts.push(`@${member.username}`);

  return `
    <button
      type="button"
      class="org-picker-member-btn ${isActive ? "is-active" : ""}"
      data-emp-id="${escapeHtml(empId)}"
      data-emp-label="${escapeHtml(name)}"
    >
      <span class="org-picker-member-left">
        <span class="org-picker-avatar">${escapeHtml(getInitials(name))}</span>
        <span>${escapeHtml(name)}</span>
      </span>
      <span class="org-picker-member-id">${escapeHtml(subParts.join(" · "))}</span>
    </button>
  `;
}

function renderOrgFilterDeptNodes(nodes, searchQuery) {
  if (!Array.isArray(nodes) || nodes.length === 0) return "";
  return nodes
    .map((node) => {
      const members = Array.isArray(node.members) ? node.members : [];
      const children = Array.isArray(node.children) ? node.children : [];
      const hasBody = members.length > 0 || children.length > 0;
      const isCollapsed = !searchQuery && state.orgFilterCollapsedIds.has(node.id);
      const isActive = state.departmentId === node.id && !state.employeeId;
      const count = num(node.member_count ?? node.total_member_count, members.length);

      const toggleHtml = hasBody
        ? `<button type="button" class="org-picker-toggle ${isCollapsed ? "is-collapsed" : ""}" data-org-toggle="${escapeHtml(node.id)}" aria-label="展开或收起部门">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4">
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </button>`
        : `<span class="org-picker-toggle-spacer" aria-hidden="true"></span>`;

      const bodyHtml = hasBody && !isCollapsed
        ? `<div class="org-picker-children">
            ${members.map((m) => renderOrgFilterMemberButton(m)).join("")}
            ${renderOrgFilterDeptNodes(children, searchQuery)}
          </div>`
        : "";

      return `
        <div class="org-picker-node">
          <div class="org-picker-dept-row ${isActive ? "is-active" : ""}">
            ${toggleHtml}
            <button
              type="button"
              class="org-picker-dept-btn"
              data-dept-id="${escapeHtml(node.id)}"
              data-dept-name="${escapeHtml(node.name)}"
            >
              <span class="org-picker-dept-name">${escapeHtml(node.name)}</span>
              <span class="org-picker-count">${escapeHtml(formatInt(count))} 人</span>
            </button>
          </div>
          ${bodyHtml}
        </div>
      `;
    })
    .join("");
}

function renderOrgFilterPopover() {
  if (!el.orgFilterTree) return;
  syncOrgFilterTriggerLabel();

  const noOrgFilter = !state.departmentId && !state.department && !state.employeeId;
  if (el.btnOrgFilterAll) {
    el.btnOrgFilterAll.classList.toggle("is-active", noOrgFilter);
  }

  const q = state.orgFilterSearch.trim().toLowerCase();
  const trees = Array.isArray(state.orgFilterTrees) ? state.orgFilterTrees : [];
  const multiEnt = trees.length > 1;
  const blocks = [];

  for (const data of trees) {
    const entName = data?.enterprise?.name || "当前企业";
    const filteredNodes = filterOrgTreeNodes(data?.tree || [], q);
    const unassigned = (data?.unassigned_members || []).filter((m) => {
      if (!q) return true;
      return [m.display_name, m.username, m.employee_id, m.email]
        .some((v) => String(v || "").toLowerCase().includes(q));
    });

    if (filteredNodes.length === 0 && unassigned.length === 0) {
      continue;
    }

    if (multiEnt) {
      blocks.push(`<div class="org-picker-ent-title">${escapeHtml(entName)}</div>`);
    }
    if (filteredNodes.length > 0) {
      blocks.push(renderOrgFilterDeptNodes(filteredNodes, q));
    }
    if (unassigned.length > 0) {
      blocks.push(
        `<div class="org-picker-ent-title">未分配部门成员</div>` +
        unassigned.map((m) => renderOrgFilterMemberButton(m)).join("")
      );
    }
  }

  if (blocks.length === 0 && state.knownDepartments.size > 0) {
    const fallbackDepts = Array.from(state.knownDepartments)
      .filter((d) => !q || d.toLowerCase().includes(q))
      .sort((a, b) => a.localeCompare(b, "zh-CN"));
    if (fallbackDepts.length > 0) {
      blocks.push(
        fallbackDepts
          .map((d) => `
            <div class="org-picker-dept-row ${state.department === d && !state.departmentId && !state.employeeId ? "is-active" : ""}">
              <span class="org-picker-toggle-spacer" aria-hidden="true"></span>
              <button type="button" class="org-picker-dept-btn" data-dept-name-only="${escapeHtml(d)}">
                <span class="org-picker-dept-name">${escapeHtml(d)}</span>
              </button>
            </div>
          `)
          .join("")
      );
    }
  }

  if (blocks.length === 0) {
    el.orgFilterTree.innerHTML = `<div class="org-picker-empty">${q ? "未匹配到相关部门或成员" : "暂无组织架构数据"}</div>`;
    return;
  }

  el.orgFilterTree.innerHTML = blocks.join("");

  el.orgFilterTree.querySelectorAll("[data-org-toggle]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = btn.dataset.orgToggle;
      if (state.orgFilterCollapsedIds.has(id)) {
        state.orgFilterCollapsedIds.delete(id);
      } else {
        state.orgFilterCollapsedIds.add(id);
      }
      renderOrgFilterPopover();
    });
  });

  el.orgFilterTree.querySelectorAll("[data-dept-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.departmentId = btn.dataset.deptId || "";
      state.department = "";
      state.employeeId = "";
      state.orgFilterLabel = btn.dataset.deptName || "已选部门";
      syncOrgFilterTriggerLabel();
      updateOverviewFilterResetButton();
      closeOrgFilterPopover();
      loadDashboard();
    });
  });

  el.orgFilterTree.querySelectorAll("[data-dept-name-only]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.departmentId = "";
      state.department = btn.dataset.deptNameOnly || "";
      state.employeeId = "";
      state.orgFilterLabel = state.department;
      syncOrgFilterTriggerLabel();
      updateOverviewFilterResetButton();
      closeOrgFilterPopover();
      loadDashboard();
    });
  });

  el.orgFilterTree.querySelectorAll("[data-emp-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const empId = btn.dataset.empId || "";
      if (!empId) return;
      state.employeeId = empId;
      state.departmentId = "";
      state.department = "";
      state.orgFilterLabel = btn.dataset.empLabel || empId;
      syncOrgFilterTriggerLabel();
      updateOverviewFilterResetButton();
      closeOrgFilterPopover();
      loadDashboard();
    });
  });
}

async function loadOverviewOrgTrees() {
  if (isPersonalOnly()) {
    state.orgFilterTrees = [];
    return;
  }
  try {
    if (isSuperAdmin() && !state.selectedEnterpriseId && state.enterprises.length > 0) {
      const results = await Promise.all(
        state.enterprises.map((ent) =>
          apiFetch(`/api/v1/org/tree?enterprise_id=${encodeURIComponent(ent.id)}`).catch(() => null)
        )
      );
      state.orgFilterTrees = results.filter((r) => r && r.enterprise);
    } else {
      const params = new URLSearchParams();
      if (isSuperAdmin() && state.selectedEnterpriseId) {
        params.set("enterprise_id", state.selectedEnterpriseId);
      } else if (!isSuperAdmin() && state.currentUser?.enterprise_id) {
        params.set("enterprise_id", state.currentUser.enterprise_id);
      }
      const qs = params.toString();
      const data = await apiFetch(`/api/v1/org/tree${qs ? `?${qs}` : ""}`);
      state.orgFilterTrees = data && data.enterprise ? [data] : [];
    }
  } catch {
    state.orgFilterTrees = [];
  }
  renderOrgFilterPopover();
}

function updateModelOptions(availableModels) {
  const list = Array.isArray(availableModels) ? availableModels : [];
  const current = state.model;
  const seen = new Set();
  const options = [];

  for (const item of list) {
    const modelName = String(item?.model || "").trim();
    if (!modelName || seen.has(modelName)) continue;
    seen.add(modelName);
    const tokens = num(item?.total_tokens ?? item?.tokens);
    const label = tokens > 0 ? `${modelName} (${formatCompactTokens(tokens)})` : modelName;
    options.push({ value: modelName, label });
  }

  if (current && !seen.has(current)) {
    options.unshift({ value: current, label: current });
  }

  state.knownModels = options;
  if (!el.modelFilter) return;

  el.modelFilter.innerHTML = [
    `<option value="">全部模型</option>`,
    ...options.map((o) => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`)
  ].join("");
  el.modelFilter.value = current || "";
}

function updateOverviewFilterResetButton() {
  if (!el.btnOverviewFilterReset) return;
  const hasFilter = Boolean(state.departmentId || state.department || state.employeeId || state.model);
  el.btnOverviewFilterReset.classList.toggle("is-hidden", !hasFilter);
}

function renderEmployees(employees) {
  const list = Array.isArray(employees) ? employees : [];
  el.employeesCountBadge.textContent = `${list.length} 位成员`;

  if (list.length === 0) {
    el.employeesContainer.innerHTML = `<div class="section-empty">暂无符合条件的员工动态记录</div>`;
    return;
  }

  const rows = list.map((emp) => {
    const id = emp.employee_id || emp.id || "";
    const name = emp.employee_name || emp.name || id || "未知成员";
    const dept = emp.department || "未分配部门";
    const agents = Array.isArray(emp.agents_used) ? emp.agents_used : [];
    const agentBadges = agents.length > 0
      ? agents.map((a) => renderAgentBadge(typeof a === "string" ? a : a.agent_type)).join("")
      : `<span class="tag-pill">--</span>`;

    return `
      <tr data-employee-id="${escapeHtml(id)}">
        <td>
          <div class="employee-cell">
            <span class="avatar">${escapeHtml(getInitials(name))}</span>
            <div>
              <div class="employee-name">${escapeHtml(name)}</div>
              <div class="employee-dept">${escapeHtml(dept)}${emp.email ? ` · ${escapeHtml(emp.email)}` : ""}</div>
            </div>
          </div>
        </td>
        <td><div class="badge-group">${agentBadges}</div></td>
        <td class="tabular">${escapeHtml(formatInt(emp.projects_count))} 个</td>
        <td class="tabular">${escapeHtml(formatCompactTokens(emp.total_tokens))} <span style="color:var(--text-muted)">(${escapeHtml(formatInt(emp.total_events))}次)</span></td>
        <td class="summary-cell" title="${escapeHtml(emp.latest_summary || "")}">${escapeHtml(emp.latest_summary || "暂无摘要")}</td>
        <td class="tabular" style="color:var(--text-muted); white-space:nowrap">${escapeHtml(formatRelativeTime(emp.last_activity_at))}</td>
      </tr>
    `;
  }).join("");

  el.employeesContainer.innerHTML = `
    <table class="data-table">
      <thead>
        <tr>
          <th>员工 / 部门</th>
          <th>常用智能体</th>
          <th>参与项目</th>
          <th>Token 与交互</th>
          <th>最新工作摘要</th>
          <th>最近活跃</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;

  el.employeesContainer.querySelectorAll("tbody tr").forEach((tr) => {
    tr.addEventListener("click", () => {
      const empId = tr.dataset.employeeId;
      if (empId) openEmployeeDrawer(empId);
    });
  });
}

function collapsePairedHookEvents(events) {
  const list = Array.isArray(events) ? events : [];
  if (list.length <= 1) return list;

  // Group turn_complete timestamps by session_id + trimmed prompt to hide redundant paired prompt_submit cards.
  const completeBySessPrompt = new Map();
  for (const ev of list) {
    if (ev.hook_event !== "turn_complete") continue;
    const sid = String(ev.session_id || "").trim();
    const prompt = String(ev.prompt || "").trim();
    if (!sid || !prompt) continue;
    const ms = Date.parse(ev.timestamp || "");
    if (!Number.isFinite(ms)) continue;
    const k = `${sid}\0${prompt}`;
    if (!completeBySessPrompt.has(k)) completeBySessPrompt.set(k, []);
    completeBySessPrompt.get(k).push(ms);
  }

  return list.filter((ev) => {
    if (ev.hook_event !== "prompt_submit") return true;
    if (num(ev.total_tokens) > 0 || ev.response_summary || (Array.isArray(ev.files_touched) && ev.files_touched.length > 0)) {
      return true;
    }
    const sid = String(ev.session_id || "").trim();
    const prompt = String(ev.prompt || "").trim();
    if (!sid || !prompt) return true;
    const subMs = Date.parse(ev.timestamp || "");
    if (!Number.isFinite(subMs)) return true;
    const compTimes = completeBySessPrompt.get(`${sid}\0${prompt}`);
    if (!compTimes) return true;
    return !compTimes.some((cMs) => cMs >= subMs - 5_000 && cMs <= subMs + 15 * 60_000);
  });
}

function renderEventCard(ev, { showProject = true, showEmployee = true, showSession = false, timelineStyle = false } = {}) {
  const empName = ev.employee_name || ev.employee?.name || ev.employee_id || "未知成员";
  const projKey = ev.project_key || ev.project?.key || "";
  const rawProjName = ev.project_name || ev.project?.name || projKey || "";
  const pDisp = parseProjectDisplay(projKey, rawProjName);
  const sessionTitle = ev.raw_meta?.conversation_title || (ev.session_id ? `会话 ${String(ev.session_id).slice(0, 8)}` : "");
  const agent = ev.agent_type || ev.agent || "";
  const summary = ev.work_summary || ev.prompt || "已记录一次智能体交互";
  const files = Array.isArray(ev.files_touched) ? ev.files_touched : [];
  const tools = Array.isArray(ev.tools_used) ? ev.tools_used : [];
  const tokens = num(ev.total_tokens ?? ev.tokens?.total_tokens);
  const duration = formatDuration(ev.duration_ms);
  const hasDetail = Boolean(ev.prompt || ev.response_summary);

  const fileChips = files.slice(0, 6).map((f) => `<span class="tag-pill">${escapeHtml(f)}</span>`).join("");
  const extraFiles = files.length > 6 ? `<span class="tag-pill">+${files.length - 6} 文件</span>` : "";

  const detailHtml = hasDetail ? `
    <details class="worklog-details">
      <summary>查看提示词与响应详情</summary>
      <div class="worklog-detail-box">
        ${ev.prompt ? `<div><strong>Prompt：</strong>${escapeHtml(ev.prompt)}</div>` : ""}
        ${ev.response_summary ? `<div><strong>AI 响应摘要：</strong>${escapeHtml(ev.response_summary)}</div>` : ""}
        ${tools.length > 0 ? `<div><strong>调用工具：</strong>${escapeHtml(tools.join(", "))}</div>` : ""}
      </div>
    </details>
  ` : "";

  const projectBadgeHtml =
    showProject && rawProjName
      ? `<span class="tag-pill">${pDisp.isTemp ? `${renderTempBadge()} ` : ""}${escapeHtml(pDisp.label)}</span>`
      : "";

  return `
    <article class="${timelineStyle ? "timeline-item" : "worklog-item"}">
      <div class="worklog-top">
        <div class="worklog-meta">
          ${renderAgentBadge(agent)}
          ${showEmployee ? `<strong>${escapeHtml(empName)}</strong>` : ""}
          ${projectBadgeHtml}
          ${showSession && sessionTitle ? `<span class="tag-pill" title="${escapeHtml(ev.session_id || "")}">${escapeHtml(sessionTitle)}</span>` : ""}
          ${ev.model ? `<span class="tag-pill">${escapeHtml(ev.model)}</span>` : ""}
          ${ev.hook_event ? `<span>${escapeHtml(ev.hook_event)}</span>` : ""}
        </div>
        <span class="project-time tabular">${escapeHtml(formatDateTime(ev.timestamp))}</span>
      </div>
      <p class="worklog-summary">${escapeHtml(summary)}</p>
      <div class="worklog-tags tabular">
        <span>Token: ${escapeHtml(formatCompactTokens(tokens))}</span>
        ${duration ? `<span>耗时: ${escapeHtml(duration)}</span>` : ""}
        ${fileChips}${extraFiles}
      </div>
      ${detailHtml}
    </article>
  `;
}

/* ==================== 右侧详情抽屉 ==================== */
function openDrawer(kicker, title, subtitle) {
  el.drawerKicker.textContent = kicker;
  el.drawerTitle.textContent = title;
  el.drawerSubtitle.textContent = subtitle || "";
  el.drawerBody.innerHTML = `<div class="section-empty">正在加载详情...</div>`;
  el.drawerBackdrop.classList.remove("is-hidden");
  el.drawer.setAttribute("aria-hidden", "false");
  el.drawer.classList.add("is-open");
}

function closeDrawer() {
  el.drawer.classList.remove("is-open");
  el.drawer.setAttribute("aria-hidden", "true");
  el.drawerBackdrop.classList.add("is-hidden");
}

function renderSessionCardsHtml(sessions, { showContributor = false, projectKey = "", projectName = "" } = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  if (list.length === 0) {
    return `<div class="section-empty">该项目暂无拆分会话记录</div>`;
  }
  return `<div class="session-card-list">
    ${list
      .map((s) => {
        const agents = Array.isArray(s.agents_used) && s.agents_used.length > 0 ? s.agents_used : [s.agent_type];
        const badges = agents.map((a) => renderAgentBadge(a)).join("");
        const title = s.title || `会话 ${String(s.session_id || "").slice(0, 8)}`;
        const summary = s.latest_summary || "点击查看该会话完整对话时间线";
        return `
          <div
            role="button"
            tabindex="0"
            class="session-card"
            data-session-card="${escapeHtml(s.session_id)}"
            data-session-title="${escapeHtml(title)}"
            data-session-agent="${escapeHtml(s.agent_type || "")}"
          >
            <div class="session-card-head">
              <div class="session-card-title-wrap">
                ${badges}
                <span class="session-card-title">${escapeHtml(title)}</span>
              </div>
              <span class="project-time tabular">${escapeHtml(formatDateTime(s.last_activity_at))}</span>
            </div>
            <p class="session-card-summary">${escapeHtml(summary)}</p>
            <div class="session-card-foot">
              <div class="worklog-tags tabular">
                <span>${escapeHtml(formatInt(s.total_events))} 轮对话</span>
                <span>Token: ${escapeHtml(formatCompactTokens(s.total_tokens))}</span>
                <span>费用: ${escapeHtml(formatUsd(s.estimated_cost_usd))}</span>
                ${s.model ? `<span class="tag-pill">${escapeHtml(s.model)}</span>` : ""}
                ${showContributor && s.employee_name ? `<span class="tag-pill">${escapeHtml(s.employee_name)}</span>` : ""}
              </div>
              <div class="session-card-actions">
                <button
                  type="button"
                  class="btn-share-inline"
                  data-share-session="${escapeHtml(s.session_id)}"
                  data-share-title="${escapeHtml(title)}"
                  data-share-project-key="${escapeHtml(projectKey || "")}"
                  data-share-project-name="${escapeHtml(projectName || "")}"
                  title="分享此会话给同事"
                >分享</button>
                <span class="session-card-cta">查看对话 →</span>
              </div>
            </div>
          </div>
        `;
      })
      .join("")}
  </div>`;
}

function buildProjectDetailBodyHtml(data, cached, { hideSingleContributor = false, sessionId = "", viewMode = "sessions" } = {}) {
  const proj = data?.project || cached || {};
  const contributors = Array.isArray(data?.contributors) ? data.contributors : [];
  const filesTouched = Array.isArray(data?.files_touched) ? data.files_touched : [];
  const events = Array.isArray(data?.events) ? data.events : [];
  const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
  const selectedSess = data?.selected_session || null;
  const isSingleSession = Boolean(sessionId && selectedSess);
  const isTempProject = String(proj.project_key || "").startsWith("general:");

  const maxContribTokens = Math.max(...contributors.map((c) => num(c.total_tokens ?? c.tokens)), 1);
  const contribHtml = contributors.length > 0
    ? `<div class="model-bars">
        ${contributors.map((c) => {
          const name = c.employee_name || c.name || c.employee_id || "成员";
          const tokens = num(c.total_tokens ?? c.tokens);
          const evCount = num(c.total_events ?? c.events);
          const pct = Math.max(4, (tokens / maxContribTokens) * 100);
          const cAgents = Array.isArray(c.agents_used) ? c.agents_used.map((a) => renderAgentBadge(a)).join("") : "";
          return `
            <div class="model-bar-row">
              <div class="model-bar-meta">
                <span><strong>${escapeHtml(name)}</strong>${c.department ? ` · ${escapeHtml(c.department)}` : ""} ${cAgents}</span>
                <span class="model-stats">${escapeHtml(formatInt(evCount))} 次交互 · ${escapeHtml(formatCompactTokens(tokens))}</span>
              </div>
              <div class="model-bar-track">
                <div class="model-bar-fill" style="width:${pct.toFixed(1)}%; background:#2563eb"></div>
              </div>
            </div>
          `;
        }).join("")}
      </div>`
    : `<div class="section-empty">暂无贡献者统计</div>`;

  const filesHtml = filesTouched.length > 0
    ? `<div class="file-chip-list">
        ${filesTouched.slice(0, 30).map((f) => {
          const filePath = typeof f === "string" ? f : (f.path || f.file || f.name || "");
          const count = typeof f === "object" ? num(f.touch_count ?? f.count ?? f.touches) : 0;
          const owners = typeof f === "object" && Array.isArray(f.contributors) && f.contributors.length > 0
            ? `贡献者: ${f.contributors.join(", ")}`
            : "";
          return `<span class="tag-pill" title="${escapeHtml(owners)}">${escapeHtml(filePath)}${count > 0 ? ` (${count})` : ""}</span>`;
        }).join("")}
      </div>`
    : `<div class="section-empty">暂无文件变更记录</div>`;

  const displayEvents = collapsePairedHookEvents(events);
  const eventsHtml = displayEvents.length > 0
    ? `<div class="timeline-list">${displayEvents.map((ev) => renderEventCard(ev, { showProject: false, showSession: !isSingleSession && !isTempProject, timelineStyle: true })).join("")}</div>`
    : `<div class="section-empty">暂无时间线事件</div>`;

  if (isSingleSession) {
    const sessFilesSection = filesTouched.length > 0
      ? `<section>
          <h3 class="drawer-section-title">本会话涉及文件 (${filesTouched.length})</h3>
          ${filesHtml}
        </section>`
      : "";
    return `
      <div class="drawer-stat-grid drawer-stat-grid-4">
        <div class="drawer-stat-box">
          <div class="drawer-stat-label">对话轮次</div>
          <div class="drawer-stat-value">${escapeHtml(formatInt(displayEvents.length))} 轮</div>
        </div>
        <div class="drawer-stat-box">
          <div class="drawer-stat-label">Token 消耗</div>
          <div class="drawer-stat-value">${escapeHtml(formatCompactTokens(proj.total_tokens ?? 0))}</div>
        </div>
        <div class="drawer-stat-box">
          <div class="drawer-stat-label">预估费用</div>
          <div class="drawer-stat-value">${escapeHtml(formatUsd(proj.estimated_cost_usd ?? 0))}</div>
        </div>
        <div class="drawer-stat-box">
          <div class="drawer-stat-label">主力模型</div>
          <div class="drawer-stat-value" style="font-size:13px">${escapeHtml(selectedSess.model || "unknown")}</div>
        </div>
      </div>

      ${sessFilesSection}

      <section>
        <h3 class="drawer-section-title">会话对话记录 (${displayEvents.length} 轮)</h3>
        ${eventsHtml}
      </section>
    `;
  }

  const showSessionsView = !isTempProject && sessions.length > 0 && viewMode !== "timeline";
  const progressSummaryHtml = proj.progress_summary && isTempProject
    ? `<section>
        <h3 class="drawer-section-title">近期推进要点</h3>
        <div class="worklog-detail-box" style="margin-top:0">${escapeHtml(proj.progress_summary)}</div>
      </section>`
    : "";

  const contributorsSectionHtml =
    hideSingleContributor && contributors.length <= 1
      ? ""
      : `<section>
          <h3 class="drawer-section-title">贡献者分布</h3>
          ${contribHtml}
        </section>`;

  const viewSwitchHtml =
    !isTempProject && sessions.length > 0
      ? `<div class="segmented-control" role="group" aria-label="切换项目视图">
          <button type="button" class="seg-btn ${showSessionsView ? "is-active" : ""}" data-detail-view-mode="sessions">按会话 (${escapeHtml(formatInt(sessions.length))})</button>
          <button type="button" class="seg-btn ${!showSessionsView ? "is-active" : ""}" data-detail-view-mode="timeline">全部时间线 (${escapeHtml(formatInt(events.length))})</button>
        </div>`
      : "";

  const mainSectionTitle = showSessionsView
    ? `项目会话 (${formatInt(sessions.length)})`
    : `推进时间线 (${formatInt(events.length)})`;
  const mainSectionBody = showSessionsView
    ? renderSessionCardsHtml(sessions, {
        showContributor: contributors.length > 1,
        projectKey: proj.project_key || cached?.project_key || "",
        projectName: proj.project_name || cached?.project_name || ""
      })
    : eventsHtml;

  return `
    <div class="drawer-stat-grid drawer-stat-grid-4">
      <div class="drawer-stat-box">
        <div class="drawer-stat-label">会话数</div>
        <div class="drawer-stat-value">${escapeHtml(formatInt(proj.total_sessions || sessions.length || 1))} 个</div>
      </div>
      <div class="drawer-stat-box">
        <div class="drawer-stat-label">累计交互</div>
        <div class="drawer-stat-value">${escapeHtml(formatInt(proj.total_events ?? events.length))} 次</div>
      </div>
      <div class="drawer-stat-box">
        <div class="drawer-stat-label">Token 消耗</div>
        <div class="drawer-stat-value">${escapeHtml(formatCompactTokens(proj.total_tokens ?? 0))}</div>
      </div>
      <div class="drawer-stat-box">
        <div class="drawer-stat-label">预估费用</div>
        <div class="drawer-stat-value">${escapeHtml(formatUsd(proj.estimated_cost_usd ?? 0))}</div>
      </div>
    </div>

    ${progressSummaryHtml}
    ${contributorsSectionHtml}

    <section>
      <div class="project-detail-section-head">
        <h3 class="drawer-section-title" style="margin:0">${escapeHtml(mainSectionTitle)}</h3>
        ${viewSwitchHtml}
      </div>
      ${mainSectionBody}
    </section>

    <section>
      <h3 class="drawer-section-title">涉及高频文件 (${filesTouched.length})</h3>
      ${filesHtml}
    </section>
  `;
}

async function loadProjectDetailPane(node) {
  if (!el.projectDetailPane || !node?.projectKey) return;
  const seq = ++state.projectDetailSeq;
  el.projectDetailPane.dataset.loaded = "true";

  const breadcrumbParts = [];
  if (node.department) breadcrumbParts.push(node.department);
  if (node.employeeName) breadcrumbParts.push(node.employeeName);
  if (node.agent) breadcrumbParts.push(getAgentMeta(node.agent).label);
  if (node.sessionId) breadcrumbParts.push(node.projectName || node.projectKey);

  const matchingAgents = buildProjectAgentItems(
    (state.projectTreeRows || []).filter((r) => {
      if (r.project_key !== node.projectKey) return false;
      if (node.employeeId && (r.employee_id || "unknown") !== node.employeeId) return false;
      return true;
    })
  );

  const toolsHtml = !node.sessionId && matchingAgents.length > 1
    ? `<div class="project-detail-tools" role="group" aria-label="按工具过滤时间线">
        <button type="button" class="chip-btn ${!node.agent ? "is-active" : ""}" data-detail-agent="">全部工具</button>
        ${matchingAgents
          .map((ag) => {
            const meta = getAgentMeta(ag.agent_type);
            const active = node.agent === ag.agent_type ? "is-active" : "";
            return `<button type="button" class="chip-btn ${active}" data-detail-agent="${escapeHtml(ag.agent_type)}">${escapeHtml(meta.label)}</button>`;
          })
          .join("")}
      </div>`
    : (matchingAgents.length === 1 ? `<div class="project-detail-tools">${renderAgentBadge(matchingAgents[0].agent_type)}</div>` : "");

  const loadingDisp = parseProjectDisplay(node.projectKey, node.projectName);
  const loadingTitle = node.sessionId
    ? (node.sessionTitle || node.sessionId)
    : loadingDisp.label;

  el.projectDetailPane.innerHTML = `
    <div class="project-detail-header">
      <div>
        ${breadcrumbParts.length > 0 ? `<div class="project-detail-breadcrumb">${escapeHtml(breadcrumbParts.join(" / "))}</div>` : ""}
        <div class="project-title-row">
          ${!node.sessionId && loadingDisp.isTemp ? renderTempBadge(true) : ""}
          <h3 class="project-detail-title">${escapeHtml(loadingTitle)}</h3>
        </div>
        <p class="project-detail-sub">${escapeHtml(node.projectKey)}</p>
      </div>
      ${toolsHtml}
    </div>
    <div class="section-empty">正在加载${node.sessionId ? "会话详情" : "项目推进详情"}...</div>
  `;

  try {
    const params = withOverviewFilterQuery(
      new URLSearchParams({ days: String(state.days), limit: node.sessionId ? "200" : "30" })
    );
    if (node.employeeId) {
      params.set("employee_id", node.employeeId);
    }
    if (node.agent) {
      params.set("agent", node.agent);
    }
    if (node.sessionId) {
      params.set("session_id", node.sessionId);
    }
    const data = await apiFetch(
      `/api/v1/projects/${encodeURIComponent(node.projectKey)}/timeline?${params.toString()}`
    );
    if (seq !== state.projectDetailSeq) return;

    const proj = data.project || {};
    const displayProjectName = proj.project_name || node.projectName || node.projectKey;
    const projDisp = parseProjectDisplay(proj.project_key || node.projectKey, displayProjectName);
    const activeSession = node.sessionId ? (data.selected_session || null) : null;
    const effectiveSessionId = activeSession ? node.sessionId : "";

    if (node.sessionId && !activeSession && state.selectedProjectNode?.projectKey === node.projectKey) {
      state.selectedProjectNode = { ...state.selectedProjectNode, sessionId: "", sessionTitle: "" };
    }

    const headerTitle = activeSession
      ? (activeSession.title || node.sessionTitle || activeSession.session_id)
      : projDisp.label;

    const metaParts = activeSession
      ? [
          `所属项目: ${projDisp.label}`,
          `会话ID: ${activeSession.session_id}`,
          proj.git_branch ? `分支: ${proj.git_branch}` : ""
        ].filter(Boolean)
      : (() => {
          const parts = [proj.project_key || node.projectKey];
          if (proj.git_branch) parts.push(`分支: ${proj.git_branch}`);
          if (proj.git_repo) parts.push(proj.git_repo);
          else if (proj.workspace_path) parts.push(proj.workspace_path);
          return parts;
        })();

    const canRename = !isPersonalOnly() && !activeSession;
    const renameBtnHtml = canRename
      ? `<button type="button" id="btn-rename-project" class="btn btn-ghost btn-sm btn-rename-project" title="设置项目中文别名或显示名">重命名</button>`
      : "";
    const renameFormHtml = canRename
      ? `<form id="project-rename-form" class="project-rename-form is-hidden">
          <input type="text" id="project-rename-input" class="text-input project-rename-input" value="${escapeHtml(displayProjectName)}" placeholder="输入项目显示名（留空恢复默认）" maxlength="120" />
          <button type="submit" class="btn btn-primary btn-sm">保存</button>
          <button type="button" id="btn-cancel-rename-project" class="btn btn-secondary btn-sm">取消</button>
        </form>`
      : "";

    const backBtnHtml = activeSession
      ? `<button type="button" id="btn-back-to-project-sessions" class="btn btn-secondary btn-sm btn-back-sessions">← 返回「${escapeHtml(projDisp.label)}」全部会话</button>`
      : "";
    const headerRightHtml = activeSession
      ? `<div class="project-detail-tools">
          <button
            type="button"
            class="btn btn-primary btn-sm"
            data-share-session="${escapeHtml(activeSession.session_id)}"
            data-share-title="${escapeHtml(headerTitle)}"
            data-share-project-key="${escapeHtml(proj.project_key || node.projectKey)}"
            data-share-project-name="${escapeHtml(projDisp.label)}"
          >分享给同事</button>
          ${renderAgentBadge(activeSession.agent_type)}
        </div>`
      : toolsHtml;

    const bodyHtml = buildProjectDetailBodyHtml(data, proj, {
      hideSingleContributor: Boolean(node.employeeId),
      sessionId: effectiveSessionId,
      viewMode: state.projectDetailViewMode
    });

    el.projectDetailPane.innerHTML = `
      <div class="project-detail-header">
        <div>
          ${backBtnHtml}
          ${breadcrumbParts.length > 0 ? `<div class="project-detail-breadcrumb">${escapeHtml(breadcrumbParts.join(" / "))}</div>` : ""}
          <div class="project-title-row">
            ${!activeSession && projDisp.isTemp ? renderTempBadge(true) : ""}
            <h3 class="project-detail-title">${escapeHtml(headerTitle)}</h3>
            ${renameBtnHtml}
          </div>
          ${renameFormHtml}
          <p class="project-detail-sub">${escapeHtml(metaParts.join(" · "))}</p>
        </div>
        ${headerRightHtml}
      </div>
      <div class="project-detail-body">${bodyHtml}</div>
    `;

    const btnBack = document.getElementById("btn-back-to-project-sessions");
    if (btnBack) {
      btnBack.addEventListener("click", () => {
        if (!state.selectedProjectNode) return;
        state.selectedProjectNode = {
          ...state.selectedProjectNode,
          sessionId: "",
          sessionTitle: ""
        };
        renderProjects(state.projects, state.projectTreeRows);
        loadProjectDetailPane(state.selectedProjectNode);
      });
    }

    function bindProjectDetailBodyEvents() {
      el.projectDetailPane.querySelectorAll("[data-share-session]").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          openShareModal({
            mode: "create",
            sessionId: btn.dataset.shareSession || "",
            title: btn.dataset.shareTitle || "",
            projectKey: btn.dataset.shareProjectKey || "",
            projectName: btn.dataset.shareProjectName || ""
          });
        });
      });

      el.projectDetailPane.querySelectorAll("[data-session-card]").forEach((card) => {
        const openCardSession = () => {
          if (!state.selectedProjectNode) return;
          const sid = card.dataset.sessionCard || "";
          const stitle = card.dataset.sessionTitle || "";
          if (!sid) return;
          const dept = state.selectedProjectNode.department || "";
          const emp = state.selectedProjectNode.employeeId || "";
          const ag = state.selectedProjectNode.agent || "";
          const sessNodeKey = state.projectTreeGroupMode === "agent" && ag
            ? `sess:ag:${dept}:${emp}:${ag}:${state.selectedProjectNode.projectKey}`
            : `sess:proj:${dept}:${emp}:${state.selectedProjectNode.projectKey}`;
          state.projectSessionExpanded.add(sessNodeKey);
          state.selectedProjectNode = {
            ...state.selectedProjectNode,
            sessionId: sid,
            sessionTitle: stitle
          };
          renderProjects(state.projects, state.projectTreeRows);
          loadProjectDetailPane(state.selectedProjectNode);
        };
        card.addEventListener("click", openCardSession);
        card.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openCardSession();
          }
        });
      });

      el.projectDetailPane.querySelectorAll("[data-detail-view-mode]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const mode = btn.dataset.detailViewMode;
          if (!mode || mode === state.projectDetailViewMode) return;
          state.projectDetailViewMode = mode;
          const body = el.projectDetailPane.querySelector(".project-detail-body");
          if (body) {
            body.innerHTML = buildProjectDetailBodyHtml(data, proj, {
              hideSingleContributor: Boolean(node.employeeId),
              sessionId: effectiveSessionId,
              viewMode: state.projectDetailViewMode
            });
            bindProjectDetailBodyEvents();
          }
        });
      });
    }
    bindProjectDetailBodyEvents();

    if (canRename) {
      const btnRename = document.getElementById("btn-rename-project");
      const renameForm = document.getElementById("project-rename-form");
      const renameInput = document.getElementById("project-rename-input");
      const btnCancelRename = document.getElementById("btn-cancel-rename-project");

      if (btnRename && renameForm && renameInput && btnCancelRename) {
        btnRename.addEventListener("click", () => {
          renameForm.classList.remove("is-hidden");
          btnRename.classList.add("is-hidden");
          renameInput.value = displayProjectName;
          renameInput.focus();
          renameInput.select();
        });

        const cancelRename = () => {
          renameForm.classList.add("is-hidden");
          btnRename.classList.remove("is-hidden");
        };

        btnCancelRename.addEventListener("click", cancelRename);
        renameInput.addEventListener("keydown", (e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            cancelRename();
          }
        });

        renameForm.addEventListener("submit", async (e) => {
          e.preventDefault();
          const nextName = renameInput.value.trim();
          const submitBtn = renameForm.querySelector('button[type="submit"]');
          if (submitBtn) submitBtn.disabled = true;
          try {
            const payload = { display_name: nextName };
            if (isSuperAdmin() && state.selectedEnterpriseId) {
              payload.enterprise_id = state.selectedEnterpriseId;
            }
            await apiFetch(`/api/v1/projects/${encodeURIComponent(node.projectKey)}`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload)
            });
            if (state.selectedProjectNode && state.selectedProjectNode.projectKey === node.projectKey) {
              state.selectedProjectNode = {
                ...state.selectedProjectNode,
                projectName: nextName || node.projectKey
              };
            }
            showToast(nextName ? `已将项目重命名为「${nextName}」` : "已恢复默认项目名");
            await loadDashboard();
          } catch (err) {
            showToast(`保存项目名失败：${err.message}`);
            if (submitBtn) submitBtn.disabled = false;
          }
        });
      }
    }

    el.projectDetailPane.querySelectorAll("[data-detail-agent]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!state.selectedProjectNode) return;
        state.selectedProjectNode = {
          ...state.selectedProjectNode,
          agent: btn.dataset.detailAgent || "",
          sessionId: "",
          sessionTitle: ""
        };
        renderProjects(state.projects, state.projectTreeRows);
        loadProjectDetailPane(state.selectedProjectNode);
      });
    });
  } catch (err) {
    if (seq !== state.projectDetailSeq) return;
    el.projectDetailPane.innerHTML = `<div class="section-empty">加载项目详情失败：${escapeHtml(err.message)}</div>`;
  }
}

async function openProjectDrawer(projectKey, sessionId = "") {
  const cached = state.projects.find((p) => (p.project_key || p.key) === projectKey);
  const cachedDisp = parseProjectDisplay(projectKey, cached?.project_name || projectKey);
  openDrawer(sessionId ? "会话详情" : "项目推进详情", cachedDisp.label, projectKey);

  try {
    const params = withOverviewFilterQuery(
      new URLSearchParams({ days: String(state.days), limit: sessionId ? "200" : "30" })
    );
    if (sessionId) {
      params.set("session_id", sessionId);
    }
    const data = await apiFetch(
      `/api/v1/projects/${encodeURIComponent(projectKey)}/timeline?${params.toString()}`
    );
    const proj = data.project || cached || {};
    const activeSess = sessionId ? (data.selected_session || null) : null;
    const projName = proj.project_name || proj.name || projectKey;
    const projDisp = parseProjectDisplay(proj.project_key || projectKey, projName);

    if (activeSess) {
      el.drawerTitle.textContent = activeSess.title || sessionId;
    } else {
      el.drawerTitle.innerHTML = `${projDisp.isTemp ? `${renderTempBadge(true)} ` : ""}${escapeHtml(projDisp.label)}`;
    }
    const metaParts = activeSess
      ? [`${projDisp.label} · Session ${activeSess.session_id}`]
      : [
          proj.project_key || projectKey,
          proj.git_branch ? `分支: ${proj.git_branch}` : "",
          proj.git_repo || proj.workspace_path || ""
        ].filter(Boolean);
    el.drawerSubtitle.textContent = metaParts.join(" · ");

    const backBtn = activeSess
      ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:12px">
          <button type="button" class="btn btn-secondary btn-sm btn-back-sessions" id="drawer-back-project">← 返回「${escapeHtml(projDisp.label)}」全部会话</button>
          <button
            type="button"
            class="btn btn-primary btn-sm"
            data-share-session="${escapeHtml(activeSess.session_id)}"
            data-share-title="${escapeHtml(activeSess.title || sessionId)}"
            data-share-project-key="${escapeHtml(proj.project_key || projectKey)}"
            data-share-project-name="${escapeHtml(projDisp.label)}"
          >分享给同事</button>
        </div>`
      : "";
    el.drawerBody.innerHTML =
      backBtn +
      buildProjectDetailBodyHtml(data, cached, {
        sessionId: activeSess ? sessionId : "",
        viewMode: "sessions"
      });

    const drawerBack = document.getElementById("drawer-back-project");
    if (drawerBack) {
      drawerBack.addEventListener("click", () => openProjectDrawer(projectKey, ""));
    }
    el.drawerBody.querySelectorAll("[data-share-session]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openShareModal({
          mode: "create",
          sessionId: btn.dataset.shareSession || "",
          title: btn.dataset.shareTitle || "",
          projectKey: btn.dataset.shareProjectKey || "",
          projectName: btn.dataset.shareProjectName || ""
        });
      });
    });
    el.drawerBody.querySelectorAll("[data-session-card]").forEach((card) => {
      card.addEventListener("click", () => {
        const sid = card.dataset.sessionCard || "";
        if (sid) openProjectDrawer(projectKey, sid);
      });
    });
  } catch (err) {
    el.drawerBody.innerHTML = `<div class="section-empty">加载项目详情失败：${escapeHtml(err.message)}</div>`;
  }
}

async function openEmployeeDrawer(employeeId) {
  const cached = state.employees.find((e) => (e.employee_id || e.id) === employeeId);
  openDrawer("员工工作动态", cached?.employee_name || employeeId, cached?.department || "");

  try {
    const params = withOverviewFilterQuery(new URLSearchParams({ days: String(state.days), limit: "50" }));
    const data = await apiFetch(
      `/api/v1/employees/${encodeURIComponent(employeeId)}/activity?${params.toString()}`
    );
    const emp = data.employee || cached || {};
    const projects = Array.isArray(data.projects) ? data.projects : [];
    const events = collapsePairedHookEvents(Array.isArray(data.events) ? data.events : []);

    el.drawerTitle.textContent = emp.employee_name || emp.name || employeeId;
    const subParts = [emp.department || "未分配部门"];
    if (emp.email) subParts.push(emp.email);
    el.drawerSubtitle.textContent = subParts.join(" · ");

    const projHtml = projects.length > 0
      ? `<div class="legend-list">
          ${projects.map((p) => {
            const pDisp = parseProjectDisplay(p.project_key, p.project_name);
            return `
            <div class="legend-item legend-item-clickable" data-emp-proj-key="${escapeHtml(p.project_key || "")}">
              <div class="legend-left">
                ${pDisp.isTemp ? renderTempBadge() : ""}
                <strong>${escapeHtml(pDisp.label)}</strong>
              </div>
              <div class="legend-right">
                <span>${escapeHtml(formatInt(p.total_events ?? p.events))} 次</span>
                <span>${escapeHtml(formatCompactTokens(p.total_tokens ?? p.tokens))}</span>
              </div>
            </div>
          `;
          }).join("")}
        </div>`
      : `<div class="section-empty">暂无参与项目记录</div>`;

    const eventsHtml = events.length > 0
      ? `<div class="timeline-list">${events.map((ev) => renderEventCard(ev, { showEmployee: false, showSession: true, timelineStyle: true })).join("")}</div>`
      : `<div class="section-empty">暂无工作明细记录</div>`;

    el.drawerBody.innerHTML = `
      <div class="drawer-stat-grid">
        <div class="drawer-stat-box">
          <div class="drawer-stat-label">交互轮次</div>
          <div class="drawer-stat-value">${escapeHtml(formatInt(emp.total_events ?? events.length))} 次</div>
        </div>
        <div class="drawer-stat-box">
          <div class="drawer-stat-label">Token 消耗</div>
          <div class="drawer-stat-value">${escapeHtml(formatCompactTokens(emp.total_tokens ?? 0))}</div>
        </div>
        <div class="drawer-stat-box">
          <div class="drawer-stat-label">预估费用</div>
          <div class="drawer-stat-value">${escapeHtml(formatUsd(emp.estimated_cost_usd ?? 0))}</div>
        </div>
      </div>

      <section>
        <h3 class="drawer-section-title">最近参与项目 (${projects.length})</h3>
        ${projHtml}
      </section>

      <section>
        <h3 class="drawer-section-title">工作明细时间线 (${events.length})</h3>
        ${eventsHtml}
      </section>
    `;

    el.drawerBody.querySelectorAll("[data-emp-proj-key]").forEach((row) => {
      row.addEventListener("click", () => {
        const pk = row.dataset.empProjKey || "";
        if (pk) openProjectDrawer(pk, "");
      });
    });
  } catch (err) {
    el.drawerBody.innerHTML = `<div class="section-empty">加载员工动态失败：${escapeHtml(err.message)}</div>`;
  }
}

/* ==================== MCP 指引弹窗与个人 Token 轮换 ==================== */
function applyPersonalTokenToMcpSnippet(rawText, client, transport, token) {
  if (!token) return rawText;

  if (client === "codex" && transport === "http") {
    const mcpUrl = state.mcpConfig?.http?.url || `${getServerOrigin()}/mcp`;
    return [
      "[mcp_servers.model-reporter]",
      `url = "${mcpUrl}"`,
      `http_headers = { Authorization = "Bearer ${token}" }`
    ].join("\n");
  }

  try {
    const parsed = JSON.parse(rawText);
    const servers = parsed.mcpServers || parsed.mcp_servers;
    if (servers && servers["model-reporter"]) {
      const entry = servers["model-reporter"];
      if (transport === "http") {
        entry.headers = {
          ...(entry.headers || {}),
          Authorization: `Bearer ${token}`
        };
      } else {
        entry.env = {
          ...(entry.env || {}),
          SERVER_URL: state.mcpConfig?.base_url || getServerOrigin(),
          ADMIN_API_KEY: token
        };
      }
      return JSON.stringify(parsed, null, 2);
    }
  } catch {
    // Fallback string replacement below
  }

  return rawText.replace(/<ADMIN_API_KEY>/g, token);
}

function getMcpSnippetForClient(config, client, transport) {
  if (!config) return "";
  const clients = config.clients || {};
  const clientEntry = clients[client];
  let snippet = "";

  if (clientEntry) {
    if (typeof clientEntry === "string") {
      snippet = clientEntry;
    } else if (client === "codex" && transport === "http" && clientEntry.toml_snippet) {
      snippet = clientEntry.toml_snippet;
    } else if (clientEntry[transport]) {
      snippet = typeof clientEntry[transport] === "string"
        ? clientEntry[transport]
        : JSON.stringify(clientEntry[transport], null, 2);
    } else {
      snippet = JSON.stringify(clientEntry, null, 2);
    }
  } else if (config[transport]) {
    snippet = JSON.stringify(config[transport], null, 2);
  } else {
    snippet = JSON.stringify(config, null, 2);
  }

  return applyPersonalTokenToMcpSnippet(snippet, client, transport, state.personalMcpToken);
}

function renderMcpCode() {
  el.mcpScopeTag.textContent = getUserScopeLabel();
  el.btnRotateMcpToken.classList.toggle("is-hidden", state.authMethod !== "session");

  if (state.personalMcpToken) {
    el.mcpTokenResult.classList.remove("is-hidden");
    el.mcpGeneratedToken.textContent = state.personalMcpToken;
  } else {
    el.mcpTokenResult.classList.add("is-hidden");
  }

  if (!state.mcpConfig) {
    el.mcpConfigCode.textContent = "正在加载 MCP 配置模板...";
    return;
  }

  const clientEntry = state.mcpConfig.clients?.[state.activeMcpClient];
  const hasBothTransports = Boolean(
    (clientEntry && typeof clientEntry === "object" && clientEntry.http && clientEntry.stdio) ||
    (!clientEntry && state.mcpConfig.http && state.mcpConfig.stdio)
  );

  el.mcpTransportToggle.classList.toggle("is-hidden", !hasBothTransports);
  el.mcpTransportToggle.querySelectorAll("[data-transport]").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.transport === state.activeMcpTransport);
  });

  const configPath = clientEntry?.config_file || clientEntry?.config_path || "";
  const hintParts = [];
  if (configPath) hintParts.push(`配置文件：${configPath}`);
  if (clientEntry?.cli_command) {
    const cliCmd = state.personalMcpToken
      ? `${clientEntry.cli_command} --header "Authorization: Bearer ${state.personalMcpToken}"`
      : clientEntry.cli_command;
    hintParts.push(`快捷命令：${cliCmd}`);
  }
  if (clientEntry?.description) hintParts.push(clientEntry.description);
  el.mcpClientHint.textContent = hintParts.length > 0
    ? hintParts.join(" · ")
    : "可直接复制下方配置添加到对应客户端的 MCP 配置中";

  el.mcpConfigCode.textContent = getMcpSnippetForClient(
    state.mcpConfig,
    state.activeMcpClient,
    state.activeMcpTransport
  );

  const samplePrompts = state.mcpConfig.sample_prompts;
  if (Array.isArray(samplePrompts) && samplePrompts.length > 0) {
    const chipsBox = document.querySelector(".prompt-chips");
    if (chipsBox) {
      chipsBox.innerHTML = samplePrompts.map((p) => (
        `<button type="button" class="prompt-chip" data-copy="${escapeHtml(p)}">“${escapeHtml(p)}”</button>`
      )).join("");
      chipsBox.querySelectorAll(".prompt-chip").forEach((chip) => {
        chip.addEventListener("click", () => {
          copyText(chip.dataset.copy || chip.textContent, "已复制示例提问");
        });
      });
    }
  }
}

async function openMcpModal() {
  closeModals();
  el.modalBackdrop.classList.remove("is-hidden");
  el.mcpModal.classList.remove("is-hidden");

  if (!state.mcpConfig) {
    el.mcpConfigCode.textContent = "正在获取服务端 MCP 配置模板...";
    try {
      state.mcpConfig = await apiFetch("/api/v1/mcp/config");
    } catch (err) {
      el.mcpConfigCode.textContent = `获取配置失败：${err.message}`;
      return;
    }
  }
  renderMcpCode();
}

async function handleRotateMcpToken() {
  el.btnRotateMcpToken.disabled = true;
  try {
    const res = await apiFetch("/api/auth/token/rotate", { method: "POST" });
    state.personalMcpToken = res.token || "";
    renderMcpCode();
    showToast("已生成个人 MCP Token 并同步填入模板");
  } catch (err) {
    showToast(`生成 Token 失败：${err.message}`);
  } finally {
    el.btnRotateMcpToken.disabled = false;
  }
}

function openAuthModal() {
  closeModals();
  el.authKeyInput.value = state.adminApiKey;
  el.modalBackdrop.classList.remove("is-hidden");
  el.authModal.classList.remove("is-hidden");
  el.authKeyInput.focus();
}

function openPasswordModal() {
  closeModals();
  el.pwdCurrent.value = "";
  el.pwdNext.value = "";
  el.pwdConfirm.value = "";
  el.pwdError.classList.add("is-hidden");
  el.pwdError.textContent = "";
  el.modalBackdrop.classList.remove("is-hidden");
  el.passwordModal.classList.remove("is-hidden");
  el.pwdCurrent.focus();
}

/* ==================== 组织架构树视图 & 管理弹窗 ==================== */
function flattenDepartments(nodes, prefix = "") {
  const out = [];
  (nodes || []).forEach((node) => {
    const label = prefix ? `${prefix} / ${node.name}` : node.name;
    out.push({ id: node.id, name: node.name, label, parent_id: node.parent_id });
    if (Array.isArray(node.children) && node.children.length > 0) {
      out.push(...flattenDepartments(node.children, label));
    }
  });
  return out;
}

function collectTreeStats(nodes) {
  let deptCount = 0;
  let memberCount = 0;
  const walk = (list) => {
    (list || []).forEach((n) => {
      deptCount += 1;
      memberCount += Array.isArray(n.members) ? n.members.length : 0;
      if (Array.isArray(n.children)) walk(n.children);
    });
  };
  walk(nodes);
  return { deptCount, memberCount };
}

function collectAllDeptIds(nodes, out = []) {
  (nodes || []).forEach((n) => {
    out.push(n.id);
    if (Array.isArray(n.children)) collectAllDeptIds(n.children, out);
  });
  return out;
}

function findDeptById(nodes, deptId) {
  for (const n of nodes || []) {
    if (n.id === deptId) return n;
    if (Array.isArray(n.children)) {
      const found = findDeptById(n.children, deptId);
      if (found) return found;
    }
  }
  return null;
}

function collectDescendantIds(deptNode, out = new Set()) {
  if (!deptNode) return out;
  out.add(deptNode.id);
  (deptNode.children || []).forEach((c) => collectDescendantIds(c, out));
  return out;
}

function maskIngestKey(key) {
  if (!key) return "--";
  if (state.ingestKeyRevealed) return key;
  if (key.length <= 12) return `${key.slice(0, 4)}••••••`;
  return `${key.slice(0, 10)}••••••••${key.slice(-4)}`;
}

function renderEnterpriseSwitcher() {
  const list = state.enterprises || [];
  const current = state.selectedEnterpriseId || "";
  el.enterpriseSwitcher.innerHTML = [
    `<option value="">全部企业</option>`,
    ...list.map((ent) => `<option value="${escapeHtml(ent.id)}">${escapeHtml(ent.name)} (${escapeHtml(ent.slug)})</option>`)
  ].join("");
  el.enterpriseSwitcher.value = list.some((e) => e.id === current) ? current : "";
}

function renderOrgSuperEnterprises() {
  const showSuperBar = isSuperAdmin();
  el.orgSuperBar.classList.toggle("is-hidden", !showSuperBar);
  if (!showSuperBar) return;

  const activeEntId = state.orgTreeData?.enterprise?.id || state.selectedEnterpriseId || state.enterprises[0]?.id || "";
  if (state.enterprises.length === 0) {
    el.orgEnterpriseList.innerHTML = `<div class="section-empty">暂无企业数据</div>`;
    return;
  }

  el.orgEnterpriseList.innerHTML = state.enterprises.map((ent) => `
    <button type="button" class="enterprise-pill-btn ${ent.id === activeEntId ? "is-active" : ""}" data-ent-id="${escapeHtml(ent.id)}">
      <span>${escapeHtml(ent.name)}</span>
      <span class="enterprise-pill-slug">${escapeHtml(ent.slug)}</span>
    </button>
  `).join("");

  el.orgEnterpriseList.querySelectorAll(".enterprise-pill-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const entId = btn.dataset.entId;
      state.selectedEnterpriseId = entId;
      renderEnterpriseSwitcher();
      loadOrgView();
    });
  });
}

function renderMemberRowHtml(member, writable) {
  const name = member.display_name || member.username || "未命名";
  const isSelf = state.currentUser?.id && Number(member.id) === Number(state.currentUser.id);
  const actionsHtml = writable ? `
    <div class="org-member-actions">
      <button type="button" class="btn btn-secondary btn-sm btn-edit-org-user" data-user-id="${escapeHtml(member.id)}">编辑</button>
      <button type="button" class="btn btn-ghost btn-sm btn-danger-ghost btn-delete-org-user" data-user-id="${escapeHtml(member.id)}" data-user-name="${escapeHtml(name)}" ${isSelf ? "disabled title='不能删除当前登录账号'" : ""}>删除</button>
    </div>
  ` : "";

  return `
    <div class="org-member-row">
      <div class="org-member-info">
        <span class="avatar">${escapeHtml(getInitials(name))}</span>
        <div>
          <div class="org-member-name-row">
            <strong>${escapeHtml(name)}</strong>
            ${renderRoleBadge(member.role)}
            ${isSelf ? `<span class="tag-pill">当前账号</span>` : ""}
          </div>
          <div class="org-member-sub">
            <span>@${escapeHtml(member.username || "")}</span>
            ${member.employee_id ? `<span>工号: ${escapeHtml(member.employee_id)}</span>` : ""}
            ${member.email ? `<span>${escapeHtml(member.email)}</span>` : ""}
          </div>
        </div>
      </div>
      ${actionsHtml}
    </div>
  `;
}

function renderDeptTreeNodesHtml(nodes, writable) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return "";
  }

  return `
    <ul class="org-tree-list">
      ${nodes.map((node) => {
        const isCollapsed = state.collapsedDeptIds.has(node.id);
        const members = Array.isArray(node.members) ? node.members : [];
        const children = Array.isArray(node.children) ? node.children : [];
        const hasChildren = children.length > 0;
        const memberCount = num(node.member_count ?? node.total_member_count, members.length);
        const canDelete = writable && !hasChildren && members.length === 0;

        const adminActions = writable ? `
          <div class="org-node-actions">
            <button type="button" class="btn btn-secondary btn-sm btn-add-child-dept" data-parent-id="${escapeHtml(node.id)}" data-parent-name="${escapeHtml(node.name)}">+ 子部门</button>
            <button type="button" class="btn btn-secondary btn-sm btn-edit-dept" data-dept-id="${escapeHtml(node.id)}">编辑</button>
            <button type="button" class="btn btn-ghost btn-sm btn-danger-ghost btn-delete-dept" data-dept-id="${escapeHtml(node.id)}" data-dept-name="${escapeHtml(node.name)}" ${canDelete ? "" : "disabled title='仅支持删除无子部门且无成员的空部门'"}>删除</button>
          </div>
        ` : "";

        const membersHtml = members.length > 0
          ? `<div class="org-members-list">${members.map((m) => renderMemberRowHtml(m, writable)).join("")}</div>`
          : `<div class="org-empty-members">该部门暂无直属成员</div>`;

        const childrenHtml = hasChildren && !isCollapsed
          ? `<ul class="org-tree-children">${children.map((c) => renderSingleChildLi(c, writable)).join("")}</ul>`
          : "";

        return `
          <li class="org-tree-node">
            <div class="org-node-card">
              <div class="org-node-header">
                <div class="org-node-left">
                  <button type="button" class="org-collapse-btn ${isCollapsed ? "is-collapsed" : ""}" data-toggle-dept="${escapeHtml(node.id)}" aria-label="展开或收起部门">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                      <polyline points="6 9 12 15 18 9" />
                    </svg>
                  </button>
                  <span class="org-node-title">${escapeHtml(node.name)}</span>
                  ${node.code ? `<span class="tag-pill">${escapeHtml(node.code)}</span>` : ""}
                  <span class="count-badge">${escapeHtml(formatInt(memberCount))} 人</span>
                </div>
                ${adminActions}
              </div>
              ${isCollapsed ? "" : membersHtml}
            </div>
            ${childrenHtml}
          </li>
        `;
      }).join("")}
    </ul>
  `;
}

function renderSingleChildLi(node, writable) {
  const isCollapsed = state.collapsedDeptIds.has(node.id);
  const members = Array.isArray(node.members) ? node.members : [];
  const children = Array.isArray(node.children) ? node.children : [];
  const hasChildren = children.length > 0;
  const memberCount = num(node.member_count ?? node.total_member_count, members.length);
  const canDelete = writable && !hasChildren && members.length === 0;

  const adminActions = writable ? `
    <div class="org-node-actions">
      <button type="button" class="btn btn-secondary btn-sm btn-add-child-dept" data-parent-id="${escapeHtml(node.id)}" data-parent-name="${escapeHtml(node.name)}">+ 子部门</button>
      <button type="button" class="btn btn-secondary btn-sm btn-edit-dept" data-dept-id="${escapeHtml(node.id)}">编辑</button>
      <button type="button" class="btn btn-ghost btn-sm btn-danger-ghost btn-delete-dept" data-dept-id="${escapeHtml(node.id)}" data-dept-name="${escapeHtml(node.name)}" ${canDelete ? "" : "disabled title='仅支持删除无子部门且无成员的空部门'"}>删除</button>
    </div>
  ` : "";

  const membersHtml = members.length > 0
    ? `<div class="org-members-list">${members.map((m) => renderMemberRowHtml(m, writable)).join("")}</div>`
    : `<div class="org-empty-members">该部门暂无直属成员</div>`;

  const childrenHtml = hasChildren && !isCollapsed
    ? `<ul class="org-tree-children">${children.map((c) => renderSingleChildLi(c, writable)).join("")}</ul>`
    : "";

  return `
    <li class="org-tree-node">
      <div class="org-node-card">
        <div class="org-node-header">
          <div class="org-node-left">
            <button type="button" class="org-collapse-btn ${isCollapsed ? "is-collapsed" : ""}" data-toggle-dept="${escapeHtml(node.id)}" aria-label="展开或收起部门">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </button>
            <span class="org-node-title">${escapeHtml(node.name)}</span>
            ${node.code ? `<span class="tag-pill">${escapeHtml(node.code)}</span>` : ""}
            <span class="count-badge">${escapeHtml(formatInt(memberCount))} 人</span>
          </div>
          ${adminActions}
        </div>
        ${isCollapsed ? "" : membersHtml}
      </div>
      ${childrenHtml}
    </li>
  `;
}

function renderOrgTreeView() {
  renderOrgSuperEnterprises();
  const data = state.orgTreeData;
  if (!data) return;

  const ent = data.enterprise || {};
  const tree = Array.isArray(data.tree) ? data.tree : [];
  const unassigned = Array.isArray(data.unassigned_members) ? data.unassigned_members : [];
  const writable = canManageOrg();

  el.orgEntName.textContent = ent.name || "组织架构树";
  el.orgEntSlug.textContent = ent.slug ? `org: ${ent.slug}` : "--";
  el.orgReadonlyBadge.classList.toggle("is-hidden", writable);
  if (!writable) {
    el.orgReadonlyBadge.textContent = isPersonalOnly() ? "个人归属视图" : "只读子树视图";
  }

  if (isPersonalOnly()) {
    el.orgEntDesc.textContent = "展示您所在的企业部门归属路径及本人账号信息";
  } else if (state.currentUser?.role === "dept_admin") {
    el.orgEntDesc.textContent = "部门管理员只读视图：展示您所管辖部门及其下级全部子部门成员";
  } else {
    el.orgEntDesc.textContent = "支持可视化调整企业部门树形结构、分配成员角色与轮换企业上报密钥";
  }

  el.btnCreateRootDept.classList.toggle("is-hidden", !writable);
  el.btnCreateOrgUser.classList.toggle("is-hidden", !writable);

  const hasIngestKey = Boolean(writable && ent.ingest_key);
  el.orgIngestBox.classList.toggle("is-hidden", !hasIngestKey);
  if (hasIngestKey) {
    el.orgIngestKeyValue.textContent = maskIngestKey(ent.ingest_key);
    el.btnToggleIngestKey.textContent = state.ingestKeyRevealed ? "隐藏" : "显示";
  }

  const stats = collectTreeStats(tree);
  const totalMembers = stats.memberCount + unassigned.length;
  el.orgTreeStats.textContent = `${formatInt(stats.deptCount)} 个部门 · ${formatInt(totalMembers)} 位成员`;

  if (tree.length === 0) {
    el.orgTreeContainer.innerHTML = `<div class="section-empty">${writable ? "当前企业尚未创建部门，可点击右上角「+ 新建部门」开始搭建组织树" : "暂无可展示的部门节点"}</div>`;
  } else {
    el.orgTreeContainer.innerHTML = renderDeptTreeNodesHtml(tree, writable);
  }

  el.orgUnassignedSection.classList.toggle("is-hidden", unassigned.length === 0);
  if (unassigned.length > 0) {
    el.orgUnassignedCount.textContent = `${unassigned.length} 人`;
    el.orgUnassignedContainer.innerHTML = unassigned.map((m) => renderMemberRowHtml(m, writable)).join("");
  }

  bindOrgTreeNodeEvents();
}

function findUserInOrgData(userId) {
  const idNum = Number(userId);
  const data = state.orgTreeData;
  if (!data) return null;
  for (const m of data.unassigned_members || []) {
    if (Number(m.id) === idNum) return m;
  }
  const searchTree = (nodes) => {
    for (const n of nodes || []) {
      for (const m of n.members || []) {
        if (Number(m.id) === idNum) return { ...m, department_id: m.department_id || n.id };
      }
      const found = searchTree(n.children);
      if (found) return found;
    }
    return null;
  };
  return searchTree(data.tree);
}

function bindOrgTreeNodeEvents() {
  el.orgTreeContainer.querySelectorAll("[data-toggle-dept]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const deptId = btn.dataset.toggleDept;
      if (state.collapsedDeptIds.has(deptId)) {
        state.collapsedDeptIds.delete(deptId);
      } else {
        state.collapsedDeptIds.add(deptId);
      }
      renderOrgTreeView();
    });
  });

  el.orgTreeContainer.querySelectorAll(".btn-add-child-dept").forEach((btn) => {
    btn.addEventListener("click", () => {
      openOrgModal({
        mode: "create-dept",
        parentId: btn.dataset.parentId || "",
        parentName: btn.dataset.parentName || ""
      });
    });
  });

  el.orgTreeContainer.querySelectorAll(".btn-edit-dept").forEach((btn) => {
    btn.addEventListener("click", () => {
      const dept = findDeptById(state.orgTreeData?.tree, btn.dataset.deptId);
      if (dept) openOrgModal({ mode: "edit-dept", dept });
    });
  });

  el.orgTreeContainer.querySelectorAll(".btn-delete-dept").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const deptId = btn.dataset.deptId;
      const deptName = btn.dataset.deptName || deptId;
      if (!window.confirm(`确定删除空部门「${deptName}」吗？`)) return;
      try {
        await apiFetch(`/api/v1/org/departments/${encodeURIComponent(deptId)}`, { method: "DELETE" });
        showToast(`已删除部门「${deptName}」`);
        await loadOrgView();
      } catch (err) {
        showToast(`删除失败：${err.message}`);
      }
    });
  });

  document.querySelectorAll(".btn-edit-org-user").forEach((btn) => {
    btn.addEventListener("click", () => {
      const user = findUserInOrgData(btn.dataset.userId);
      if (user) openOrgModal({ mode: "edit-user", user });
    });
  });

  document.querySelectorAll(".btn-delete-org-user").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const userId = btn.dataset.userId;
      const userName = btn.dataset.userName || userId;
      if (!window.confirm(`确定删除成员「${userName}」的账号吗？`)) return;
      try {
        await apiFetch(`/api/v1/org/users/${encodeURIComponent(userId)}`, { method: "DELETE" });
        showToast(`已删除成员「${userName}」`);
        await loadOrgView();
      } catch (err) {
        showToast(`删除成员失败：${err.message}`);
      }
    });
  });
}

function openOrgModal(config) {
  closeModals();
  state.orgModalState = config;
  el.orgModalError.classList.add("is-hidden");
  el.orgModalError.textContent = "";

  const tree = state.orgTreeData?.tree || [];
  const flatDepts = flattenDepartments(tree);
  const entId = state.orgTreeData?.enterprise?.id || state.selectedEnterpriseId || state.currentUser?.enterprise_id || "";

  if (config.mode === "create-enterprise") {
    el.orgModalTitle.textContent = "新建企业";
    el.orgModalSubtitle.textContent = "创建独立企业租户，系统将自动生成专属上报密钥 ingest_key";
    el.btnOrgModalSubmit.textContent = "创建企业";
    el.orgModalFields.innerHTML = `
      <div class="form-group">
        <label class="field-label" for="org-field-name">企业名称</label>
        <input type="text" id="org-field-name" class="text-input" placeholder="例如：未来智能科技" required />
      </div>
      <div class="form-group">
        <label class="field-label" for="org-field-slug">企业标识（Slug，英文数字短横线）</label>
        <input type="text" id="org-field-slug" class="text-input" placeholder="例如：futureai" pattern="[a-zA-Z0-9_-]+" required />
      </div>
    `;
  } else if (config.mode === "create-dept" || config.mode === "edit-dept") {
    const isEdit = config.mode === "edit-dept";
    const dept = config.dept || {};
    const excludedIds = isEdit ? collectDescendantIds(dept) : new Set();
    const parentId = isEdit ? (dept.parent_id || "") : (config.parentId || "");

    el.orgModalTitle.textContent = isEdit ? `编辑部门 · ${dept.name}` : (config.parentName ? `在「${config.parentName}」下新建子部门` : "新建部门");
    el.orgModalSubtitle.textContent = isEdit ? "支持修改部门名称、编码与上级部门" : "部门创建后可继续挂载下级子部门与团队成员";
    el.btnOrgModalSubmit.textContent = isEdit ? "保存修改" : "创建部门";

    const parentOptions = [
      `<option value="">（作为顶级部门）</option>`,
      ...flatDepts
        .filter((d) => !excludedIds.has(d.id))
        .map((d) => `<option value="${escapeHtml(d.id)}" ${d.id === parentId ? "selected" : ""}>${escapeHtml(d.label)}</option>`)
    ].join("");

    el.orgModalFields.innerHTML = `
      <input type="hidden" id="org-field-ent-id" value="${escapeHtml(entId)}" />
      <div class="form-group">
        <label class="field-label" for="org-field-dept-name">部门名称</label>
        <input type="text" id="org-field-dept-name" class="text-input" value="${escapeHtml(dept.name || "")}" placeholder="例如：平台架构组" required />
      </div>
      <div class="form-group">
        <label class="field-label" for="org-field-dept-parent">上级部门</label>
        <select id="org-field-dept-parent" class="select-input">${parentOptions}</select>
      </div>
      <div class="form-group">
        <label class="field-label" for="org-field-dept-code">部门编码（可选）</label>
        <input type="text" id="org-field-dept-code" class="text-input" value="${escapeHtml(dept.code || "")}" placeholder="例如：RD-ARCH" />
      </div>
    `;
  } else if (config.mode === "create-user" || config.mode === "edit-user") {
    const isEdit = config.mode === "edit-user";
    const u = config.user || {};
    el.orgModalTitle.textContent = isEdit ? `编辑成员 · ${u.display_name || u.username}` : "新增企业成员";
    el.orgModalSubtitle.textContent = isEdit ? "调整成员所属部门、RBAC 角色或重置密码" : "为本企业新增管理员或开发者账号";
    el.btnOrgModalSubmit.textContent = isEdit ? "保存成员" : "创建成员";

    const deptOptions = [
      `<option value="">（未分配部门）</option>`,
      ...flatDepts.map((d) => `<option value="${escapeHtml(d.id)}" ${d.id === (u.department_id || "") ? "selected" : ""}>${escapeHtml(d.label)}</option>`)
    ].join("");

    const roleOptionsList = [
      ...(isSuperAdmin() ? [{ value: "super_admin", label: "平台超管 (super_admin)" }] : []),
      { value: "org_admin", label: "企业管理员 (org_admin)" },
      { value: "dept_admin", label: "部门管理员 (dept_admin)" },
      { value: "employee", label: "员工个人 (employee)" }
    ];
    const currentRole = u.role || "employee";
    const roleOptions = roleOptionsList
      .map((r) => `<option value="${r.value}" ${r.value === currentRole ? "selected" : ""}>${r.label}</option>`)
      .join("");

    el.orgModalFields.innerHTML = `
      <input type="hidden" id="org-field-ent-id" value="${escapeHtml(entId)}" />
      ${isEdit ? "" : `
        <div class="form-group">
          <label class="field-label" for="org-field-username">登录用户名</label>
          <input type="text" id="org-field-username" class="text-input" placeholder="例如：wangfang" required />
        </div>
      `}
      <div class="form-group">
        <label class="field-label" for="org-field-display-name">成员姓名</label>
        <input type="text" id="org-field-display-name" class="text-input" value="${escapeHtml(u.display_name || "")}" placeholder="例如：王芳" required />
      </div>
      <div class="form-group">
        <label class="field-label" for="org-field-role">RBAC 角色</label>
        <select id="org-field-role" class="select-input">${roleOptions}</select>
      </div>
      <div class="form-group">
        <label class="field-label" for="org-field-user-dept">所属部门</label>
        <select id="org-field-user-dept" class="select-input">${deptOptions}</select>
      </div>
      <div class="form-group">
        <label class="field-label" for="org-field-employee-id">员工工号（用于匹配 agent-reporter 上报）</label>
        <input type="text" id="org-field-employee-id" class="text-input" value="${escapeHtml(u.employee_id || "")}" placeholder="例如：emp-003" />
      </div>
      <div class="form-group">
        <label class="field-label" for="org-field-email">邮箱（可选）</label>
        <input type="email" id="org-field-email" class="text-input" value="${escapeHtml(u.email || "")}" placeholder="例如：wangfang@geekcloud.cn" />
      </div>
      <div class="form-group">
        <label class="field-label" for="org-field-password">${isEdit ? "重置密码（留空则不修改）" : "初始密码（至少 6 位，默认 admin123）"}</label>
        <input type="password" id="org-field-password" class="text-input" value="${isEdit ? "" : "admin123"}" placeholder="${isEdit ? "留空保持原密码" : "至少 6 位"}" ${isEdit ? "" : "minlength=\"6\" required"} />
      </div>
    `;
  }

  el.modalBackdrop.classList.remove("is-hidden");
  el.orgModal.classList.remove("is-hidden");
}

async function handleOrgModalSubmit(e) {
  e.preventDefault();
  const cfg = state.orgModalState;
  if (!cfg) return;

  el.orgModalError.classList.add("is-hidden");
  el.btnOrgModalSubmit.disabled = true;

  try {
    if (cfg.mode === "create-enterprise") {
      const name = document.getElementById("org-field-name").value.trim();
      const slug = document.getElementById("org-field-slug").value.trim().toLowerCase();
      const res = await apiFetch("/api/v1/enterprises", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, slug })
      });
      const createdId = res?.enterprise?.id || res?.id || "";
      if (createdId) state.selectedEnterpriseId = createdId;
      closeModals();
      await loadEnterprisesList();
      await loadOrgView();
      showToast(`已新建企业「${name}」`);
    } else if (cfg.mode === "create-dept" || cfg.mode === "edit-dept") {
      const enterpriseId = document.getElementById("org-field-ent-id").value;
      const name = document.getElementById("org-field-dept-name").value.trim();
      const parentId = document.getElementById("org-field-dept-parent").value || null;
      const code = document.getElementById("org-field-dept-code").value.trim();
      if (cfg.mode === "create-dept") {
        await apiFetch("/api/v1/org/departments", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enterprise_id: enterpriseId, parent_id: parentId, name, code })
        });
        showToast(`已创建部门「${name}」`);
      } else {
        await apiFetch(`/api/v1/org/departments/${encodeURIComponent(cfg.dept.id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ parent_id: parentId, name, code })
        });
        showToast(`已更新部门「${name}」`);
      }
      closeModals();
      await loadOrgView();
    } else if (cfg.mode === "create-user" || cfg.mode === "edit-user") {
      const enterpriseId = document.getElementById("org-field-ent-id").value;
      const displayName = document.getElementById("org-field-display-name").value.trim();
      const role = document.getElementById("org-field-role").value;
      const departmentId = document.getElementById("org-field-user-dept").value || null;
      const employeeId = document.getElementById("org-field-employee-id").value.trim();
      const email = document.getElementById("org-field-email").value.trim();
      const password = document.getElementById("org-field-password").value;

      if (cfg.mode === "create-user") {
        const username = document.getElementById("org-field-username").value.trim();
        await apiFetch("/api/v1/org/users", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            username,
            password,
            display_name: displayName,
            role,
            enterprise_id: enterpriseId,
            department_id: departmentId,
            employee_id: employeeId,
            email
          })
        });
        showToast(`已创建成员「${displayName}」`);
      } else {
        const payload = {
          display_name: displayName,
          role,
          department_id: departmentId,
          employee_id: employeeId,
          email
        };
        if (password) payload.password = password;
        await apiFetch(`/api/v1/org/users/${encodeURIComponent(cfg.user.id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        showToast(`已更新成员「${displayName}」`);
      }
      closeModals();
      await loadOrgView();
    }
  } catch (err) {
    el.orgModalError.textContent = err.message || "保存失败";
    el.orgModalError.classList.remove("is-hidden");
  } finally {
    el.btnOrgModalSubmit.disabled = false;
  }
}

/* ==================== 会话分享与协作接力 (Session Sharing) ==================== */
function getShareStageMeta(stage) {
  return SHARE_STAGE_META[stage] || SHARE_STAGE_META.general;
}

function renderShareStageBadge(stage) {
  const meta = getShareStageMeta(stage);
  return `<span class="share-stage-badge ${escapeHtml(meta.cls)}">${escapeHtml(meta.label)}</span>`;
}

function renderShareStatusBadge(status, fallbackLabel = "") {
  if (status === "acknowledged") {
    return `<span class="share-status-badge share-status-acknowledged">已形成记忆</span>`;
  }
  if (status === "viewed") {
    return `<span class="share-status-badge share-status-viewed">已查看</span>`;
  }
  if (status === "revoked") {
    return `<span class="share-status-badge share-status-revoked">已撤销</span>`;
  }
  return `<span class="share-status-badge share-status-pending">${escapeHtml(fallbackLabel || "待接收")}</span>`;
}

function updateSharesBadgesUI(counts) {
  const recv = num(counts?.received);
  const unack = num(counts?.unacknowledged);
  const sent = num(counts?.sent);
  if (el.sharesBoxRecvCount) el.sharesBoxRecvCount.textContent = formatInt(recv);
  if (el.sharesBoxSentCount) el.sharesBoxSentCount.textContent = formatInt(sent);
  if (el.sharesUnreadBadge) {
    el.sharesUnreadBadge.textContent = unack > 99 ? "99+" : String(unack);
    el.sharesUnreadBadge.classList.toggle("is-hidden", unack <= 0);
  }
}

async function loadSharesBadge() {
  try {
    const params = withEnterpriseQuery(new URLSearchParams({ box: "received", limit: "1" }));
    const res = await apiFetch(`/api/v1/shares?${params.toString()}`);
    state.sharesCounts = {
      received: num(res?.received_count),
      unacknowledged: num(res?.unacknowledged_count),
      sent: num(res?.sent_count)
    };
    updateSharesBadgesUI(state.sharesCounts);
  } catch {
    // Ignore badge fetch errors
  }
}

function renderSharesList() {
  if (!el.sharesList) return;
  const list = Array.isArray(state.sharesList) ? state.sharesList : [];
  if (list.length === 0) {
    const emptyMsg =
      state.sharesBox === "received"
        ? "暂无同事分享给你的会话；你也可以从「概览看板」的任意会话点击「分享」，或点击右上角发起分享。"
        : state.sharesBox === "sent"
          ? "你尚未主动分享过会话，点击右上角「+ 发起会话分享」即可把 AI 上下文交接给同事。"
          : "当前筛选条件下暂无可见的会话分享记录。";
    el.sharesList.innerHTML = `<div class="section-empty">${escapeHtml(emptyMsg)}</div>`;
    return;
  }

  el.sharesList.innerHTML = list
    .map((item) => {
      const activeCls = item.id === state.selectedShareId ? "is-active" : "";
      const targetSummary = (item.targets || []).map((t) => t.target_name).slice(0, 3).join("、");
      const targetMore = (item.targets || []).length > 3 ? ` 等${item.targets.length}个对象` : "";
      const statusHtml =
        item.status === "revoked"
          ? renderShareStatusBadge("revoked")
          : state.sharesBox === "sent"
            ? `<span class="share-status-badge ${item.acknowledged_count > 0 ? "share-status-acknowledged" : "share-status-pending"}">${escapeHtml(
                item.acknowledged_count > 0 ? `${item.acknowledged_count} 人已形成记忆` : `待接收 (${targetSummary || "已发出"})`
              )}</span>`
            : renderShareStatusBadge(item.my_status);

      const relayTag = item.relay_depth > 1 ? `<span class="tag-pill">接力链 ${item.relay_depth} 环</span>` : "";

      return `
        <button type="button" class="share-card ${activeCls}" data-share-id="${escapeHtml(item.id)}">
          <div class="share-card-top">
            <div class="share-card-badges">
              ${renderShareStageBadge(item.stage)}
              ${statusHtml}
              ${relayTag}
            </div>
            <span class="project-time tabular">${escapeHtml(formatRelativeTime(item.created_at))}</span>
          </div>
          <div class="share-card-title">${escapeHtml(item.title)}</div>
          ${item.handoff_note ? `<p class="share-card-note">${escapeHtml(item.handoff_note)}</p>` : ""}
          <div class="share-card-meta">
            <span>${escapeHtml(item.shared_by_name || "同事")} → ${escapeHtml(targetSummary + targetMore || "团队")}</span>
            <span>${escapeHtml(item.project_name || item.project_key || "")} · ${escapeHtml(formatInt(item.session_stats?.total_events || 0))} 轮</span>
          </div>
        </button>
      `;
    })
    .join("");

  el.sharesList.querySelectorAll("[data-share-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sid = btn.dataset.shareId || "";
      if (!sid) return;
      state.selectedShareId = sid;
      renderSharesList();
      loadShareDetail(sid);
    });
  });
}

function renderShareDetail(detail) {
  if (!el.shareDetailPane) return;
  if (!detail?.share) {
    el.shareDetailPane.innerHTML = `<div class="section-empty">选择左侧一条分享，查看接力链、记忆简报与完整对话上下文</div>`;
    return;
  }

  const share = detail.share;
  const sess = detail.session || {};
  const events = Array.isArray(detail.events) ? detail.events : [];
  const filesTouched = Array.isArray(detail.files_touched) ? detail.files_touched : [];
  const relayChain = Array.isArray(detail.relay_chain) ? detail.relay_chain : [];
  const receipts = Array.isArray(detail.receipts) ? detail.receipts : [];
  const stageMeta = getShareStageMeta(share.stage);

  const targetsHtml = (share.targets || [])
    .map((t) => {
      const prefix = t.target_type === "department" ? "部门: " : "";
      return `<span class="tag-pill">${escapeHtml(prefix + t.target_name)}</span>`;
    })
    .join("");

  const handoffHtml = share.handoff_note
    ? `<div class="share-handoff-callout">
        <div class="share-handoff-callout-title">交接说明 · ${escapeHtml(share.shared_by_name || "分享人")}</div>
        <p class="share-handoff-callout-body">${escapeHtml(share.handoff_note)}</p>
      </div>`
    : "";

  const relayHtml =
    relayChain.length > 0
      ? `<section class="share-relay-section">
          <h3 class="drawer-section-title">协作接力链 (${relayChain.length} 步)</h3>
          <div class="share-relay-chain">
            ${relayChain
              .map((step, idx) => {
                const arrow = idx > 0 ? `<div class="share-relay-arrow" aria-hidden="true">→</div>` : "";
                const curCls = step.is_current ? "is-current" : "";
                const disabledAttr = !step.can_view_detail ? "disabled" : "";
                return `
                  ${arrow}
                  <button type="button" class="share-relay-step ${curCls}" data-relay-share-id="${escapeHtml(step.id)}" ${disabledAttr}>
                    <div class="share-relay-step-head">
                      ${renderShareStageBadge(step.stage)}
                      <span class="project-time">${escapeHtml(formatShortDate(step.created_at?.slice(0, 10) || ""))}</span>
                    </div>
                    <div class="share-relay-step-title" title="${escapeHtml(step.title)}">${escapeHtml(step.title)}</div>
                    <div class="share-relay-step-sub">${escapeHtml(step.shared_by_name || "同事")}${step.is_current ? " · 当前" : ""}</div>
                  </button>
                `;
              })
              .join("")}
          </div>
        </section>`
      : "";

  const ackSectionHtml =
    share.status === "active"
      ? `<section class="share-ack-box">
          <div class="share-card-top">
            <div>
              <strong>MCP 接力与记忆确认</strong>
              <span class="share-status-badge ${share.my_status === "acknowledged" ? "share-status-acknowledged" : "share-status-pending"}" style="margin-left:6px">
                ${share.my_status === "acknowledged" ? "你已形成记忆" : "尚未确认记忆"}
              </span>
            </div>
            <div class="share-detail-actions">
              <button type="button" id="btn-copy-share-mcp-prompt" class="btn btn-secondary btn-sm">复制 MCP 接力提示词</button>
              <button type="button" id="btn-copy-share-brief" class="btn btn-secondary btn-sm">复制记忆简报</button>
            </div>
          </div>
          ${share.my_receipt?.memory_note ? `<p class="share-receipt-note">我的记忆摘要：${escapeHtml(share.my_receipt.memory_note)}</p>` : ""}
          <form id="share-ack-form" class="share-ack-form">
            <input
              type="text"
              id="share-ack-note-input"
              class="text-input share-ack-input"
              placeholder="填写你的接力理解或核心记忆摘要（可选），点击确认后上游同事可见..."
              value="${escapeHtml(share.my_receipt?.memory_note || "")}"
              maxlength="2000"
            />
            <button type="submit" id="btn-share-ack-submit" class="btn btn-primary btn-sm">
              ${share.my_status === "acknowledged" ? "更新记忆摘要" : "标记已形成记忆"}
            </button>
          </form>
        </section>`
      : "";

  const receiptsHtml =
    receipts.length > 0
      ? `<section style="margin-top:18px">
          <h3 class="drawer-section-title">同事接收与记忆回执 (${receipts.length})</h3>
          <div class="share-receipts-list">
            ${receipts
              .map(
                (r) => `
              <div class="share-receipt-row">
                <div>
                  <strong>${escapeHtml(r.display_name || r.username)}</strong>
                  ${renderShareStatusBadge(r.status)}
                  ${r.memory_note ? `<p class="share-receipt-note">${escapeHtml(r.memory_note)}</p>` : ""}
                </div>
                <span class="project-time tabular">${escapeHtml(formatDateTime(r.acknowledged_at || r.last_viewed_at))} · 查看 ${escapeHtml(formatInt(r.view_count))} 次</span>
              </div>
            `
              )
              .join("")}
          </div>
        </section>`
      : `<section style="margin-top:18px">
          <h3 class="drawer-section-title">同事接收与记忆回执</h3>
          <div class="section-empty" style="padding:12px">尚无同事读取记录；接收人通过看板打开或 MCP 调用 <code>get_shared_session</code> 后将自动记录回执。</div>
        </section>`;

  const filesHtml =
    filesTouched.length > 0
      ? `<section style="margin-top:18px">
          <h3 class="drawer-section-title">涉及文件 (${filesTouched.length})</h3>
          <div class="file-chip-list">
            ${filesTouched
              .slice(0, 30)
              .map((f) => `<span class="tag-pill">${escapeHtml(f.path)} (${escapeHtml(formatInt(f.touch_count))})</span>`)
              .join("")}
          </div>
        </section>`
      : "";

  const displayEvents = collapsePairedHookEvents(events);
  const eventsHtml =
    displayEvents.length > 0
      ? `<div class="timeline-list">${displayEvents
          .map((ev) => renderEventCard(ev, { showProject: false, showSession: false, timelineStyle: true }))
          .join("")}</div>`
      : `<div class="section-empty">该会话暂无对话记录</div>`;

  const manageBtns = share.can_manage
    ? `<button type="button" id="btn-edit-share" class="btn btn-secondary btn-sm">编辑</button>
       ${share.status === "active" ? `<button type="button" id="btn-revoke-share" class="btn btn-ghost btn-sm" style="color:var(--rose)">撤销分享</button>` : ""}`
    : "";

  const relayBtn =
    share.status === "active"
      ? `<button type="button" id="btn-relay-share" class="btn btn-primary btn-sm">继续接力分享 →</button>`
      : "";

  el.shareDetailPane.innerHTML = `
    <div class="share-detail-head">
      <div>
        <div class="share-card-badges">
          ${renderShareStageBadge(share.stage)}
          ${share.status === "revoked" ? renderShareStatusBadge("revoked") : renderShareStatusBadge(share.my_status)}
          <span class="tag-pill">${escapeHtml(share.id)}</span>
        </div>
        <h3 class="share-detail-title">${escapeHtml(share.title)}</h3>
        <p class="share-detail-meta">
          ${escapeHtml(share.shared_by_name || "同事")}${share.shared_by_department ? `（${escapeHtml(share.shared_by_department)}）` : ""} 分享于 ${escapeHtml(formatDateTime(share.created_at))} · 项目：${escapeHtml(share.project_name || share.project_key || "--")}
        </p>
        <div class="file-chip-list" style="margin-top:8px">
          <span style="font-size:12px;color:var(--text-muted)">接收范围：</span>
          ${targetsHtml}
        </div>
      </div>
      <div class="share-detail-actions">
        ${manageBtns}
        ${relayBtn}
      </div>
    </div>

    <div class="drawer-stat-grid drawer-stat-grid-4" style="margin-top:16px">
      <div class="drawer-stat-box">
        <div class="drawer-stat-label">对话轮次</div>
        <div class="drawer-stat-value">${escapeHtml(formatInt(displayEvents.length))} 轮</div>
      </div>
      <div class="drawer-stat-box">
        <div class="drawer-stat-label">Token 消耗</div>
        <div class="drawer-stat-value">${escapeHtml(formatCompactTokens(sess.total_tokens || 0))}</div>
      </div>
      <div class="drawer-stat-box">
        <div class="drawer-stat-label">主力模型</div>
        <div class="drawer-stat-value" style="font-size:13px">${escapeHtml(sess.model || "unknown")}</div>
      </div>
      <div class="drawer-stat-box">
        <div class="drawer-stat-label">已形成记忆</div>
        <div class="drawer-stat-value">${escapeHtml(formatInt(share.acknowledged_count || 0))} 人</div>
      </div>
    </div>

    ${handoffHtml}
    ${relayHtml}
    ${ackSectionHtml}
    ${receiptsHtml}
    ${filesHtml}

    <section style="margin-top:18px">
      <h3 class="drawer-section-title">会话完整对话脉络 (${escapeHtml(formatInt(displayEvents.length))} 轮)</h3>
      ${eventsHtml}
    </section>
  `;

  el.shareDetailPane.querySelectorAll("[data-relay-share-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.relayShareId || "";
      if (!targetId || targetId === share.id) return;
      state.selectedShareId = targetId;
      renderSharesList();
      loadShareDetail(targetId);
    });
  });

  const btnCopyPrompt = document.getElementById("btn-copy-share-mcp-prompt");
  if (btnCopyPrompt) {
    btnCopyPrompt.addEventListener("click", () => {
      copyText(detail.mcp_prompt || share.mcp_prompt || "", "已复制 MCP 接力提示词，可粘贴到你的 AI 助手");
    });
  }

  const btnCopyBrief = document.getElementById("btn-copy-share-brief");
  if (btnCopyBrief) {
    btnCopyBrief.addEventListener("click", () => {
      copyText(detail.memory_brief || "", "已复制结构化记忆简报");
    });
  }

  const ackForm = document.getElementById("share-ack-form");
  if (ackForm) {
    ackForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const noteInput = document.getElementById("share-ack-note-input");
      const submitBtn = document.getElementById("btn-share-ack-submit");
      if (submitBtn) submitBtn.disabled = true;
      try {
        await apiFetch(`/api/v1/shares/${encodeURIComponent(share.id)}/ack`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ memory_note: noteInput?.value?.trim() || "" })
        });
        showToast("已确认形成工作记忆并通知上游同事");
        await loadSharesView({ preserveSelection: true });
      } catch (err) {
        showToast(`确认失败：${err.message}`);
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  }

  const btnRelay = document.getElementById("btn-relay-share");
  if (btnRelay) {
    btnRelay.addEventListener("click", () => {
      openShareModal({
        mode: "relay",
        parentShare: share,
        stage: stageMeta.next || "general"
      });
    });
  }

  const btnEdit = document.getElementById("btn-edit-share");
  if (btnEdit) {
    btnEdit.addEventListener("click", () => {
      openShareModal({
        mode: "edit",
        share
      });
    });
  }

  const btnRevoke = document.getElementById("btn-revoke-share");
  if (btnRevoke) {
    btnRevoke.addEventListener("click", async () => {
      if (!window.confirm(`确定撤销分享「${share.title}」吗？撤销后接收人将无法继续访问该分享。`)) return;
      try {
        await apiFetch(`/api/v1/shares/${encodeURIComponent(share.id)}`, { method: "DELETE" });
        showToast("已撤销该会话分享");
        state.selectedShareId = "";
        state.selectedShareDetail = null;
        await loadSharesView();
      } catch (err) {
        showToast(`撤销失败：${err.message}`);
      }
    });
  }
}

async function loadShareDetail(shareId) {
  if (!el.shareDetailPane || !shareId) return;
  const seq = ++state.shareDetailSeq;
  el.shareDetailPane.innerHTML = `<div class="section-empty">正在加载会话详情与上下文记忆...</div>`;
  try {
    const detail = await apiFetch(`/api/v1/shares/${encodeURIComponent(shareId)}`);
    if (seq !== state.shareDetailSeq) return;
    state.selectedShareDetail = detail;
    renderShareDetail(detail);
    loadSharesBadge();
  } catch (err) {
    if (seq !== state.shareDetailSeq) return;
    el.shareDetailPane.innerHTML = `<div class="section-empty">加载分享详情失败：${escapeHtml(err.message)}</div>`;
  }
}

async function loadSharesView({ preserveSelection = false } = {}) {
  if (!el.sharesList) return;
  hideErrorBanner();
  try {
    const params = withEnterpriseQuery(
      new URLSearchParams({
        box: state.sharesBox || "received",
        limit: "80"
      })
    );
    if (state.sharesStage) params.set("stage", state.sharesStage);
    if (state.sharesQuery) params.set("q", state.sharesQuery);
    if (state.sharesUnackOnly) params.set("unacknowledged_only", "true");

    const res = await apiFetch(`/api/v1/shares?${params.toString()}`);
    state.sharesList = Array.isArray(res?.shares) ? res.shares : [];
    state.sharesCounts = {
      received: num(res?.received_count),
      unacknowledged: num(res?.unacknowledged_count),
      sent: num(res?.sent_count)
    };
    updateSharesBadgesUI(state.sharesCounts);

    if (
      !preserveSelection ||
      !state.selectedShareId ||
      !state.sharesList.some((s) => s.id === state.selectedShareId)
    ) {
      state.selectedShareId = state.sharesList[0]?.id || "";
    }

    renderSharesList();
    if (state.selectedShareId) {
      await loadShareDetail(state.selectedShareId);
    } else {
      state.selectedShareDetail = null;
      renderShareDetail(null);
    }
    el.lastUpdated.textContent = `上次更新：${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;
  } catch (err) {
    if (handlePossibleAuthError(err)) return;
    el.sharesList.innerHTML = `<div class="section-empty">加载会话分享失败：${escapeHtml(err.message)}</div>`;
  }
}

function renderShareRecipientPickers() {
  const m = state.shareModalState;
  if (!m) return;
  const col = state.shareColleagues || { departments: [], users: [] };
  const search = String(el.shareRecipientSearch?.value || "").trim().toLowerCase();

  const chips = [];
  for (const did of m.selectedDeptIds) {
    const dept = (col.departments || []).find((d) => d.id === did);
    chips.push({
      type: "department",
      id: did,
      label: `部门: ${dept?.name || did}`
    });
  }
  for (const uid of m.selectedUserIds) {
    const u = (col.users || []).find((x) => Number(x.id) === Number(uid));
    chips.push({
      type: "user",
      id: String(uid),
      label: u?.display_name || u?.username || `用户#${uid}`
    });
  }

  if (el.shareSelectedChips) {
    el.shareSelectedChips.innerHTML =
      chips.length > 0
        ? chips
            .map(
              (c) => `<span class="share-selected-chip">${escapeHtml(c.label)}<button type="button" data-remove-chip-type="${escapeHtml(c.type)}" data-remove-chip-id="${escapeHtml(c.id)}" aria-label="移除">×</button></span>`
            )
            .join("")
        : `<span class="share-empty-hint">尚未选择接收人或部门</span>`;

    el.shareSelectedChips.querySelectorAll("[data-remove-chip-type]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const type = btn.dataset.removeChipType;
        const id = btn.dataset.removeChipId;
        if (type === "department") {
          m.selectedDeptIds.delete(id);
        } else {
          m.selectedUserIds.delete(Number(id));
        }
        renderShareRecipientPickers();
      });
    });
  }

  const depts = (col.departments || []).filter((d) => {
    if (!search) return true;
    return `${d.name} ${d.code}`.toLowerCase().includes(search);
  });

  if (el.shareDeptOptions) {
    el.shareDeptOptions.innerHTML =
      depts.length > 0
        ? depts
            .map(
              (d) => `
            <label class="share-picker-item">
              <input type="checkbox" data-pick-dept="${escapeHtml(d.id)}" ${m.selectedDeptIds.has(d.id) ? "checked" : ""} />
              <div class="share-picker-item-meta">
                <span>${escapeHtml(d.name)}</span>
                ${d.code ? `<span class="share-picker-item-sub">${escapeHtml(d.code)}</span>` : ""}
              </div>
            </label>
          `
            )
            .join("")
        : `<div class="share-empty-hint" style="padding:8px">无匹配部门</div>`;

    el.shareDeptOptions.querySelectorAll("[data-pick-dept]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const id = cb.dataset.pickDept;
        if (cb.checked) m.selectedDeptIds.add(id);
        else m.selectedDeptIds.delete(id);
        renderShareRecipientPickers();
      });
    });
  }

  const selfId = Number(state.currentUser?.id || 0);
  const users = (col.users || []).filter((u) => {
    if (!search) return true;
    return `${u.display_name} ${u.username} ${u.department_name} ${u.email} ${u.employee_id}`
      .toLowerCase()
      .includes(search);
  });

  if (el.shareUserOptions) {
    el.shareUserOptions.innerHTML =
      users.length > 0
        ? users
            .map((u) => {
              const isSelf = selfId > 0 && Number(u.id) === selfId;
              const sub = [u.department_name, u.employee_id || u.email || u.username, isSelf ? "本人" : ""]
                .filter(Boolean)
                .join(" · ");
              return `
                <label class="share-picker-item">
                  <input type="checkbox" data-pick-user="${escapeHtml(String(u.id))}" ${m.selectedUserIds.has(Number(u.id)) ? "checked" : ""} />
                  <div class="share-picker-item-meta">
                    <span>${escapeHtml(u.display_name || u.username)}</span>
                    <span class="share-picker-item-sub">${escapeHtml(sub)}</span>
                  </div>
                </label>
              `;
            })
            .join("")
        : `<div class="share-empty-hint" style="padding:8px">无匹配同事</div>`;

    el.shareUserOptions.querySelectorAll("[data-pick-user]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const uid = Number(cb.dataset.pickUser);
        if (cb.checked) m.selectedUserIds.add(uid);
        else m.selectedUserIds.delete(uid);
        renderShareRecipientPickers();
      });
    });
  }
}

function syncShareModalSessionMode() {
  const m = state.shareModalState;
  if (!m) return;
  const isEdit = m.mode === "edit";
  const hasLockedSession = Boolean(m.sessionId && m.lockSession);

  el.shareSessionLockedCard.classList.toggle("is-hidden", !hasLockedSession);
  el.shareSessionPickerGroup.classList.toggle("is-hidden", hasLockedSession || isEdit);
  el.btnShareChangeSession.classList.toggle("is-hidden", isEdit);

  if (hasLockedSession) {
    el.shareLockedTitle.textContent = m.lockedTitle || m.sessionId;
    el.shareLockedSub.textContent = [m.projectName || m.projectKey, `Session: ${m.sessionId}`]
      .filter(Boolean)
      .join(" · ");
  }
}

async function openShareModal({
  mode = "create",
  sessionId = "",
  title = "",
  projectKey = "",
  projectName = "",
  stage = "general",
  parentShare = null,
  share = null
} = {}) {
  if (!el.shareModal) return;
  closeModals();
  el.shareModalError.classList.add("is-hidden");
  el.shareRecipientSearch.value = "";

  const isEdit = mode === "edit" && Boolean(share);
  const isRelay = mode === "relay" && Boolean(parentShare);

  const selectedDeptIds = new Set();
  const selectedUserIds = new Set();
  if (isEdit) {
    for (const t of share.targets || []) {
      if (t.target_type === "department") selectedDeptIds.add(t.target_id);
      if (t.target_type === "user") selectedUserIds.add(Number(t.target_id));
    }
  }

  const initialStage = isEdit ? share.stage : stage || (isRelay ? getShareStageMeta(parentShare.stage).next : "general");

  state.shareModalState = {
    mode,
    shareId: isEdit ? share.id : "",
    parentShareId: isRelay ? parentShare.id : null,
    sessionId: isEdit ? share.session_id : sessionId,
    projectKey: isEdit ? share.project_key : projectKey,
    projectName: isEdit ? share.project_name : projectName,
    lockedTitle: isEdit ? share.title : title,
    lockSession: Boolean(isEdit || sessionId),
    stage: initialStage,
    selectedDeptIds,
    selectedUserIds
  };

  el.shareModalTitle.textContent = isEdit
    ? "编辑会话分享"
    : isRelay
      ? "继续接力分享给下一环节同事"
      : "分享会话给同组织同事";
  el.shareModalSubtitle.textContent = isEdit
    ? "修改分享标题、接力阶段、交接说明或接收范围。"
    : "接收人可在看板查看，或通过 MCP 读取并形成上下文记忆。";
  el.btnShareModalSubmit.textContent = isEdit ? "保存修改" : isRelay ? "确认接力分享" : "确认分享";

  if (isRelay) {
    el.shareParentBanner.classList.remove("is-hidden");
    el.shareParentText.textContent = `承接自「${parentShare.title}」（${getShareStageMeta(parentShare.stage).label} · ${parentShare.shared_by_name || "同事"}）`;
  } else {
    el.shareParentBanner.classList.add("is-hidden");
  }

  el.shareTitleInput.value = isEdit ? share.title : title || "";
  el.shareNoteInput.value = isEdit ? share.handoff_note || "" : "";

  el.shareStagePills.querySelectorAll("[data-stage]").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.stage === initialStage);
  });

  syncShareModalSessionMode();
  el.modalBackdrop.classList.remove("is-hidden");
  el.shareModal.classList.remove("is-hidden");

  try {
    const colParams = withEnterpriseQuery(new URLSearchParams());
    const colQs = colParams.toString();
    const promises = [apiFetch(`/api/v1/shares/colleagues${colQs ? `?${colQs}` : ""}`)];
    if (!isEdit) {
      const sessParams = withEnterpriseQuery(new URLSearchParams({ days: "30", limit: "60" }));
      promises.push(apiFetch(`/api/v1/shares/my-sessions?${sessParams.toString()}`));
    }
    const [colRes, sessRes] = await Promise.all(promises);
    state.shareColleagues = colRes || { departments: [], users: [] };
    renderShareRecipientPickers();

    if (!isEdit && el.shareSessionSelect) {
      const sessions = Array.isArray(sessRes?.sessions) ? sessRes.sessions : [];
      state.shareableSessions = sessions;
      if (sessions.length === 0) {
        el.shareSessionSelect.innerHTML = `<option value="">最近 30 天暂无可用会话（请先通过 agent-reporter 同步）</option>`;
      } else {
        el.shareSessionSelect.innerHTML = [
          `<option value="">-- 请选择要分享的会话 (${sessions.length} 条可用) --</option>`,
          ...sessions.map(
            (s) =>
              `<option value="${escapeHtml(s.session_id)}">[${escapeHtml(s.project_name || s.project_key)}] ${escapeHtml(s.title)} (${escapeHtml(formatInt(s.total_events))}轮)</option>`
          )
        ].join("");
        if (!state.shareModalState.sessionId && sessions.length > 0) {
          const first = sessions[0];
          el.shareSessionSelect.value = first.session_id;
          state.shareModalState.sessionId = first.session_id;
          state.shareModalState.projectKey = first.project_key;
          state.shareModalState.projectName = first.project_name;
          if (!el.shareTitleInput.value.trim()) {
            el.shareTitleInput.value = first.title || "";
          }
        }
      }
    }
  } catch (err) {
    el.shareModalError.textContent = `加载组织同事或会话失败：${err.message}`;
    el.shareModalError.classList.remove("is-hidden");
  }
}

async function handleShareModalSubmit(e) {
  e.preventDefault();
  const m = state.shareModalState;
  if (!m) return;
  el.shareModalError.classList.add("is-hidden");

  const userIds = Array.from(m.selectedUserIds);
  const departmentIds = Array.from(m.selectedDeptIds);
  if (userIds.length === 0 && departmentIds.length === 0) {
    el.shareModalError.textContent = "请至少选择一位同组织同事或一个部门";
    el.shareModalError.classList.remove("is-hidden");
    return;
  }

  const title = el.shareTitleInput.value.trim();
  const handoffNote = el.shareNoteInput.value.trim();

  el.btnShareModalSubmit.disabled = true;
  try {
    if (m.mode === "edit") {
      await apiFetch(`/api/v1/shares/${encodeURIComponent(m.shareId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          stage: m.stage,
          handoff_note: handoffNote,
          user_ids: userIds,
          department_ids: departmentIds
        })
      });
      closeModals();
      showToast("已更新会话分享");
      if (state.activeView === "shares") {
        await loadSharesView({ preserveSelection: true });
      }
    } else {
      const targetSessionId = m.lockSession ? m.sessionId : el.shareSessionSelect.value.trim();
      if (!targetSessionId) {
        el.shareModalError.textContent = "请先选择要分享的 AI 会话";
        el.shareModalError.classList.remove("is-hidden");
        el.btnShareModalSubmit.disabled = false;
        return;
      }
      const res = await apiFetch("/api/v1/shares", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: targetSessionId,
          project_key: m.projectKey || "",
          title,
          stage: m.stage,
          handoff_note: handoffNote,
          parent_share_id: m.parentShareId || null,
          user_ids: userIds,
          department_ids: departmentIds
        })
      });
      closeModals();
      showToast("已分享会话！同事可通过看板或 MCP 读取并形成记忆");
      await loadSharesBadge();
      if (state.activeView === "shares") {
        state.sharesBox = "sent";
        if (el.sharesBoxTabs) {
          el.sharesBoxTabs.querySelectorAll("[data-share-box]").forEach((b) => {
            b.classList.toggle("is-active", b.dataset.shareBox === "sent");
          });
        }
        state.selectedShareId = res?.share?.id || "";
        await loadSharesView({ preserveSelection: true });
      }
    }
  } catch (err) {
    el.shareModalError.textContent = err.message || "提交分享失败";
    el.shareModalError.classList.remove("is-hidden");
  } finally {
    el.btnShareModalSubmit.disabled = false;
  }
}

/* ==================== 数据加载与引导 ==================== */
async function loadEnterprisesList() {
  try {
    const res = await apiFetch("/api/v1/enterprises");
    state.enterprises = Array.isArray(res?.enterprises) ? res.enterprises : [];
    renderEnterpriseSwitcher();
  } catch {
    state.enterprises = [];
  }
}

async function loadOrgView() {
  hideErrorBanner();
  try {
    await loadEnterprisesList();
    const params = new URLSearchParams();
    const defaultSuperEnt =
      state.enterprises.find((e) => num(e.department_count) > 0)?.id ||
      state.enterprises[0]?.id ||
      "";
    const targetEntId = isSuperAdmin()
      ? (state.selectedEnterpriseId || defaultSuperEnt)
      : (state.currentUser?.enterprise_id || "");
    if (targetEntId) {
      params.set("enterprise_id", targetEntId);
    }
    const qs = params.toString();
    const data = await apiFetch(`/api/v1/org/tree${qs ? `?${qs}` : ""}`);
    state.orgTreeData = data;
    renderOrgTreeView();
    el.lastUpdated.textContent = `上次更新：${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;
    loadSharesBadge();
  } catch (err) {
    if (handlePossibleAuthError(err)) return;
    el.orgTreeContainer.innerHTML = `<div class="section-empty">加载组织架构失败：${escapeHtml(err.message)}</div>`;
  }
}

function handlePossibleAuthError(err) {
  const isAuthErr = err.status === 401;
  if (isAuthErr && state.loginRequired) {
    state.currentUser = null;
    state.authMethod = "none";
    showLandingPage();
    openLoginModal("会话已过期或未登录，请重新登录");
    return true;
  }
  return false;
}

async function loadDashboard() {
  el.btnRefresh.classList.add("is-loading");
  el.btnRefresh.disabled = true;
  hideErrorBanner();
  syncDateFilterUI();
  syncOrgFilterTriggerLabel();

  try {
    const overviewParams = withOverviewFilterQuery(new URLSearchParams({ days: String(state.days) }));
    const projectsParams = withOverviewFilterQuery(new URLSearchParams({ days: String(state.days) }));
    const empParams = withOverviewFilterQuery(new URLSearchParams({ days: String(state.days) }));

    const [health, overview, projectsRes, employeesRes] = await Promise.all([
      apiFetch("/api/health"),
      apiFetch(`/api/v1/dashboard/overview?${overviewParams.toString()}`),
      apiFetch(`/api/v1/projects?${projectsParams.toString()}`),
      apiFetch(`/api/v1/employees?${empParams.toString()}`),
      state.enterprises.length === 0 ? loadEnterprisesList() : Promise.resolve(),
      loadOverviewOrgTrees()
    ]);

    state.authRequired = Boolean(health?.admin_auth_required ?? health?.auth_required);
    el.btnAuth.classList.toggle("is-hidden", !state.authRequired || state.authMethod === "session");
    setHealthStatus("status-ok", `在线 · 库内 ${formatInt(health?.db_events)} 条`);

    state.overview = overview;
    state.projects = projectsRes?.projects || [];
    state.projectTreeRows = projectsRes?.project_tree_rows || [];
    state.projectSessionRows = projectsRes?.project_session_rows || [];
    state.employees = employeesRes?.employees || [];

    const totalEventsInWindow = num(overview?.summary?.total_events);
    const dbEvents = num(health?.db_events);

    if (dbEvents === 0 || totalEventsInWindow === 0) {
      el.emptyOnboarding.classList.remove("is-hidden");
      if (dbEvents === 0) {
        el.onboardingTitle.textContent = "数据库暂无 AI 协作上报记录";
        el.onboardingDesc.textContent = "系统已就绪，但尚无开发者的智能体上报事件。可按插件接入指南配置上报或生成个人 MCP Token：";
      } else if (state.departmentId || state.department || state.employeeId || state.model) {
        el.onboardingTitle.textContent = "当前筛选条件下暂无上报记录";
        el.onboardingDesc.textContent = "您可以调整部门/成员、日期范围或模型筛选条件，或点击上方“重置”查看全部记录：";
      } else {
        el.onboardingTitle.textContent = `${getActiveDateRangeLabel()} 权限范围内暂无上报记录`;
        el.onboardingDesc.textContent = "当前权限边界与时间窗口下暂无事件，可切换至“近 30 天”或检查所属部门与上报配置：";
      }
    } else {
      el.emptyOnboarding.classList.add("is-hidden");
    }

    if (el.projectDetailPane) {
      el.projectDetailPane.dataset.loaded = "false";
    }
    renderKpis(overview);
    renderTrendChart(overview?.daily_trend);
    renderAgentChart(overview?.by_agent);
    renderModelChart(overview?.by_model);
    renderProjects(state.projects, state.projectTreeRows);
    updateDepartmentOptions(state.employees, overview?.available_departments || employeesRes?.departments);
    renderOrgFilterPopover();
    updateModelOptions(overview?.available_models || overview?.by_model);
    updateOverviewFilterResetButton();
    renderEmployees(state.employees);

    el.lastUpdated.textContent = `上次更新：${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;
    loadSharesBadge();
  } catch (err) {
    if (handlePossibleAuthError(err)) return;
    const isPermErr = err.status === 401 || err.status === 403;
    setHealthStatus("status-err", isPermErr ? "权限或鉴权受限" : "连接异常");
    showErrorBanner(
      isPermErr ? `访问受限：${err.message}` : `数据加载失败：${err.message}`,
      err.status === 401
    );
  } finally {
    el.btnRefresh.classList.remove("is-loading");
    el.btnRefresh.disabled = false;
  }
}

async function bootstrapAuth() {
  parseCliAuthFromUrl();
  try {
    // 未登录阶段绝不请求任何 /api/v1/* 接口，仅探测 /api/auth/me
    const me = await apiFetch("/api/auth/me");
    state.loginRequired = Boolean(me?.login_required);
    state.authMethod = me?.auth_method || "none";
    state.currentUser = me?.user || null;
    el.loginApikeySection.classList.toggle("is-hidden", !me?.admin_api_key_configured);

    if (!me?.authenticated) {
      showLandingPage();
      if (state.pendingCliAuth) {
        openLoginModal();
      }
      return;
    }

    showDashboardShell();
    await loadDashboard();
    if (state.pendingCliAuth) {
      await openCliAuthModal();
    }
  } catch (err) {
    showLandingPage();
    showToast(`服务连接检查失败：${err.message}`);
  }
}

/* ==================== 事件绑定 ==================== */
function bindEvents() {
  // 首页与登录弹窗交互
  el.btnOpenLogin.addEventListener("click", () => openLoginModal());
  el.btnHeroLogin.addEventListener("click", () => openLoginModal());
  el.btnLoginClose.addEventListener("click", closeModals);

  document.querySelectorAll(".landing-os-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.landingOs = btn.dataset.os || "darwin-arm64";
      renderLandingQuickstart();
    });
  });

  document.querySelectorAll(".guide-os-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.guideOs = btn.dataset.os || "darwin-arm64";
      renderLoggedInGuide();
    });
  });

  document.querySelectorAll(".btn-copy-cmd").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.copyTarget;
      const targetEl = targetId ? document.getElementById(targetId) : null;
      if (targetEl) {
        copyText(targetEl.textContent || "", "已复制命令到剪贴板");
      }
    });
  });

  el.loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    el.loginError.classList.add("is-hidden");
    el.btnLoginSubmit.disabled = true;
    try {
      await apiFetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: el.loginUsername.value.trim(),
          password: el.loginPassword.value
        })
      });
      const me = await apiFetch("/api/auth/me");
      state.loginRequired = Boolean(me?.login_required);
      state.authMethod = me?.auth_method || "session";
      state.currentUser = me?.user || null;
      state.selectedEnterpriseId = "";
      state.department = "";
      state.departmentId = "";
      state.employeeId = "";
      state.orgFilterLabel = "";
      state.orgFilterTrees = [];
      state.orgFilterSearch = "";
      state.model = "";
      state.selectedProjectNode = null;
      state.projectTreeSearch = "";
      if (el.projectTreeSearch) el.projectTreeSearch.value = "";
      state.activeView = "overview";
      state.mcpConfig = null;
      state.personalMcpToken = "";
      state.enterprises = [];
      state.orgTreeData = null;

      closeModals();
      showDashboardShell();
      await loadDashboard();
      if (state.pendingCliAuth) {
        await openCliAuthModal();
      }
    } catch (err) {
      el.loginError.textContent = err.message || "登录失败";
      el.loginError.classList.remove("is-hidden");
    } finally {
      el.btnLoginSubmit.disabled = false;
    }
  });

  el.btnToggleApikeyLogin.addEventListener("click", () => {
    el.loginApikeyForm.classList.toggle("is-hidden");
    if (!el.loginApikeyForm.classList.contains("is-hidden")) {
      el.loginApikeyInput.focus();
    }
  });

  el.loginApikeyForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const key = el.loginApikeyInput.value.trim();
    if (!key) return;
    state.adminApiKey = key;
    localStorage.setItem(STORAGE_AUTH_KEY, key);
    await bootstrapAuth();
    if (!state.currentUser) {
      state.adminApiKey = "";
      localStorage.removeItem(STORAGE_AUTH_KEY);
      el.loginError.textContent = "ADMIN_API_KEY 无效";
      el.loginError.classList.remove("is-hidden");
    } else {
      closeModals();
    }
  });

  // 顶部视图切换 Tabs & 企业切换器 & 账号菜单
  el.mainViewTabs.querySelectorAll(".view-tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const view = btn.dataset.view;
      if (view) switchView(view);
    });
  });

  el.enterpriseSwitcher.addEventListener("change", () => {
    state.selectedEnterpriseId = el.enterpriseSwitcher.value;
    state.department = "";
    state.departmentId = "";
    state.employeeId = "";
    state.orgFilterLabel = "";
    state.orgFilterTrees = [];
    state.model = "";
    state.selectedProjectNode = null;
    syncOrgFilterTriggerLabel();
    updateOverviewFilterResetButton();
    if (state.activeView === "org") {
      loadOrgView();
    } else if (state.activeView === "shares") {
      loadSharesView();
    } else if (state.activeView === "guide") {
      renderLoggedInGuide();
    } else {
      loadDashboard();
    }
  });

  el.btnAccountMenu.addEventListener("click", (e) => {
    e.stopPropagation();
    const isHidden = el.accountDropdown.classList.toggle("is-hidden");
    el.btnAccountMenu.setAttribute("aria-expanded", String(!isHidden));
  });

  document.addEventListener("click", (e) => {
    if (!el.accountBar.contains(e.target)) {
      el.accountDropdown.classList.add("is-hidden");
      el.btnAccountMenu.setAttribute("aria-expanded", "false");
    }
    if (el.orgPickerWrap && !el.orgPickerWrap.contains(e.target)) {
      closeOrgFilterPopover();
    }
  });

  el.btnChangePassword.addEventListener("click", () => {
    el.accountDropdown.classList.add("is-hidden");
    openPasswordModal();
  });

  el.btnLogout.addEventListener("click", async () => {
    el.accountDropdown.classList.add("is-hidden");
    closeOrgFilterPopover();
    try {
      await apiFetch("/api/auth/logout", { method: "POST" });
    } catch {
      // Ignore logout network error
    }
    state.adminApiKey = "";
    localStorage.removeItem(STORAGE_AUTH_KEY);
    state.currentUser = null;
    state.authMethod = "none";
    state.mcpConfig = null;
    state.personalMcpToken = "";
    state.enterprises = [];
    state.orgTreeData = null;
    state.selectedEnterpriseId = "";
    state.department = "";
    state.departmentId = "";
    state.employeeId = "";
    state.orgFilterLabel = "";
    state.orgFilterTrees = [];
    state.orgFilterSearch = "";
    state.model = "";
    state.selectedProjectNode = null;
    state.projectTreeRows = [];
    state.projectSessionRows = [];
    state.projectSessionExpanded = new Set();
    state.projectTreeSearch = "";
    state.sharesList = [];
    state.selectedShareId = "";
    state.selectedShareDetail = null;
    state.shareColleagues = null;
    state.shareableSessions = [];
    updateSharesBadgesUI({ received: 0, unacknowledged: 0, sent: 0 });
    if (el.projectTreeSearch) el.projectTreeSearch.value = "";
    state.activeView = "overview";
    showLandingPage();
    showToast("已退出登录");
  });

  // Overview 控制：快捷日期 & 开始/结束日期
  if (el.overviewDatePresets) {
    el.overviewDatePresets.querySelectorAll(".seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const preset = btn.dataset.preset;
        if (!preset) return;
        const range = computeDatePreset(preset);
        state.datePreset = preset;
        state.startDate = range.startDate;
        state.endDate = range.endDate;
        syncDateFilterUI();
        loadDashboard();
      });
    });
  }

  const handleDateInputChange = () => {
    const start = el.filterStartDate?.value || "";
    const end = el.filterEndDate?.value || "";
    if (!start && !end) return;
    let s = start || end;
    let e = end || start;
    if (s > e) {
      const tmp = s;
      s = e;
      e = tmp;
    }
    state.datePreset = "";
    state.startDate = s;
    state.endDate = e;
    syncDateFilterUI();
    loadDashboard();
  };

  if (el.filterStartDate) {
    el.filterStartDate.addEventListener("change", handleDateInputChange);
  }
  if (el.filterEndDate) {
    el.filterEndDate.addEventListener("change", handleDateInputChange);
  }

  document.querySelectorAll("[data-trend-metric]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.trendMetric = btn.dataset.trendMetric;
      document.querySelectorAll("[data-trend-metric]").forEach((b) => {
        b.classList.toggle("is-active", b.dataset.trendMetric === state.trendMetric);
      });
      renderTrendChart(state.overview?.daily_trend);
    });
  });

  el.btnRefresh.addEventListener("click", () => {
    if (state.activeView === "org") loadOrgView();
    else if (state.activeView === "shares") loadSharesView({ preserveSelection: true });
    else loadDashboard();
  });
  el.btnErrorRetry.addEventListener("click", loadDashboard);
  el.btnErrorAuth.addEventListener("click", openAuthModal);
  el.btnAuth.addEventListener("click", openAuthModal);

  el.btnOnboarding30d.addEventListener("click", () => {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 29);
    state.datePreset = "";
    state.startDate = formatLocalYmd(start);
    state.endDate = formatLocalYmd(today);
    syncDateFilterUI();
    loadDashboard();
  });
  el.btnOnboardingGuide.addEventListener("click", () => switchView("guide"));
  el.btnOnboardingMcp.addEventListener("click", openMcpModal);

  // 组织架构树形筛选器（部门 / 成员）
  if (el.btnOrgFilterTrigger) {
    el.btnOrgFilterTrigger.addEventListener("click", (e) => {
      e.stopPropagation();
      const isHidden = el.orgFilterPopover?.classList.contains("is-hidden");
      if (isHidden) {
        openOrgFilterPopover();
      } else {
        closeOrgFilterPopover();
      }
    });
  }

  if (el.orgFilterSearch) {
    el.orgFilterSearch.addEventListener("input", () => {
      state.orgFilterSearch = el.orgFilterSearch.value || "";
      renderOrgFilterPopover();
    });
  }

  if (el.btnOrgFilterAll) {
    el.btnOrgFilterAll.addEventListener("click", () => {
      state.department = "";
      state.departmentId = "";
      state.employeeId = "";
      state.orgFilterLabel = "";
      syncOrgFilterTriggerLabel();
      updateOverviewFilterResetButton();
      closeOrgFilterPopover();
      loadDashboard();
    });
  }

  if (el.modelFilter) {
    el.modelFilter.addEventListener("change", () => {
      state.model = el.modelFilter.value;
      updateOverviewFilterResetButton();
      loadDashboard();
    });
  }

  if (el.btnOverviewFilterReset) {
    el.btnOverviewFilterReset.addEventListener("click", () => {
      state.department = "";
      state.departmentId = "";
      state.employeeId = "";
      state.orgFilterLabel = "";
      state.model = "";
      syncOrgFilterTriggerLabel();
      if (el.modelFilter) el.modelFilter.value = "";
      updateOverviewFilterResetButton();
      loadDashboard();
    });
  }

  // 项目进度看板左侧树搜索 & 按项目/按工具切换
  if (el.projectTreeSearch) {
    el.projectTreeSearch.addEventListener("input", () => {
      state.projectTreeSearch = el.projectTreeSearch.value || "";
      renderProjects(state.projects, state.projectTreeRows);
    });
  }

  if (el.projectTreeGroupToggle) {
    el.projectTreeGroupToggle.querySelectorAll("[data-group-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.dataset.groupMode;
        if (!mode || mode === state.projectTreeGroupMode) return;
        state.projectTreeGroupMode = mode;
        state.selectedProjectNode = null;
        if (el.projectDetailPane) {
          el.projectDetailPane.dataset.loaded = "false";
        }
        renderProjects(state.projects, state.projectTreeRows);
      });
    });
  }

  // 组织架构视图按钮
  el.btnCreateEnterprise.addEventListener("click", () => openOrgModal({ mode: "create-enterprise" }));
  el.btnCreateRootDept.addEventListener("click", () => openOrgModal({ mode: "create-dept" }));
  el.btnCreateOrgUser.addEventListener("click", () => openOrgModal({ mode: "create-user" }));

  el.btnExpandAllTree.addEventListener("click", () => {
    state.collapsedDeptIds.clear();
    renderOrgTreeView();
  });

  el.btnCollapseAllTree.addEventListener("click", () => {
    const ids = collectAllDeptIds(state.orgTreeData?.tree);
    state.collapsedDeptIds = new Set(ids);
    renderOrgTreeView();
  });

  el.btnToggleIngestKey.addEventListener("click", () => {
    state.ingestKeyRevealed = !state.ingestKeyRevealed;
    renderOrgTreeView();
  });

  el.btnCopyIngestKey.addEventListener("click", () => {
    const key = state.orgTreeData?.enterprise?.ingest_key || "";
    if (key) copyText(key, "已复制企业 Ingest Key");
  });

  el.btnCopyIngestCmd.addEventListener("click", () => {
    const ent = state.orgTreeData?.enterprise || {};
    if (!ent.ingest_key) return;
    const cmd = `agent-reporter init --server ${getServerOrigin()} --org ${ent.slug || "default"} --token ${ent.ingest_key} --employee-id <工号> --employee-name "<姓名>"`;
    copyText(cmd, "已复制员工初始化命令");
  });

  el.btnRotateIngestKey.addEventListener("click", async () => {
    const ent = state.orgTreeData?.enterprise;
    if (!ent?.id) return;
    if (!window.confirm(`确定轮换企业「${ent.name}」的 Ingest Key 吗？旧密钥将立即失效。`)) return;
    try {
      await apiFetch(`/api/v1/enterprises/${encodeURIComponent(ent.id)}/rotate-ingest-key`, { method: "POST" });
      state.ingestKeyRevealed = true;
      await loadOrgView();
      showToast("企业 Ingest Key 已轮换");
    } catch (err) {
      showToast(`轮换失败：${err.message}`);
    }
  });

  // 抽屉与弹窗
  el.btnDrawerClose.addEventListener("click", closeDrawer);
  el.drawerBackdrop.addEventListener("click", closeDrawer);

  el.btnMcpGuide.addEventListener("click", openMcpModal);
  el.btnMcpClose.addEventListener("click", closeModals);
  el.btnRotateMcpToken.addEventListener("click", handleRotateMcpToken);
  el.btnCopyMcpToken.addEventListener("click", () => {
    if (state.personalMcpToken) copyText(state.personalMcpToken, "已复制个人 MCP Token");
  });

  el.btnAuthClose.addEventListener("click", closeModals);
  el.btnPasswordClose.addEventListener("click", closeModals);
  el.btnPasswordCancel.addEventListener("click", closeModals);
  el.btnOrgModalClose.addEventListener("click", closeModals);
  el.btnOrgModalCancel.addEventListener("click", closeModals);
  el.modalBackdrop.addEventListener("click", closeModals);

  el.orgModalForm.addEventListener("submit", handleOrgModalSubmit);

  // 会话分享视图与弹窗事件
  if (el.btnOpenCreateShare) {
    el.btnOpenCreateShare.addEventListener("click", () => openShareModal({ mode: "create" }));
  }
  if (el.btnSharesMcpGuide) {
    el.btnSharesMcpGuide.addEventListener("click", openMcpModal);
  }
  if (el.sharesBoxTabs) {
    el.sharesBoxTabs.querySelectorAll("[data-share-box]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const box = btn.dataset.shareBox || "received";
        if (box === state.sharesBox) return;
        state.sharesBox = box;
        el.sharesBoxTabs.querySelectorAll("[data-share-box]").forEach((b) => {
          b.classList.toggle("is-active", b.dataset.shareBox === box);
        });
        loadSharesView();
      });
    });
  }
  if (el.sharesStageFilters) {
    el.sharesStageFilters.querySelectorAll("[data-share-stage]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const stage = btn.dataset.shareStage ?? "";
        state.sharesStage = stage;
        el.sharesStageFilters.querySelectorAll("[data-share-stage]").forEach((b) => {
          b.classList.toggle("is-active", (b.dataset.shareStage ?? "") === stage);
        });
        loadSharesView();
      });
    });
  }
  if (el.sharesSearchInput) {
    let shareSearchTimer = null;
    el.sharesSearchInput.addEventListener("input", () => {
      state.sharesQuery = el.sharesSearchInput.value.trim();
      clearTimeout(shareSearchTimer);
      shareSearchTimer = setTimeout(() => loadSharesView(), 220);
    });
  }
  if (el.btnSharesUnackToggle) {
    el.btnSharesUnackToggle.addEventListener("click", () => {
      state.sharesUnackOnly = !state.sharesUnackOnly;
      el.btnSharesUnackToggle.classList.toggle("is-active", state.sharesUnackOnly);
      loadSharesView();
    });
  }
  if (el.btnShareModalClose) el.btnShareModalClose.addEventListener("click", closeModals);
  if (el.btnShareModalCancel) el.btnShareModalCancel.addEventListener("click", closeModals);
  if (el.shareModalForm) el.shareModalForm.addEventListener("submit", handleShareModalSubmit);
  if (el.shareStagePills) {
    el.shareStagePills.querySelectorAll("[data-stage]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const stage = btn.dataset.stage || "general";
        if (state.shareModalState) state.shareModalState.stage = stage;
        el.shareStagePills.querySelectorAll("[data-stage]").forEach((b) => {
          b.classList.toggle("is-active", b.dataset.stage === stage);
        });
      });
    });
  }
  if (el.shareRecipientSearch) {
    el.shareRecipientSearch.addEventListener("input", renderShareRecipientPickers);
  }
  if (el.btnShareChangeSession) {
    el.btnShareChangeSession.addEventListener("click", () => {
      if (!state.shareModalState) return;
      state.shareModalState.lockSession = false;
      syncShareModalSessionMode();
    });
  }
  if (el.shareSessionSelect) {
    el.shareSessionSelect.addEventListener("change", () => {
      const sid = el.shareSessionSelect.value;
      const found = (state.shareableSessions || []).find((s) => s.session_id === sid);
      if (state.shareModalState) {
        state.shareModalState.sessionId = sid;
        state.shareModalState.projectKey = found?.project_key || "";
        state.shareModalState.projectName = found?.project_name || "";
      }
      if (found && !el.shareTitleInput.value.trim()) {
        el.shareTitleInput.value = found.title || "";
      }
    });
  }

  el.btnBannerChangePwd.addEventListener("click", openPasswordModal);
  el.btnBannerDismiss.addEventListener("click", () => {
    state.dismissedPwdWarn = true;
    el.defaultPwdBanner.classList.add("is-hidden");
  });

  el.passwordForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    el.pwdError.classList.add("is-hidden");
    const currentPassword = el.pwdCurrent.value;
    const nextPassword = el.pwdNext.value;
    const confirmPassword = el.pwdConfirm.value;
    if (nextPassword.length < 6) {
      el.pwdError.textContent = "新密码长度不能少于 6 位";
      el.pwdError.classList.remove("is-hidden");
      return;
    }
    if (nextPassword !== confirmPassword) {
      el.pwdError.textContent = "两次输入的新密码不一致";
      el.pwdError.classList.remove("is-hidden");
      return;
    }
    try {
      const res = await apiFetch("/api/auth/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          current_password: currentPassword,
          new_password: nextPassword
        })
      });
      state.currentUser = res.user;
      updateAccountAndScopeUI();
      closeModals();
      showToast("登录密码已更新");
    } catch (err) {
      el.pwdError.textContent = err.message || "修改密码失败";
      el.pwdError.classList.remove("is-hidden");
    }
  });

  document.querySelectorAll(".mcp-tabs .tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeMcpClient = btn.dataset.client;
      document.querySelectorAll(".mcp-tabs .tab-btn").forEach((b) => {
        b.classList.toggle("is-active", b.dataset.client === state.activeMcpClient);
      });
      renderMcpCode();
    });
  });

  el.mcpTransportToggle.querySelectorAll("[data-transport]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeMcpTransport = btn.dataset.transport;
      renderMcpCode();
    });
  });

  el.btnCopyMcp.addEventListener("click", () => {
    copyText(el.mcpConfigCode.textContent || "", "已复制 MCP 接入配置");
  });

  document.querySelectorAll(".prompt-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const prompt = chip.dataset.copy || chip.textContent;
      copyText(prompt, "已复制示例提问");
    });
  });

  el.authForm.addEventListener("submit", (e) => {
    e.preventDefault();
    state.adminApiKey = el.authKeyInput.value.trim();
    if (state.adminApiKey) {
      localStorage.setItem(STORAGE_AUTH_KEY, state.adminApiKey);
    } else {
      localStorage.removeItem(STORAGE_AUTH_KEY);
    }
    state.mcpConfig = null;
    closeModals();
    loadDashboard();
  });

  el.btnAuthClear.addEventListener("click", () => {
    el.authKeyInput.value = "";
    state.adminApiKey = "";
    localStorage.removeItem(STORAGE_AUTH_KEY);
    state.mcpConfig = null;
    closeModals();
    loadDashboard();
  });

  const dismissCliAuth = () => {
    state.pendingCliAuth = null;
    clearCliAuthQuery();
    closeModals();
  };
  el.btnCliApprove.addEventListener("click", handleCliApprove);
  el.btnCliDone.addEventListener("click", dismissCliAuth);
  el.btnCliCancel.addEventListener("click", dismissCliAuth);
  el.btnCliClose.addEventListener("click", dismissCliAuth);

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeDrawer();
      closeModals();
      closeOrgFilterPopover();
      el.accountDropdown.classList.add("is-hidden");
      el.btnAccountMenu.setAttribute("aria-expanded", "false");
    }
  });
}

bindEvents();
bootstrapAuth();
