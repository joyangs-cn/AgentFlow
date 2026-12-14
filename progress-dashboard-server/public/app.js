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

function detectClientOs() {
  const ua = typeof navigator !== "undefined" ? String(navigator.userAgent || "").toLowerCase() : "";
  if (ua.includes("windows")) return "windows";
  if (ua.includes("linux") && !ua.includes("android")) return "linux";
  return "macos";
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
  employees: [],
  orgTreeData: null,
  collapsedDeptIds: new Set(),
  orgModalState: null,
  publicShareToken: "",
  pendingCliAuth: null,
  cliAuthSubmitting: false,
  releaseNotesCache: null,
  upgradeStatus: null,
  upgradeCheck: null,
  upgradeAutoChecked: false,
  upgradeBusy: false,
  upgradeRestartPolling: false,
  upgradeRestartToken: 0,
  upgradeRestartTimer: null,
  upgradeReloadTimer: null,
  lastUpgradeContext: null,
  toastTimer: null
};

const el = {
  landingPage: document.getElementById("landing-page"),
  publicSharePage: document.getElementById("public-share-page"),
  publicShareContent: document.getElementById("public-share-content"),
  btnOpenLogin: document.getElementById("btn-open-login"),
  btnHeroLogin: document.getElementById("btn-hero-login"),
  btnFooterLogin: document.getElementById("btn-footer-login"),
  landingNavDownload: document.getElementById("landing-nav-download"),
  landingPrimaryDownload: document.getElementById("landing-primary-download"),
  landingPrimaryDownloadLabel: document.getElementById("landing-primary-download-label"),
  landingPrimaryMeta: document.getElementById("landing-primary-meta"),
  landingLinuxCliCmd: document.getElementById("landing-linux-cli-cmd"),

  appShell: document.getElementById("app-shell"),
  scopeBadge: document.getElementById("scope-badge"),
  mainViewTabs: document.getElementById("main-view-tabs"),
  enterpriseSwitcherWrap: document.getElementById("enterprise-switcher-wrap"),
  enterpriseSwitcher: document.getElementById("enterprise-switcher"),

  viewOverview: document.getElementById("view-overview"),
  viewOrg: document.getElementById("view-org"),
  viewGuide: document.getElementById("view-guide"),
  btnOverviewDownloadClient: document.getElementById("btn-overview-download-client"),
  guideLinuxCliCmd: document.getElementById("guide-linux-cli-cmd"),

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
  btnSystemUpgrade: document.getElementById("btn-system-upgrade"),
  btnLogout: document.getElementById("btn-logout"),

  defaultPwdBanner: document.getElementById("default-pwd-banner"),
  btnBannerChangePwd: document.getElementById("btn-banner-change-pwd"),
  btnBannerDismiss: document.getElementById("btn-banner-dismiss"),

  healthPill: document.getElementById("health-pill"),
  healthText: document.getElementById("health-text"),
  btnRefresh: document.getElementById("btn-refresh"),
  btnTopbarUpgrade: document.getElementById("btn-topbar-upgrade"),
  topbarUpgradeLabel: document.getElementById("topbar-upgrade-label"),
  topbarUpgradeBadge: document.getElementById("topbar-upgrade-badge"),
  btnAuth: document.getElementById("btn-auth"),
  errorBanner: document.getElementById("error-banner"),
  errorBannerText: document.getElementById("error-banner-text"),
  btnErrorAuth: document.getElementById("btn-error-auth"),
  btnErrorRetry: document.getElementById("btn-error-retry"),
  emptyOnboarding: document.getElementById("empty-onboarding"),
  onboardingTitle: document.getElementById("onboarding-title"),
  onboardingDesc: document.getElementById("onboarding-desc"),
  btnOnboarding30d: document.getElementById("btn-onboarding-30d"),
  btnOnboardingGuide: document.getElementById("btn-onboarding-guide"),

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
  orgTreeSubtitle: document.getElementById("org-tree-subtitle"),
  orgTreeStats: document.getElementById("org-tree-stats"),
  orgTreeContainer: document.getElementById("org-tree-container"),
  orgUnassignedSection: document.getElementById("org-unassigned-section"),
  orgUnassignedCount: document.getElementById("org-unassigned-count"),
  orgUnassignedContainer: document.getElementById("org-unassigned-container"),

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
  cliExchangeCodeBox: document.getElementById("cli-exchange-code-box"),
  cliExchangeCodeValue: document.getElementById("cli-exchange-code-value"),
  btnCliCopyExchange: document.getElementById("btn-cli-copy-exchange"),
  btnCliOpenApp: document.getElementById("btn-cli-open-app"),
  btnCliDone: document.getElementById("btn-cli-done"),

  releaseNotesModal: document.getElementById("release-notes-modal"),
  btnReleaseNotesClose: document.getElementById("btn-release-notes-close"),
  btnReleaseNotesDownload: document.getElementById("btn-release-notes-download"),
  releaseNotesList: document.getElementById("release-notes-list"),

  systemUpgradeModal: document.getElementById("system-upgrade-modal"),
  btnSystemUpgradeClose: document.getElementById("btn-system-upgrade-close"),
  upgradeRestartBanner: document.getElementById("upgrade-restart-banner"),
  upgradeRestartSpinner: document.getElementById("upgrade-restart-spinner"),
  upgradeRestartText: document.getElementById("upgrade-restart-text"),
  btnUpgradeRecheckHealth: document.getElementById("btn-upgrade-recheck-health"),
  btnUpgradeReloadNow: document.getElementById("btn-upgrade-reload-now"),
  upgradeError: document.getElementById("upgrade-error"),
  upgradeCapabilityNotice: document.getElementById("upgrade-capability-notice"),
  upgradeCapabilityText: document.getElementById("upgrade-capability-text"),
  btnUpgradeRefreshStatus: document.getElementById("btn-upgrade-refresh-status"),
  upgradeCurrentVersion: document.getElementById("upgrade-current-version"),
  upgradeNodeVersion: document.getElementById("upgrade-node-version"),
  upgradeDeploymentMode: document.getElementById("upgrade-deployment-mode"),
  upgradeDownloadsWritable: document.getElementById("upgrade-downloads-writable"),
  upgradeActiveReleaseDir: document.getElementById("upgrade-active-release-dir"),
  upgradeLastUpgrade: document.getElementById("upgrade-last-upgrade"),
  upgradeSourceUrl: document.getElementById("upgrade-source-url"),
  btnUpgradeCheck: document.getElementById("btn-upgrade-check"),
  upgradeCheckResult: document.getElementById("upgrade-check-result"),
  upgradeSyncDownloads: document.getElementById("upgrade-sync-downloads"),
  upgradeSyncHint: document.getElementById("upgrade-sync-hint"),
  btnUpgradeApply: document.getElementById("btn-upgrade-apply"),
  upgradeUploadFile: document.getElementById("upgrade-upload-file"),
  upgradeUploadSha256: document.getElementById("upgrade-upload-sha256"),
  btnUpgradeUpload: document.getElementById("btn-upgrade-upload"),
  btnUpgradeRollback: document.getElementById("btn-upgrade-rollback"),
  upgradeRollbackHint: document.getElementById("upgrade-rollback-hint"),
  upgradeBackupsList: document.getElementById("upgrade-backups-list"),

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

/* ==================== 未登录首页 & 客户端下载页渲染 ==================== */
function getLandingServerUrl() {
  const host = window.location.hostname;
  if (!host || host === "localhost" || host === "127.0.0.1") {
    return "https://agent-reporter.modelpk.cn";
  }
  return window.location.origin;
}

let landingManifestLoaded = false;

function formatBinarySizeMb(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return "";
  return `${(num / (1024 * 1024)).toFixed(1)} MB`;
}

async function hydrateLandingManifest() {
  if (landingManifestLoaded) return;
  landingManifestLoaded = true;
  try {
    const res = await fetch("/downloads/manifest.json", {
      headers: { Accept: "application/json" }
    });
    if (!res.ok) return;
    const data = await res.json();
    const version = String(data?.version || "").trim();
    if (version) {
      const normalized = version.startsWith("v") ? version : `v${version}`;
      document.querySelectorAll("[data-lp-version]").forEach((node) => {
        node.textContent = normalized;
      });
    }
    const binaries = data?.binaries || {};
    const sizeLabels = {
      "macos-dmg": "macOS 12+",
      "windows-amd64": "Windows x64",
      "linux-amd64": "linux-amd64"
    };
    Object.entries(sizeLabels).forEach(([key, prefix]) => {
      const info = binaries[key];
      const formatted = formatBinarySizeMb(info?.size);
      if (!formatted) return;
      document.querySelectorAll(`[data-dl-size="${key}"]`).forEach((node) => {
        node.textContent = `${prefix} · ${formatted}`;
      });
    });
  } catch {
    // 静默降级为页面静态版本号与系统说明
  }
}

function setLandingPrimaryLabel(text) {
  if (el.landingPrimaryDownloadLabel) {
    el.landingPrimaryDownloadLabel.textContent = text;
  } else if (el.landingPrimaryDownload) {
    el.landingPrimaryDownload.textContent = text;
  }
}

function getRecommendedDownloadForOs(os = detectClientOs()) {
  if (os === "windows") {
    return {
      os,
      href: "/downloads/AgentFlow-windows-amd64.exe",
      filename: "AgentFlow-windows-amd64.exe",
      primaryLabel: "下载 Windows 客户端 (.exe)",
      navTitle: "下载 Windows 客户端 (AgentFlow-windows-amd64.exe)",
      meta: "Windows 10 / 11 (x64) · 原生系统托盘应用"
    };
  }
  if (os === "linux") {
    return {
      os,
      href: "/downloads/agent-flow-linux-amd64",
      filename: "agent-flow-linux-amd64",
      primaryLabel: "下载 Linux CLI (amd64)",
      navTitle: "下载 Linux CLI (agent-flow-linux-amd64)",
      meta: "Linux x86_64 · 零依赖单文件 CLI"
    };
  }
  return {
    os: "macos",
    href: "/downloads/AgentFlow-macos.dmg",
    filename: "AgentFlow-macos.dmg",
    primaryLabel: "下载 macOS 客户端 (.dmg)",
    navTitle: "下载 macOS 客户端 (AgentFlow-macos.dmg)",
    meta: "Universal 通用镜像 · Apple Silicon & Intel"
  };
}

function renderLandingDownloads() {
  const recommended = getRecommendedDownloadForOs();
  const os = recommended.os;
  if (el.landingNavDownload) {
    el.landingNavDownload.href = recommended.href;
    el.landingNavDownload.setAttribute("download", recommended.filename);
    el.landingNavDownload.title = recommended.navTitle;
  }
  if (el.landingPrimaryDownload) {
    el.landingPrimaryDownload.href = recommended.href;
    el.landingPrimaryDownload.setAttribute("download", recommended.filename);
    el.landingPrimaryDownload.title = recommended.navTitle;
    setLandingPrimaryLabel(recommended.primaryLabel);
    if (el.landingPrimaryMeta) {
      el.landingPrimaryMeta.textContent = recommended.meta;
    }
  }
  document.querySelectorAll("#landing-downloads .lp-download-card[data-platform]").forEach((card) => {
    card.classList.toggle("is-recommended", card.dataset.platform === os);
  });
  if (el.landingLinuxCliCmd) {
    const serverUrl = getLandingServerUrl();
    el.landingLinuxCliCmd.textContent = [
      `curl -fsSL ${serverUrl}/downloads/agent-flow-linux-amd64 -o agent-flow && chmod +x agent-flow`,
      "./agent-flow install --targets all && ./agent-flow login"
    ].join("\n");
  }
  hydrateLandingManifest();
}

function initLandingInteractions() {
  renderLandingDownloads();
  if (el.btnFooterLogin) {
    el.btnFooterLogin.addEventListener("click", () => openLoginModal());
  }

  document.querySelectorAll("[data-open-release-notes]").forEach((node) => {
    const trigger = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openReleaseNotesModal();
    };
    node.addEventListener("click", trigger);
    node.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        trigger(ev);
      }
    });
  });

  if (el.btnReleaseNotesClose) {
    el.btnReleaseNotesClose.addEventListener("click", closeModals);
  }
  if (el.btnReleaseNotesDownload) {
    el.btnReleaseNotesDownload.addEventListener("click", () => {
      closeModals();
      if (!el.landingPage.classList.contains("is-hidden")) {
        document.getElementById("landing-downloads")?.scrollIntoView({ behavior: "smooth" });
      } else {
        showLandingPage();
        setTimeout(() => {
          document.getElementById("landing-downloads")?.scrollIntoView({ behavior: "smooth" });
        }, 50);
      }
    });
  }
  window.addEventListener("hashchange", () => {
    if (window.location.hash === "#release-notes") {
      openReleaseNotesModal();
    }
  });

  const tabs = document.querySelectorAll("[data-showcase-tab]");
  const panels = document.querySelectorAll("[data-showcase-panel]");
  tabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      const target = tab.dataset.showcaseTab;
      tabs.forEach((t) => {
        const active = t.dataset.showcaseTab === target;
        t.classList.toggle("is-active", active);
        t.setAttribute("aria-selected", active ? "true" : "false");
      });
      panels.forEach((panel) => {
        panel.classList.toggle("is-active", panel.dataset.showcasePanel === target);
      });
    });
  });

  const statusEl = document.getElementById("lp-showcase-status");
  const switchBtns = document.querySelectorAll("[data-showcase-switch]");
  const updateSwitchCount = () => {
    if (!statusEl || switchBtns.length === 0) return;
    let enabled = 0;
    switchBtns.forEach((btn) => {
      if (btn.classList.contains("is-on")) enabled += 1;
    });
    statusEl.textContent = `已连接云端 · ${enabled} 工具已接入`;
  };
  switchBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextOn = !btn.classList.contains("is-on");
      btn.classList.toggle("is-on", nextOn);
      btn.setAttribute("aria-pressed", nextOn ? "true" : "false");
      updateSwitchCount();
    });
  });

  const consentControls = document.getElementById("lp-consent-controls");
  const consentFeedback = document.getElementById("lp-consent-feedback");
  const consentFeedbackText = document.getElementById("lp-consent-feedback-text");
  document.querySelectorAll("[data-consent-demo]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!consentControls || !consentFeedback) return;
      const action = btn.dataset.consentDemo;
      if (action === "reset") {
        consentFeedback.classList.add("is-hidden");
        consentControls.classList.remove("is-hidden");
        return;
      }
      if (consentFeedbackText) {
        consentFeedbackText.innerHTML =
          action === "allow"
            ? "<strong>✓ 已加入协作项目</strong> · 后续可随时生成外链或接力"
            : "<strong>已留在本地</strong> · 未同步此会话";
      }
      consentControls.classList.add("is-hidden");
      consentFeedback.classList.remove("is-hidden");
    });
  });
}

function renderGuideView() {
  if (el.guideLinuxCliCmd) {
    const serverUrl = getServerOrigin();
    el.guideLinuxCliCmd.textContent = [
      `curl -fsSL ${serverUrl}/downloads/agent-flow-linux-amd64 -o agent-flow && chmod +x agent-flow`,
      "./agent-flow --help"
    ].join("\n");
  }
}

/* ==================== 页面与弹窗切换 ==================== */
function showLandingPage() {
  closeDrawer();
  closeModals();
  el.accountDropdown.classList.add("is-hidden");
  el.btnAccountMenu.setAttribute("aria-expanded", "false");
  if (el.publicSharePage) el.publicSharePage.classList.add("is-hidden");
  el.appShell.classList.add("is-hidden");
  el.landingPage.classList.remove("is-hidden");
  renderLandingDownloads();
  if (window.location.hash === "#release-notes" && !state.pendingCliAuth) {
    openReleaseNotesModal();
  }
}

function showDashboardShell() {
  if (el.publicSharePage) el.publicSharePage.classList.add("is-hidden");
  el.landingPage.classList.add("is-hidden");
  el.appShell.classList.remove("is-hidden");
  updateAccountAndScopeUI();
  switchView(state.activeView || "overview", { skipLoad: true });
}

async function showPublicSharePage(token) {
  closeDrawer();
  closeModals();
  el.landingPage.classList.add("is-hidden");
  el.appShell.classList.add("is-hidden");
  if (el.publicSharePage) {
    el.publicSharePage.classList.remove("is-hidden");
  }
  if (!el.publicShareContent) return;

  el.publicShareContent.innerHTML = `<div class="panel public-share-loading">正在加载只读会话内容...</div>`;

  try {
    const res = await fetch(`/api/public/shares/${encodeURIComponent(token)}`, {
      headers: { Accept: "application/json" }
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }

    if (!res.ok) {
      const isExpired = res.status === 410;
      const errTitle = isExpired ? "该只读分享外链已过期" : "无法访问该只读分享外链";
      const errDesc =
        data?.error ||
        (isExpired ? "此链接已超过有效期，请联系分享人重新生成。" : "该链接不存在、已被撤销，或对应的会话记录已被删除。");
      el.publicShareContent.innerHTML = `
        <div class="panel public-share-error-card">
          <h2>${escapeHtml(errTitle)}</h2>
          <p>${escapeHtml(errDesc)}</p>
          <a href="/" class="btn btn-primary">返回首页</a>
        </div>
      `;
      return;
    }

    const link = data?.link || {};
    const sess = data?.session || {};
    const sessionsList = Array.isArray(data?.sessions) ? data.sessions : [];
    const events = Array.isArray(data?.events) ? data.events : [];
    const filesTouched = Array.isArray(data?.files_touched) ? data.files_touched : [];
    const displayEvents = collapsePairedHookEvents(events);
    const isProjectBundle = link.share_scope === "project" || sessionsList.length > 1;
    const rawAgents =
      Array.isArray(link.agent_types) && link.agent_types.length > 0
        ? link.agent_types
        : Array.isArray(sess.agents_used) && sess.agents_used.length > 0
          ? sess.agents_used
          : sess.agent_type
            ? [sess.agent_type]
            : [];
    const agentBadges = rawAgents.map((a) => renderAgentBadge(a)).join("");
    const projDisp = parseProjectDisplay(sess.project_key || link.project_key, sess.project_name || link.project_name);

    const noteHtml = link.note
      ? `<div class="share-handoff-callout" style="margin-top:14px">
          <div class="share-handoff-callout-title">分享说明 · ${escapeHtml(link.created_by_name || "分享人")}</div>
          <p class="share-handoff-callout-body">${escapeHtml(link.note)}</p>
        </div>`
      : "";

    const filesHtml =
      filesTouched.length > 0
        ? `<section class="panel public-share-section">
            <h3 class="drawer-section-title">涉及文件 (${escapeHtml(formatInt(filesTouched.length))})</h3>
            <div class="file-chip-list">
              ${filesTouched
                .slice(0, 40)
                .map((f) => `<span class="tag-pill">${escapeHtml(f.path)} (${escapeHtml(formatInt(f.touch_count))})</span>`)
                .join("")}
            </div>
          </section>`
        : "";

    const formatArtifactBytes = (bytes) => {
      const n = Number(bytes || 0);
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    };

    const artifacts = Array.isArray(data?.artifacts) ? data.artifacts : [];
    const inlineMimeSet = new Set([
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
      "text/plain",
      "application/pdf"
    ]);
    const artifactsHtml =
      artifacts.length > 0
        ? `<section class="panel public-share-section">
            <h3 class="drawer-section-title">交付物与附件 (${escapeHtml(formatInt(artifacts.length))})</h3>
            <div class="public-artifacts-grid">
              ${artifacts
                .map((art) => {
                  const baseMime = String(art.mime_type || "").split(";")[0].trim().toLowerCase();
                  const dlUrl = art.download_url || `/api/public/shares/${encodeURIComponent(token)}/artifacts/${encodeURIComponent(art.id)}/download`;
                  const isImage = baseMime.startsWith("image/") && inlineMimeSet.has(baseMime);
                  const canInline = inlineMimeSet.has(baseMime);
                  const previewImgHtml = isImage
                    ? `<a href="${escapeHtml(dlUrl)}?inline=1" target="_blank" rel="noopener noreferrer" class="public-artifact-img-wrap">
                        <img src="${escapeHtml(dlUrl)}?inline=1" alt="${escapeHtml(art.file_name)}" class="public-artifact-img" loading="lazy" />
                      </a>`
                    : "";
                  const textPreviewHtml = art.text_preview
                    ? `<details class="public-artifact-preview-box">
                        <summary>展开预览内容</summary>
                        <pre class="code-block code-block-compact public-artifact-preview"><code>${escapeHtml(art.text_preview)}</code></pre>
                      </details>`
                    : "";
                  return `
                    <article class="public-artifact-card">
                      <div class="public-artifact-head">
                        <div class="public-artifact-title-wrap">
                          <strong class="public-artifact-name">${escapeHtml(art.file_name)}</strong>
                          <span class="tag-pill">${escapeHtml(art.stage_label || art.stage || "交付物")}</span>
                        </div>
                        <div class="public-artifact-actions">
                          ${canInline ? `<a href="${escapeHtml(dlUrl)}?inline=1" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-sm">预览</a>` : ""}
                          <a href="${escapeHtml(dlUrl)}" download class="btn btn-secondary btn-sm">下载附件</a>
                        </div>
                      </div>
                      <div class="public-artifact-meta tabular">
                        <span>${escapeHtml(formatArtifactBytes(art.file_size))}</span>
                        <span>${escapeHtml(baseMime || "application/octet-stream")}</span>
                        <span>上传人：${escapeHtml(art.uploaded_by_name || art.uploaded_by_username || "分享人")}</span>
                        <span>${escapeHtml(formatDateTime(art.created_at))}</span>
                      </div>
                      ${art.note ? `<p class="public-artifact-note">${escapeHtml(art.note)}</p>` : ""}
                      ${previewImgHtml}
                      ${textPreviewHtml}
                    </article>
                  `;
                })
                .join("")}
            </div>
          </section>`
        : "";

    const subagentSummaries = Array.isArray(data?.subagent_summaries) ? data.subagent_summaries : [];
    const subagentsHtml =
      !isProjectBundle && subagentSummaries.length > 0
        ? `<section class="panel public-share-section">
            <h3 class="drawer-section-title">关联子代理执行 (${escapeHtml(formatInt(subagentSummaries.length))})</h3>
            <div class="file-chip-list">
              ${subagentSummaries
                .map(
                  (sub) =>
                    `<span class="tag-pill" title="${escapeHtml(sub.latest_summary || "")}">${escapeHtml(sub.subagent_name || sub.subagent_key)} · ${escapeHtml(formatInt(sub.event_count))} 次 · ${escapeHtml(formatCompactTokens(sub.total_tokens || 0))}</span>`
                )
                .join("")}
            </div>
          </section>`
        : "";

    const renderSessionTurnsHtml = (evList) => {
      const collapsed = collapsePairedHookEvents(Array.isArray(evList) ? evList : []);
      if (collapsed.length === 0) {
        return `<div class="section-empty">暂无对话时间线记录</div>`;
      }
      return `<div class="timeline-list">${collapsed
        .map((ev) => renderEventCard(ev, { showProject: false, showSession: false, timelineStyle: true }))
        .join("")}</div>`;
    };

    const conversationSectionHtml =
      isProjectBundle && sessionsList.length > 0
        ? `<section class="panel public-share-section">
            <div class="public-sessions-toolbar">
              <h3 class="drawer-section-title" style="margin:0">项目会话列表 (${escapeHtml(formatInt(sessionsList.length))} 个会话)</h3>
              <div class="public-sessions-actions">
                <button type="button" id="btn-public-expand-all" class="btn btn-secondary btn-sm">全部展开</button>
                <button type="button" id="btn-public-collapse-all" class="btn btn-ghost btn-sm">全部折叠</button>
              </div>
            </div>
            <div class="public-session-accordion">
              ${sessionsList
                .map((item, idx) => {
                  const s = item?.session || {};
                  const sEvents = collapsePairedHookEvents(Array.isArray(item?.events) ? item.events : []);
                  const sSubs = Array.isArray(item?.subagent_summaries) ? item.subagent_summaries : [];
                  const sBadge = renderAgentBadge(s.agent_type || (s.agents_used || [])[0] || "unknown");
                  const sTitle = s.title || `会话 ${String(s.session_id || "").slice(0, 8)}`;
                  const sSubsHtml =
                    sSubs.length > 0
                      ? `<div class="file-chip-list public-session-subagents">
                          ${sSubs
                            .map(
                              (sub) =>
                                `<span class="tag-pill" title="${escapeHtml(sub.latest_summary || "")}">子代理 ${escapeHtml(sub.subagent_name || sub.subagent_key)} · ${escapeHtml(formatInt(sub.event_count))} 次</span>`
                            )
                            .join("")}
                        </div>`
                      : "";
                  return `
                    <details class="public-session-card"${idx === 0 ? " open" : ""}>
                      <summary class="public-session-summary">
                        <div class="public-session-summary-left">
                          ${sBadge}
                          <strong class="public-session-title">${escapeHtml(sTitle)}</strong>
                        </div>
                        <div class="public-session-summary-right tabular">
                          ${s.model ? `<span class="tag-pill">${escapeHtml(s.model)}</span>` : ""}
                          <span>${escapeHtml(formatInt(sEvents.length))} 轮</span>
                          <span>${escapeHtml(formatCompactTokens(s.total_tokens || 0))}</span>
                          <span class="public-session-chevron" aria-hidden="true">▾</span>
                        </div>
                      </summary>
                      <div class="public-session-body">
                        ${sSubsHtml}
                        ${renderSessionTurnsHtml(item?.events)}
                      </div>
                    </details>
                  `;
                })
                .join("")}
            </div>
          </section>`
        : `<section class="panel public-share-section">
            <h3 class="drawer-section-title">完整对话记录 (${escapeHtml(formatInt(displayEvents.length))} 轮)</h3>
            ${renderSessionTurnsHtml(events)}
          </section>`;

    document.title = `${link.title || sess.title || "会话分享"} · AgentFlow`;

    el.publicShareContent.innerHTML = `
      <section class="panel public-share-hero-card">
        <div class="share-card-badges">
          ${isProjectBundle ? `<span class="public-share-scope-pill">项目只读外链</span>` : ""}
          ${agentBadges}
          <span class="tag-pill">${escapeHtml(projDisp.label)}</span>
          ${isProjectBundle ? `<span class="tag-pill">共 ${escapeHtml(formatInt(sessionsList.length || 1))} 个会话</span>` : ""}
          ${sess.git_branch ? `<span class="tag-pill">分支: ${escapeHtml(sess.git_branch)}</span>` : ""}
        </div>
        <h1 class="public-share-title">${escapeHtml(link.title || sess.title || "AI 会话只读分享")}</h1>
        <p class="public-share-meta">
          <span>分享人：${escapeHtml(link.created_by_name || sess.employee_name || "团队成员")}</span>
          <span>生成于：${escapeHtml(formatDateTime(link.created_at))}</span>
          <span>有效期：${link.expires_at ? escapeHtml(formatDateTime(link.expires_at)) : "永久有效"}</span>
          <span>累计阅读：${escapeHtml(formatInt(link.view_count || 1))} 次</span>
        </p>
        ${noteHtml}
      </section>

      <div class="drawer-stat-grid drawer-stat-grid-4" style="margin-bottom:18px">
        ${
          isProjectBundle
            ? `<div class="drawer-stat-box">
                <div class="drawer-stat-label">包含会话</div>
                <div class="drawer-stat-value">${escapeHtml(formatInt(sessionsList.length || 1))} 个</div>
              </div>`
            : ""
        }
        <div class="drawer-stat-box">
          <div class="drawer-stat-label">对话轮次</div>
          <div class="drawer-stat-value">${escapeHtml(formatInt(displayEvents.length))} 轮</div>
        </div>
        <div class="drawer-stat-box">
          <div class="drawer-stat-label">Token 消耗</div>
          <div class="drawer-stat-value">${escapeHtml(formatCompactTokens(sess.total_tokens || 0))}</div>
        </div>
        <div class="drawer-stat-box">
          <div class="drawer-stat-label">预估费用</div>
          <div class="drawer-stat-value">${escapeHtml(formatUsd(sess.estimated_cost_usd || 0))}</div>
        </div>
        ${
          isProjectBundle
            ? ""
            : `<div class="drawer-stat-box">
                <div class="drawer-stat-label">主力模型</div>
                <div class="drawer-stat-value" style="font-size:13px">${escapeHtml(sess.model || "unknown")}</div>
              </div>`
        }
      </div>

      ${artifactsHtml}
      ${filesHtml}
      ${subagentsHtml}
      ${conversationSectionHtml}
    `;

    const btnExpandAll = document.getElementById("btn-public-expand-all");
    const btnCollapseAll = document.getElementById("btn-public-collapse-all");
    if (btnExpandAll) {
      btnExpandAll.addEventListener("click", () => {
        el.publicShareContent.querySelectorAll(".public-session-card").forEach((d) => {
          d.open = true;
        });
      });
    }
    if (btnCollapseAll) {
      btnCollapseAll.addEventListener("click", () => {
        el.publicShareContent.querySelectorAll(".public-session-card").forEach((d) => {
          d.open = false;
        });
      });
    }
  } catch (err) {
    el.publicShareContent.innerHTML = `
      <div class="panel public-share-error-card">
        <h2>加载只读分享失败</h2>
        <p>${escapeHtml(err.message || "网络异常，请稍后重试")}</p>
        <a href="/" class="btn btn-primary">返回首页</a>
      </div>
    `;
  }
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
  const wasReleaseNotesOpen = Boolean(el.releaseNotesModal && !el.releaseNotesModal.classList.contains("is-hidden"));
  el.modalBackdrop.classList.add("is-hidden");
  el.loginModal.classList.add("is-hidden");
  el.authModal.classList.add("is-hidden");
  el.passwordModal.classList.add("is-hidden");
  el.orgModal.classList.add("is-hidden");
  el.cliAuthModal.classList.add("is-hidden");
  if (el.releaseNotesModal) el.releaseNotesModal.classList.add("is-hidden");
  if (el.systemUpgradeModal) el.systemUpgradeModal.classList.add("is-hidden");
  stopUpgradeRestartPolling();
  if (wasReleaseNotesOpen && window.location.hash === "#release-notes") {
    window.history.replaceState({}, "", `${window.location.pathname}${window.location.search}`);
  }
}

function renderReleaseNotesTimeline(payload) {
  if (!el.releaseNotesList) return;
  const releases = Array.isArray(payload?.releases) ? payload.releases : [];
  if (releases.length === 0) {
    el.releaseNotesList.innerHTML = `<div class="rn-loading">暂无版本更新日志。</div>`;
    return;
  }
  const typeMeta = {
    feat: { label: "新功能", cls: "rn-tag-feat" },
    fix: { label: "修复", cls: "rn-tag-fix" },
    ux: { label: "体验", cls: "rn-tag-ux" },
    perf: { label: "性能", cls: "rn-tag-perf" }
  };
  el.releaseNotesList.innerHTML = releases
    .map((rel, idx) => {
      const tag = escapeHtml(rel.tag || `v${rel.version || ""}`);
      const date = escapeHtml(rel.date || "");
      const summary = escapeHtml(rel.summary || "");
      const items = Array.isArray(rel.highlights) ? rel.highlights : [];
      const listHtml = items
        .map((item) => {
          const meta = typeMeta[item?.type] || typeMeta.feat;
          return `<li><span class="rn-tag ${meta.cls}">${meta.label}</span><span>${escapeHtml(item?.text || "")}</span></li>`;
        })
        .join("");
      return `
        <article class="rn-item${idx === 0 ? " is-latest" : ""}">
          <div class="rn-item-head">
            <div class="rn-item-title-row">
              <span class="rn-version-pill">${tag}</span>
              ${idx === 0 ? '<span class="rn-latest-badge">最新版本</span>' : ""}
            </div>
            <span class="rn-date">${date}</span>
          </div>
          ${summary ? `<p class="rn-summary">${summary}</p>` : ""}
          ${listHtml ? `<ul class="rn-highlights">${listHtml}</ul>` : ""}
        </article>
      `;
    })
    .join("");
}

async function openReleaseNotesModal() {
  if (!el.releaseNotesModal) return;
  closeModals();
  el.modalBackdrop.classList.remove("is-hidden");
  el.releaseNotesModal.classList.remove("is-hidden");
  if (state.releaseNotesCache) {
    renderReleaseNotesTimeline(state.releaseNotesCache);
    return;
  }
  if (el.releaseNotesList) {
    el.releaseNotesList.innerHTML = `<div class="rn-loading">正在加载更新日志...</div>`;
  }
  try {
    const res = await fetch("/api/release-notes", { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    state.releaseNotesCache = payload;
    renderReleaseNotesTimeline(payload);
  } catch (err) {
    if (el.releaseNotesList) {
      el.releaseNotesList.innerHTML = `<div class="rn-loading">加载更新日志失败：${escapeHtml(err.message || "网络异常")}</div>`;
    }
  }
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
      setCliAuthError("该终端授权请求已过期或已完成，请在终端重新执行 agent-flow login");
      el.btnCliApprove.disabled = true;
    }
  } catch (err) {
    setCliAuthError(err.message || "授权请求不存在或已过期，请在终端重新执行 agent-flow login");
    el.btnCliApprove.disabled = true;
  }
}

function launchAgentFlowDeeplink(url) {
  if (!url || !/^agentflow:\/\//i.test(url)) return;
  try {
    window.location.assign(url);
  } catch {
    // Ignore browser protocol handler blocks; user can copy the fallback exchange code.
  }
}

async function handleCliApprove() {
  const pending = state.pendingCliAuth;
  if (state.cliAuthSubmitting || !pending?.requestId) return;

  state.cliAuthSubmitting = true;
  el.btnCliApprove.disabled = true;
  setCliAuthError("");

  try {
    const approveData = await apiFetch("/api/auth/cli/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        request_id: pending.requestId,
        user_code: pending.userCode || el.cliAuthCodeDisplay.textContent.trim()
      })
    });
    const exchangeCode = String(approveData?.exchange_code || "").trim();
    const deeplinkUrl = String(approveData?.deeplink_url || "").trim();
    state.lastCliDeeplinkUrl = deeplinkUrl;
    state.lastCliExchangeCode = exchangeCode;

    el.cliAuthPendingBox.classList.add("is-hidden");
    el.cliAuthSuccess.classList.remove("is-hidden");
    if (el.cliExchangeCodeBox && el.cliExchangeCodeValue) {
      el.cliExchangeCodeValue.textContent = exchangeCode || "--";
      el.cliExchangeCodeBox.classList.toggle("is-hidden", !exchangeCode);
    }
    if (el.btnCliOpenApp) {
      el.btnCliOpenApp.classList.toggle("is-hidden", !deeplinkUrl);
    }

    state.pendingCliAuth = null;
    clearCliAuthQuery();
    showToast("已成功授权 AgentFlow 客户端");
    if (deeplinkUrl) {
      setTimeout(() => launchAgentFlowDeeplink(deeplinkUrl), 120);
    }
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
  const canShowSystemUpgrade = Boolean(showAccount && user?.role === "super_admin");
  if (el.btnSystemUpgrade) {
    el.btnSystemUpgrade.classList.toggle("is-hidden", !canShowSystemUpgrade);
  }
  if (el.btnTopbarUpgrade) {
    el.btnTopbarUpgrade.classList.toggle("is-hidden", !canShowSystemUpgrade);
  }
  if (canShowSystemUpgrade) {
    if (!state.upgradeAutoChecked) {
      void checkSystemUpgradeSilently();
    } else {
      updateTopbarUpgradeIndicator(state.upgradeCheck);
    }
  } else {
    state.upgradeAutoChecked = false;
    state.upgradeCheck = null;
    updateTopbarUpgradeIndicator(null);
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
    el.employeesSectionTitle.textContent = "我的 AI 使用概况";
    el.employeesSectionDesc.textContent = "查看您个人的常用智能体、参与项目数与最新工作摘要，点击展开详细轨迹";
  } else {
    el.kpiProjectsLabel.textContent = "活跃项目数";
    el.kpiEmployeesLabel.textContent = "活跃员工与交互轮次";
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
  el.viewOrg.classList.toggle("is-hidden", viewName !== "org");
  el.viewGuide.classList.toggle("is-hidden", viewName !== "guide");

  if (skipLoad) return;

  if (viewName === "overview") {
    loadDashboard();
  } else if (viewName === "org") {
    loadOrgView();
  } else if (viewName === "guide") {
    renderGuideView();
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

function isPlaceholderEventSummary(text) {
  const s = String(text || "").trim();
  if (!s) return true;
  return (
    s === "Submitted prompt" ||
    s === "Completed agent turn" ||
    s === "Session ended" ||
    s.startsWith("Used tools:")
  );
}

function renderEventCard(ev, { showProject = true, showEmployee = true, showSession = false, timelineStyle = false } = {}) {
  const empName = ev.employee_name || ev.employee?.name || ev.employee_id || "未知成员";
  const projKey = ev.project_key || ev.project?.key || "";
  const rawProjName = ev.project_name || ev.project?.name || projKey || "";
  const pDisp = parseProjectDisplay(projKey, rawProjName);
  const sessionTitle = ev.raw_meta?.conversation_title || (ev.session_id ? `会话 ${String(ev.session_id).slice(0, 8)}` : "");
  const agent = ev.agent_type || ev.agent || "";
  const cleanResponse = isPlaceholderEventSummary(ev.response_summary) ? "" : String(ev.response_summary || "").trim();
  const cleanWork = isPlaceholderEventSummary(ev.work_summary) ? "" : String(ev.work_summary || "").trim();
  const summary = cleanWork || cleanResponse || ev.prompt || "已记录一次智能体交互";
  const files = Array.isArray(ev.files_touched) ? ev.files_touched : [];
  const tools = Array.isArray(ev.tools_used) ? ev.tools_used : [];
  const tokens = num(ev.total_tokens ?? ev.tokens?.total_tokens);
  const duration = formatDuration(ev.duration_ms);
  const hasDetail = Boolean(ev.prompt || cleanResponse || tools.length > 0);

  const fileChips = files.slice(0, 6).map((f) => `<span class="tag-pill">${escapeHtml(f)}</span>`).join("");
  const extraFiles = files.length > 6 ? `<span class="tag-pill">+${files.length - 6} 文件</span>` : "";

  const detailHtml = hasDetail ? `
    <details class="worklog-details">
      <summary>查看提示词与响应详情</summary>
      <div class="worklog-detail-box">
        ${ev.prompt ? `<div><strong>Prompt：</strong>${escapeHtml(ev.prompt)}</div>` : ""}
        ${cleanResponse ? `<div><strong>AI 响应摘要：</strong>${escapeHtml(cleanResponse)}</div>` : ""}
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
            <div class="legend-item">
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
  } catch (err) {
    el.drawerBody.innerHTML = `<div class="section-empty">加载员工动态失败：${escapeHtml(err.message)}</div>`;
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

/* ==================== 系统升级弹窗 (#system-upgrade-modal) ==================== */
const UPGRADE_MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const UPGRADE_HEALTH_POLL_INTERVAL_MS = 1500;
const UPGRADE_HEALTH_POLL_TIMEOUT_MS = 60000;

function stripVersionPrefix(ver) {
  return String(ver || "").trim().replace(/^v/i, "");
}

function formatUpgradeVersion(ver) {
  const clean = stripVersionPrefix(ver);
  return clean ? `v${clean}` : "--";
}

function formatUpgradeBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "--";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDeploymentMode(mode) {
  const raw = String(mode || "").trim();
  if (!raw) return "--";
  const labels = {
    docker: "Docker 容器部署 (docker)",
    "bare-metal": "裸机 / 主机部署 (bare-metal)",
    launcher: "Launcher 守护托管 (launcher)",
    "docker-launcher": "Docker Launcher 托管 (docker-launcher)",
    standalone: "单进程直启 (standalone)",
    direct: "单进程直启 (direct)",
    systemd: "Systemd 托管 (systemd)"
  };
  return labels[raw] || raw;
}

function formatReleaseNotesText(notes) {
  if (!notes) return "";
  if (typeof notes === "string") return notes.trim();
  if (Array.isArray(notes)) {
    return notes
      .map((item) => {
        if (typeof item === "string") return `- ${item}`;
        if (item && typeof item === "object") {
          const text = item.text || item.summary || item.title || JSON.stringify(item);
          return item.type ? `[${item.type}] ${text}` : `- ${text}`;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (typeof notes === "object") {
    return JSON.stringify(notes, null, 2);
  }
  return String(notes);
}

function setUpgradeError(msg = "") {
  if (!el.upgradeError) return;
  if (msg) {
    el.upgradeError.textContent = msg;
    el.upgradeError.classList.remove("is-hidden");
  } else {
    el.upgradeError.textContent = "";
    el.upgradeError.classList.add("is-hidden");
  }
}

function hasUpgradeRollbackTarget(status) {
  if (!status || typeof status !== "object") return false;
  if (typeof status.can_rollback === "boolean") return status.can_rollback;
  if (
    status.rollback_target ||
    status.previous_release ||
    status.previous_release_dir ||
    status.previous_version
  ) {
    return true;
  }
  if (Array.isArray(status.releases) && status.releases.length > 1) {
    return true;
  }
  if (status.last_upgrade && typeof status.last_upgrade === "object") {
    if (typeof status.last_upgrade.can_rollback === "boolean") {
      return status.last_upgrade.can_rollback;
    }
    return Boolean(
      status.last_upgrade.from_version ||
      status.last_upgrade.to_version ||
      status.last_upgrade.release_dir
    );
  }
  return false;
}

function syncUpgradeButtonStates() {
  const status = state.upgradeStatus;
  const canSelfUpgrade = Boolean(status?.can_self_upgrade);
  const hasRollback = hasUpgradeRollbackTarget(status);
  const disabledByBusy = Boolean(state.upgradeBusy || state.upgradeRestartPolling);

  if (el.btnUpgradeRefreshStatus) {
    el.btnUpgradeRefreshStatus.disabled = disabledByBusy;
  }
  if (el.btnUpgradeCheck) {
    el.btnUpgradeCheck.disabled = disabledByBusy;
  }
  if (el.btnUpgradeApply) {
    el.btnUpgradeApply.disabled = disabledByBusy || !canSelfUpgrade;
  }
  if (el.btnUpgradeUpload) {
    el.btnUpgradeUpload.disabled = disabledByBusy || !canSelfUpgrade;
  }
  if (el.btnUpgradeRollback) {
    el.btnUpgradeRollback.classList.toggle("is-hidden", !hasRollback);
    el.btnUpgradeRollback.disabled = disabledByBusy || !hasRollback || !canSelfUpgrade;
  }
}

function formatLastUpgradeSummary(lastUpgrade) {
  if (!lastUpgrade || typeof lastUpgrade !== "object") {
    return "暂无升级记录";
  }
  const fromVer = formatUpgradeVersion(lastUpgrade.from_version);
  const toVer = formatUpgradeVersion(lastUpgrade.to_version);
  const at = lastUpgrade.upgraded_at || lastUpgrade.at || lastUpgrade.timestamp || lastUpgrade.time;
  const timeText = at ? formatDateTime(at) : "";
  const actionLabel =
    lastUpgrade.rolled_back || lastUpgrade.action === "rollback" || lastUpgrade.source === "rollback"
      ? "回滚"
      : "升级";
  const parts = [`${actionLabel}：${fromVer} → ${toVer}`];
  if (timeText && timeText !== "--") parts.push(timeText);
  if (lastUpgrade.source || lastUpgrade.mode) parts.push(String(lastUpgrade.source || lastUpgrade.mode));
  return parts.join(" · ");
}

function renderUpgradeStatus(status) {
  state.upgradeStatus = status || null;
  if (!status) {
    syncUpgradeButtonStates();
    return;
  }

  if (el.upgradeCurrentVersion) {
    el.upgradeCurrentVersion.textContent = formatUpgradeVersion(status.current_version);
  }
  if (el.upgradeNodeVersion) {
    el.upgradeNodeVersion.textContent = status.node_version || "--";
  }
  if (el.upgradeDeploymentMode) {
    el.upgradeDeploymentMode.textContent = formatDeploymentMode(status.deployment_mode);
  }
  if (el.upgradeDownloadsWritable) {
    const writable = Boolean(status.downloads_writable);
    el.upgradeDownloadsWritable.textContent = writable ? "可写（支持同步）" : "只读（跳过同步）";
    el.upgradeDownloadsWritable.className = `upgrade-badge ${writable ? "upgrade-badge-ok" : "upgrade-badge-warn"}`;
  }
  if (el.upgradeSyncHint) {
    el.upgradeSyncHint.classList.toggle("is-hidden", Boolean(status.downloads_writable));
  }
  if (el.upgradeActiveReleaseDir) {
    el.upgradeActiveReleaseDir.textContent = status.active_release_dir || status.releases_dir || "--";
    if (status.releases_dir) {
      el.upgradeActiveReleaseDir.title = `releases_dir: ${status.releases_dir}`;
    }
  }
  if (el.upgradeLastUpgrade) {
    el.upgradeLastUpgrade.textContent = formatLastUpgradeSummary(status.last_upgrade);
  }
  if (el.upgradeSourceUrl && !el.upgradeSourceUrl.value.trim() && status.upgrade_source_url) {
    el.upgradeSourceUrl.value = status.upgrade_source_url;
  }

  if (el.upgradeCapabilityNotice) {
    const canSelfUpgrade = Boolean(status.can_self_upgrade);
    el.upgradeCapabilityNotice.classList.toggle("is-hidden", canSelfUpgrade);
    if (!canSelfUpgrade && el.upgradeCapabilityText) {
      const reason = status.can_self_upgrade_reason || status.reason || "";
      el.upgradeCapabilityText.textContent = reason
        ? `当前环境暂不支持网页热升级：${reason}`
        : "当前部署模式不支持网页热升级（需要 launcher 守护进程托管且 releases 目录可写）。您仍可检查更新，或通过重建容器镜像完成升级。";
    }
  }

  const backups = Array.isArray(status.backups) ? status.backups : [];
  if (el.upgradeBackupsList) {
    if (backups.length === 0) {
      el.upgradeBackupsList.innerHTML = `<div class="upgrade-empty-text">暂无数据库备份记录</div>`;
    } else {
      el.upgradeBackupsList.innerHTML = backups
        .map((b) => `
          <div class="upgrade-backup-item">
            <span class="upgrade-backup-name">${escapeHtml(b?.filename || "--")}</span>
            <span class="upgrade-backup-meta tabular">
              <span>${escapeHtml(formatUpgradeBytes(b?.size))}</span>
              <span>${escapeHtml(b?.mtime ? formatDateTime(b.mtime) : "--")}</span>
            </span>
          </div>
        `)
        .join("");
    }
  }

  const hasRollback = hasUpgradeRollbackTarget(status);
  if (el.upgradeRollbackHint) {
    if (hasRollback) {
      const targetVer = status.previous_version || status.last_upgrade?.from_version;
      el.upgradeRollbackHint.textContent = targetVer
        ? `每次升级前会自动执行 SQLite 热备份；当前可回滚至上一版本（${formatUpgradeVersion(targetVer)}）。`
        : "每次升级前会自动执行 SQLite 热备份；若新版本异常可回滚到上一版本。";
    } else {
      el.upgradeRollbackHint.textContent = "每次升级前会自动执行 SQLite 热备份；当前暂无可回滚的上一版本快照。";
    }
  }

  syncUpgradeButtonStates();
}

function updateTopbarUpgradeIndicator(check) {
  if (!el.btnTopbarUpgrade) return;
  const hasUpdate = Boolean(check?.has_update);
  el.btnTopbarUpgrade.classList.toggle("has-update", hasUpdate);
  if (el.topbarUpgradeBadge) {
    if (hasUpdate) {
      el.topbarUpgradeBadge.textContent = check?.remote_version
        ? formatUpgradeVersion(check.remote_version)
        : "新";
      el.topbarUpgradeBadge.classList.remove("is-hidden");
    } else {
      el.topbarUpgradeBadge.textContent = "新";
      el.topbarUpgradeBadge.classList.add("is-hidden");
    }
  }
  if (hasUpdate && check?.remote_version) {
    el.btnTopbarUpgrade.title = `发现新版本 ${formatUpgradeVersion(check.remote_version)}，点击一键升级`;
  } else {
    el.btnTopbarUpgrade.title = "检查或执行系统一键升级";
  }
}

async function checkSystemUpgradeSilently() {
  if (state.upgradeAutoChecked || state.currentUser?.role !== "super_admin") return;
  state.upgradeAutoChecked = true;
  try {
    const data = await apiFetch("/api/admin/upgrade/check");
    if (state.currentUser?.role !== "super_admin") return;
    const check = data?.check || data;
    state.upgradeCheck = check || null;
    updateTopbarUpgradeIndicator(state.upgradeCheck);
  } catch {
    // 静默检查失败（如离线/内网环境未配置公网源）时不打扰用户
  }
}

function renderUpgradeCheckResult(check) {
  state.upgradeCheck = check || null;
  updateTopbarUpgradeIndicator(state.upgradeCheck);
  if (!el.upgradeCheckResult) return;
  if (!check) {
    el.upgradeCheckResult.innerHTML = "";
    el.upgradeCheckResult.classList.add("is-hidden");
    return;
  }

  const hasUpdate = Boolean(check.has_update);
  const currentVer = formatUpgradeVersion(check.current_version);
  const remoteVer = formatUpgradeVersion(check.remote_version);
  const sha = String(check.bundle_sha256 || "").trim();
  const shaShort = sha ? `${sha.slice(0, 16)}…` : "--";
  const notesText = formatReleaseNotesText(check.release_notes);

  el.upgradeCheckResult.innerHTML = `
    <div class="upgrade-check-head">
      <span class="upgrade-check-title">${hasUpdate ? `发现新版本：${escapeHtml(currentVer)} → ${escapeHtml(remoteVer)}` : `当前已是最新版本（${escapeHtml(currentVer)}）`}</span>
      <span class="upgrade-badge ${hasUpdate ? "upgrade-badge-info" : "upgrade-badge-ok"}">${hasUpdate ? "可升级" : "最新"}</span>
    </div>
    <div class="upgrade-check-meta">
      <span>包大小：<strong class="tabular">${escapeHtml(formatUpgradeBytes(check.bundle_size))}</strong></span>
      <span>最低 Node：<code>${escapeHtml(check.min_node_version || "--")}</code></span>
      <span title="${escapeHtml(sha)}">SHA-256：<code>${escapeHtml(shaShort)}</code></span>
      ${check.source_url ? `<span>升级源：<code>${escapeHtml(check.source_url)}</code></span>` : ""}
    </div>
    ${check.requires_container_rebuild ? `<div class="upgrade-rebuild-warn">提示：该版本标记需要重建容器镜像（requires_container_rebuild = true），请确认运行时与基础镜像兼容后再升级。</div>` : ""}
    ${notesText ? `<pre class="upgrade-release-notes">${escapeHtml(notesText)}</pre>` : ""}
  `;
  el.upgradeCheckResult.classList.remove("is-hidden");
}

function resetUpgradeRestartBanner() {
  if (!el.upgradeRestartBanner) return;
  el.upgradeRestartBanner.classList.add("is-hidden");
  el.upgradeRestartBanner.classList.remove("is-pending", "is-ready", "is-timeout");
  if (el.upgradeRestartSpinner) el.upgradeRestartSpinner.classList.add("is-hidden");
  if (el.btnUpgradeRecheckHealth) el.btnUpgradeRecheckHealth.classList.add("is-hidden");
  if (el.btnUpgradeReloadNow) el.btnUpgradeReloadNow.classList.add("is-hidden");
}

function stopUpgradeRestartPolling() {
  state.upgradeRestartToken += 1;
  state.upgradeRestartPolling = false;
  if (state.upgradeRestartTimer) {
    clearTimeout(state.upgradeRestartTimer);
    state.upgradeRestartTimer = null;
  }
  if (state.upgradeReloadTimer) {
    clearTimeout(state.upgradeReloadTimer);
    state.upgradeReloadTimer = null;
  }
}

function startUpgradeRestartPolling(result, actionLabel) {
  stopUpgradeRestartPolling();
  const token = state.upgradeRestartToken;
  state.upgradeRestartPolling = true;
  state.lastUpgradeContext = { result, actionLabel };
  syncUpgradeButtonStates();

  const fromVer = formatUpgradeVersion(result?.from_version);
  const toVer = formatUpgradeVersion(result?.to_version);
  const targetClean = stripVersionPrefix(result?.to_version);
  const fromClean = stripVersionPrefix(result?.from_version);
  const versionSummary = fromVer !== "--" || toVer !== "--" ? `（${fromVer} → ${toVer}）` : "";

  if (el.upgradeRestartBanner) {
    el.upgradeRestartBanner.classList.remove("is-hidden", "is-ready", "is-timeout");
    el.upgradeRestartBanner.classList.add("is-pending");
  }
  if (el.upgradeRestartSpinner) el.upgradeRestartSpinner.classList.remove("is-hidden");
  if (el.btnUpgradeRecheckHealth) el.btnUpgradeRecheckHealth.classList.add("is-hidden");
  if (el.btnUpgradeReloadNow) el.btnUpgradeReloadNow.classList.add("is-hidden");
  if (el.upgradeRestartText) {
    el.upgradeRestartText.textContent = `${actionLabel}已应用${versionSummary}，服务正在重启，正在等待 /api/health 恢复...`;
  }

  const startedAt = Date.now();
  let attempt = 0;
  let sawDisconnect = false;

  const scheduleNext = () => {
    if (token !== state.upgradeRestartToken) return;
    const elapsed = Date.now() - startedAt;
    if (elapsed >= UPGRADE_HEALTH_POLL_TIMEOUT_MS) {
      state.upgradeRestartPolling = false;
      if (el.upgradeRestartBanner) {
        el.upgradeRestartBanner.classList.remove("is-pending", "is-ready");
        el.upgradeRestartBanner.classList.add("is-timeout");
      }
      if (el.upgradeRestartSpinner) el.upgradeRestartSpinner.classList.add("is-hidden");
      if (el.btnUpgradeRecheckHealth) el.btnUpgradeRecheckHealth.classList.remove("is-hidden");
      if (el.upgradeRestartText) {
        el.upgradeRestartText.textContent = "等待服务恢复超时（60 秒），请检查服务端进程或容器状态后点击「重新检测」。";
      }
      syncUpgradeButtonStates();
      return;
    }

    state.upgradeRestartTimer = setTimeout(async () => {
      if (token !== state.upgradeRestartToken) return;
      attempt += 1;
      try {
        const res = await fetch("/api/health", {
          cache: "no-store",
          headers: { Accept: "application/json" }
        });
        let health = null;
        try {
          health = await res.json();
        } catch {
          health = null;
        }
        if (token !== state.upgradeRestartToken) return;

        const isHealthy = res.ok && (health?.ok === true || health?.status === "ok");
        if (!isHealthy) {
          sawDisconnect = true;
          scheduleNext();
          return;
        }

        const healthVerClean = stripVersionPrefix(health?.version);
        if (
          targetClean &&
          fromClean &&
          targetClean !== fromClean &&
          healthVerClean === fromClean &&
          !sawDisconnect &&
          attempt <= 2
        ) {
          scheduleNext();
          return;
        }

        state.upgradeRestartPolling = false;
        const recoveredVer = formatUpgradeVersion(health?.version || result?.to_version);
        if (el.upgradeRestartBanner) {
          el.upgradeRestartBanner.classList.remove("is-pending", "is-timeout");
          el.upgradeRestartBanner.classList.add("is-ready");
        }
        if (el.upgradeRestartSpinner) el.upgradeRestartSpinner.classList.add("is-hidden");
        if (el.btnUpgradeReloadNow) el.btnUpgradeReloadNow.classList.remove("is-hidden");
        if (el.upgradeRestartText) {
          el.upgradeRestartText.textContent = `服务已恢复运行（当前版本 ${recoveredVer}），正在刷新界面...`;
        }
        syncUpgradeButtonStates();
        showToast(`${actionLabel}成功，服务已恢复运行`);

        await Promise.all([
          loadUpgradeStatus().catch(() => {}),
          loadDashboard().catch(() => {})
        ]);

        if (token !== state.upgradeRestartToken) return;
        state.upgradeReloadTimer = setTimeout(() => {
          if (token === state.upgradeRestartToken) {
            window.location.reload();
          }
        }, 1500);
      } catch {
        sawDisconnect = true;
        scheduleNext();
      }
    }, UPGRADE_HEALTH_POLL_INTERVAL_MS);
  };

  scheduleNext();
}

async function handleUpgradeActionResult(result, actionLabel) {
  const fromVer = formatUpgradeVersion(result?.from_version);
  const toVer = formatUpgradeVersion(result?.to_version);
  const details = [];
  if (result?.backup_path) details.push("已完成数据库备份");
  if (result?.downloads_synced) details.push("已同步客户端下载包");
  const detailSuffix = details.length > 0 ? `（${details.join("，")}）` : "";

  if (result?.restarting) {
    startUpgradeRestartPolling(result, actionLabel);
    return;
  }

  if (el.upgradeRestartBanner) {
    el.upgradeRestartBanner.classList.remove("is-hidden", "is-pending", "is-timeout");
    el.upgradeRestartBanner.classList.add("is-ready");
  }
  if (el.upgradeRestartSpinner) el.upgradeRestartSpinner.classList.add("is-hidden");
  if (el.btnUpgradeRecheckHealth) el.btnUpgradeRecheckHealth.classList.add("is-hidden");
  if (el.btnUpgradeReloadNow) el.btnUpgradeReloadNow.classList.remove("is-hidden");
  if (el.upgradeRestartText) {
    el.upgradeRestartText.textContent =
      result?.message || `${actionLabel}完成：${fromVer} → ${toVer}${detailSuffix}`;
  }
  updateTopbarUpgradeIndicator(null);
  showToast(result?.message || `${actionLabel}完成`);
  await Promise.all([
    loadUpgradeStatus().catch(() => {}),
    loadDashboard().catch(() => {})
  ]);
}

async function loadUpgradeStatus() {
  setUpgradeError("");
  try {
    const data = await apiFetch("/api/admin/upgrade/status");
    renderUpgradeStatus(data?.status || data);
  } catch (err) {
    setUpgradeError(err.message || "获取系统升级状态失败");
    syncUpgradeButtonStates();
  }
}

async function openSystemUpgradeModal() {
  if (state.currentUser?.role !== "super_admin") {
    showToast("仅平台超管（super_admin）可执行系统升级");
    return;
  }
  closeModals();
  state.upgradeStatus = null;
  const cachedCheck = state.upgradeCheck;
  syncUpgradeButtonStates();
  setUpgradeError("");
  resetUpgradeRestartBanner();
  renderUpgradeCheckResult(cachedCheck);
  if (el.upgradeSourceUrl) el.upgradeSourceUrl.value = cachedCheck?.source_url || "";
  if (el.upgradeUploadFile) el.upgradeUploadFile.value = "";
  if (el.upgradeUploadSha256) el.upgradeUploadSha256.value = "";
  if (el.upgradeSyncDownloads) el.upgradeSyncDownloads.checked = true;
  if (el.upgradeBackupsList) {
    el.upgradeBackupsList.innerHTML = `<div class="upgrade-empty-text">正在加载备份列表...</div>`;
  }

  el.modalBackdrop.classList.remove("is-hidden");
  el.systemUpgradeModal.classList.remove("is-hidden");
  await loadUpgradeStatus();
  await handleUpgradeCheck({ silentError: true });
}

async function handleUpgradeCheck(options = {}) {
  const silentError = Boolean(options?.silentError);
  if (state.upgradeBusy || state.upgradeRestartPolling) return;
  setUpgradeError("");
  state.upgradeBusy = true;
  syncUpgradeButtonStates();
  const prevText = el.btnUpgradeCheck.textContent;
  el.btnUpgradeCheck.textContent = "检查中...";

  try {
    const source = el.upgradeSourceUrl?.value.trim() || "";
    const qs = source ? `?source=${encodeURIComponent(source)}` : "";
    const data = await apiFetch(`/api/admin/upgrade/check${qs}`);
    const check = data?.check || data;
    if (el.upgradeSourceUrl && !el.upgradeSourceUrl.value.trim() && check?.source_url) {
      el.upgradeSourceUrl.value = check.source_url;
    }
    renderUpgradeCheckResult(check);
  } catch (err) {
    if (silentError) {
      if (el.upgradeCheckResult && !state.upgradeCheck) {
        el.upgradeCheckResult.innerHTML = `<div class="upgrade-empty-text">在线检查暂不可用（${escapeHtml(err.message || "无法连接升级源")}），纯内网部署可直接使用下方「内网离线包升级」。</div>`;
        el.upgradeCheckResult.classList.remove("is-hidden");
      }
    } else {
      setUpgradeError(err.message || "检查更新失败");
    }
  } finally {
    el.btnUpgradeCheck.textContent = prevText;
    state.upgradeBusy = false;
    syncUpgradeButtonStates();
  }
}

async function handleUpgradeApply() {
  if (state.upgradeBusy || state.upgradeRestartPolling) return;
  setUpgradeError("");
  state.upgradeBusy = true;
  syncUpgradeButtonStates();
  const prevText = el.btnUpgradeApply.textContent;
  el.btnUpgradeApply.textContent = "升级中...";

  try {
    const sourceUrl = el.upgradeSourceUrl?.value.trim() || "";
    const syncDownloads = Boolean(el.upgradeSyncDownloads?.checked);
    const payload = { sync_downloads: syncDownloads };
    if (sourceUrl) {
      payload.source_url = sourceUrl;
    }
    const data = await apiFetch("/api/admin/upgrade/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    await handleUpgradeActionResult(data?.result || data, "在线升级");
  } catch (err) {
    setUpgradeError(err.message || "在线升级失败");
  } finally {
    el.btnUpgradeApply.textContent = prevText;
    state.upgradeBusy = false;
    syncUpgradeButtonStates();
  }
}

async function handleUpgradeUpload() {
  if (state.upgradeBusy || state.upgradeRestartPolling) return;
  setUpgradeError("");

  const file = el.upgradeUploadFile?.files?.[0];
  if (!file) {
    setUpgradeError("请先选择要上传的 .tar.gz 离线发布包");
    return;
  }
  if (file.size <= 0) {
    setUpgradeError("所选文件为空，请重新选择有效的 .tar.gz 升级包");
    return;
  }
  if (file.size > UPGRADE_MAX_UPLOAD_BYTES) {
    setUpgradeError(`离线包超过 64 MB 上限（当前 ${formatUpgradeBytes(file.size)}）`);
    return;
  }

  const expectedSha = el.upgradeUploadSha256?.value.trim() || "";
  if (expectedSha && !/^[a-fA-F0-9]{64}$/.test(expectedSha)) {
    setUpgradeError("SHA-256 校验值格式无效，请输入 64 位十六进制字符或留空");
    return;
  }

  state.upgradeBusy = true;
  syncUpgradeButtonStates();
  const prevText = el.btnUpgradeUpload.textContent;
  el.btnUpgradeUpload.textContent = "上传并升级中...";

  try {
    const syncDownloads = Boolean(el.upgradeSyncDownloads?.checked);
    const arrayBuffer = await file.arrayBuffer();
    const headers = {
      "Content-Type": "application/gzip"
    };
    if (expectedSha) {
      headers["X-Expected-SHA256"] = expectedSha;
    }
    const data = await apiFetch(`/api/admin/upgrade/upload?sync_downloads=${syncDownloads ? "1" : "0"}`, {
      method: "POST",
      headers,
      body: arrayBuffer
    });
    if (el.upgradeUploadFile) el.upgradeUploadFile.value = "";
    if (el.upgradeUploadSha256) el.upgradeUploadSha256.value = "";
    await handleUpgradeActionResult(data?.result || data, "离线升级");
  } catch (err) {
    setUpgradeError(err.message || "离线包上传升级失败");
  } finally {
    el.btnUpgradeUpload.textContent = prevText;
    state.upgradeBusy = false;
    syncUpgradeButtonStates();
  }
}

async function handleUpgradeRollback() {
  if (state.upgradeBusy || state.upgradeRestartPolling) return;
  setUpgradeError("");

  const targetVer = state.upgradeStatus?.previous_version || state.upgradeStatus?.last_upgrade?.from_version;
  const confirmMsg = targetVer
    ? `确定回滚到上一版本（${formatUpgradeVersion(targetVer)}）吗？回滚后服务端将重启以恢复旧版本。`
    : "确定回滚到上一版本吗？回滚后服务端将重启以恢复旧版本。";
  if (!window.confirm(confirmMsg)) return;

  state.upgradeBusy = true;
  syncUpgradeButtonStates();
  const prevText = el.btnUpgradeRollback.textContent;
  el.btnUpgradeRollback.textContent = "回滚中...";

  try {
    const data = await apiFetch("/api/admin/upgrade/rollback", {
      method: "POST"
    });
    await handleUpgradeActionResult(data?.result || data, "版本回滚");
  } catch (err) {
    setUpgradeError(err.message || "版本回滚失败");
  } finally {
    el.btnUpgradeRollback.textContent = prevText;
    state.upgradeBusy = false;
    syncUpgradeButtonStates();
  }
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

function generateStrongPassword(length = 8) {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const special = "!@#$%&*?";
  const all = upper + lower + digits + special;

  const randInt = (max) => {
    if (window.crypto && typeof window.crypto.getRandomValues === "function") {
      const buf = new Uint32Array(1);
      window.crypto.getRandomValues(buf);
      return buf[0] % max;
    }
    return Math.floor(Math.random() * max);
  };

  const chars = [
    upper[randInt(upper.length)],
    lower[randInt(lower.length)],
    digits[randInt(digits.length)],
    special[randInt(special.length)]
  ];
  while (chars.length < Math.max(8, length)) {
    chars.push(all[randInt(all.length)]);
  }
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randInt(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join("");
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

  const emailSameAsUsername =
    member.email && member.username && member.username.toLowerCase() === member.email.toLowerCase();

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
            ${emailSameAsUsername ? `<span>${escapeHtml(member.email)}</span>` : `<span>@${escapeHtml(member.username || "")}</span>${member.email ? `<span>${escapeHtml(member.email)}</span>` : ""}`}
            ${member.employee_id ? `<span>工号: ${escapeHtml(member.employee_id)}</span>` : ""}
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
    el.orgModalSubtitle.textContent = isEdit ? "调整成员邮箱、所属部门、RBAC 角色或重置密码" : "邮箱直接作为登录账号，员工工号由系统自动生成";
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

    const defaultPwd = isEdit ? "" : generateStrongPassword(8);
    const hasDistinctLegacyUsername =
      isEdit && u.username && (!u.email || u.username.toLowerCase() !== u.email.toLowerCase());

    el.orgModalFields.innerHTML = `
      <input type="hidden" id="org-field-ent-id" value="${escapeHtml(entId)}" />
      <div class="form-group">
        <label class="field-label" for="org-field-display-name">成员姓名</label>
        <input type="text" id="org-field-display-name" class="text-input" value="${escapeHtml(u.display_name || "")}" placeholder="例如：王芳" required />
      </div>
      <div class="form-group">
        <label class="field-label" for="org-field-email">登录邮箱</label>
        <input type="email" id="org-field-email" class="text-input" value="${escapeHtml(u.email || "")}" placeholder="例如：wangfang@geekcloud.cn" ${isEdit ? "" : "required"} />
        <p class="field-hint">${
          hasDistinctLegacyUsername
            ? `旧登录名：@${escapeHtml(u.username)}（支持邮箱或旧登录名登录）`
            : "邮箱将直接作为登录账号，员工工号由系统自动生成"
        }</p>
      </div>
      <div class="form-group">
        <label class="field-label" for="org-field-role">RBAC 角色</label>
        <select id="org-field-role" class="select-input">${roleOptions}</select>
      </div>
      <div class="form-group">
        <label class="field-label" for="org-field-user-dept">所属部门</label>
        <select id="org-field-user-dept" class="select-input">${deptOptions}</select>
      </div>
      ${isEdit ? `
        <div class="form-group">
          <label class="field-label" for="org-field-employee-id">员工工号（自动生成，可按需修改）</label>
          <input type="text" id="org-field-employee-id" class="text-input" value="${escapeHtml(u.employee_id || "")}" placeholder="例如：emp-003" />
        </div>
      ` : ""}
      <div class="form-group">
        <label class="field-label" for="org-field-password">${isEdit ? "重置密码（留空则不修改）" : "初始密码（8 位含大小写与符号）"}</label>
        <div class="password-gen-row">
          <input
            type="${isEdit ? "password" : "text"}"
            id="org-field-password"
            class="text-input"
            value="${escapeHtml(defaultPwd)}"
            placeholder="${isEdit ? "留空保持原密码，或点击右侧自动生成" : "至少 6 位"}"
            ${isEdit ? "" : "minlength=\"6\" required"}
          />
          <button type="button" id="btn-gen-org-password" class="btn btn-secondary btn-sm">自动生成</button>
          <button type="button" id="btn-copy-org-password" class="btn btn-ghost btn-sm">复制</button>
        </div>
      </div>
    `;

    const pwdInput = document.getElementById("org-field-password");
    const btnGenPwd = document.getElementById("btn-gen-org-password");
    const btnCopyPwd = document.getElementById("btn-copy-org-password");
    if (btnGenPwd && pwdInput) {
      btnGenPwd.addEventListener("click", () => {
        pwdInput.type = "text";
        pwdInput.value = generateStrongPassword(8);
        pwdInput.focus();
        pwdInput.select();
      });
    }
    if (btnCopyPwd && pwdInput) {
      btnCopyPwd.addEventListener("click", () => {
        if (!pwdInput.value) {
          showToast("当前密码框为空");
          return;
        }
        copyText(pwdInput.value, "已复制密码");
      });
    }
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
      const empIdEl = document.getElementById("org-field-employee-id");
      const employeeId = empIdEl ? empIdEl.value.trim() : "";
      const email = document.getElementById("org-field-email").value.trim();
      const password = document.getElementById("org-field-password").value;

      if (cfg.mode === "create-user") {
        const res = await apiFetch("/api/v1/org/users", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            username: email.toLowerCase(),
            password,
            display_name: displayName,
            role,
            enterprise_id: enterpriseId,
            department_id: departmentId,
            email
          })
        });
        const empSuffix = res?.user?.employee_id ? `（工号 ${res.user.employee_id}）` : "";
        showToast(`已创建成员「${displayName}」${empSuffix}`);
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
    const empParams = withOverviewFilterQuery(new URLSearchParams({ days: String(state.days) }));

    const [health, overview, employeesRes] = await Promise.all([
      apiFetch("/api/health"),
      apiFetch(`/api/v1/dashboard/overview?${overviewParams.toString()}`),
      apiFetch(`/api/v1/employees?${empParams.toString()}`),
      state.enterprises.length === 0 ? loadEnterprisesList() : Promise.resolve(),
      loadOverviewOrgTrees()
    ]);

    state.authRequired = Boolean(health?.admin_auth_required ?? health?.auth_required);
    el.btnAuth.classList.toggle("is-hidden", !state.authRequired || state.authMethod === "session");
    setHealthStatus("status-ok", `在线 · 库内 ${formatInt(health?.db_events)} 条`);

    state.overview = overview;
    state.employees = employeesRes?.employees || [];

    const totalEventsInWindow = num(overview?.summary?.total_events);
    const dbEvents = num(health?.db_events);

    if (dbEvents === 0 || totalEventsInWindow === 0) {
      el.emptyOnboarding.classList.remove("is-hidden");
      if (dbEvents === 0) {
        el.onboardingTitle.textContent = "团队空间暂无协作归档记录";
        el.onboardingDesc.textContent =
          "系统已就绪。请前往「客户端下载」安装 AgentFlow 客户端完成浏览器一键登录并按项目开启协作归档：";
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

    renderKpis(overview);
    renderTrendChart(overview?.daily_trend);
    renderAgentChart(overview?.by_agent);
    renderModelChart(overview?.by_model);
    updateDepartmentOptions(state.employees, overview?.available_departments || employeesRes?.departments);
    renderOrgFilterPopover();
    updateModelOptions(overview?.available_models || overview?.by_model);
    updateOverviewFilterResetButton();
    renderEmployees(state.employees);

    el.lastUpdated.textContent = `上次更新：${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;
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
  const urlParams = new URLSearchParams(window.location.search);
  const pathMatch = window.location.pathname.match(/^\/s\/([^/]+)$/);
  const pathShareToken = pathMatch ? decodeURIComponent(pathMatch[1]) : "";
  const publicShareToken = (urlParams.get("public_share") || pathShareToken || "").trim();
  if (publicShareToken) {
    state.publicShareToken = publicShareToken;
    await showPublicSharePage(publicShareToken);
    return;
  }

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
    } else if (window.location.hash === "#release-notes") {
      await openReleaseNotesModal();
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
  initLandingInteractions();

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
      state.activeView = "overview";
      state.enterprises = [];
      state.orgTreeData = null;

      closeModals();
      showDashboardShell();
      await loadDashboard();
      if (state.pendingCliAuth) {
        await openCliAuthModal();
        if (state.pendingCliAuth && !el.btnCliApprove.disabled) {
          await handleCliApprove();
        }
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

  if (el.btnOverviewDownloadClient) {
    el.btnOverviewDownloadClient.addEventListener("click", () => switchView("guide"));
  }

  el.enterpriseSwitcher.addEventListener("change", () => {
    state.selectedEnterpriseId = el.enterpriseSwitcher.value;
    state.department = "";
    state.departmentId = "";
    state.employeeId = "";
    state.orgFilterLabel = "";
    state.orgFilterTrees = [];
    state.model = "";
    syncOrgFilterTriggerLabel();
    updateOverviewFilterResetButton();
    if (state.activeView === "org") {
      loadOrgView();
    } else if (state.activeView === "guide") {
      renderGuideView();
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
    el.btnAccountMenu.setAttribute("aria-expanded", "false");
    openPasswordModal();
  });

  if (el.btnSystemUpgrade) {
    el.btnSystemUpgrade.addEventListener("click", () => {
      el.accountDropdown.classList.add("is-hidden");
      el.btnAccountMenu.setAttribute("aria-expanded", "false");
      openSystemUpgradeModal();
    });
  }

  if (el.btnTopbarUpgrade) {
    el.btnTopbarUpgrade.addEventListener("click", openSystemUpgradeModal);
  }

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
    state.upgradeAutoChecked = false;
    state.upgradeCheck = null;
    updateTopbarUpgradeIndicator(null);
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

  // 抽屉与弹窗
  el.btnDrawerClose.addEventListener("click", closeDrawer);
  el.drawerBackdrop.addEventListener("click", closeDrawer);

  el.btnAuthClose.addEventListener("click", closeModals);
  el.btnPasswordClose.addEventListener("click", closeModals);
  el.btnPasswordCancel.addEventListener("click", closeModals);
  el.btnOrgModalClose.addEventListener("click", closeModals);
  el.btnOrgModalCancel.addEventListener("click", closeModals);
  if (el.btnSystemUpgradeClose) {
    el.btnSystemUpgradeClose.addEventListener("click", closeModals);
  }
  if (el.btnUpgradeRefreshStatus) {
    el.btnUpgradeRefreshStatus.addEventListener("click", loadUpgradeStatus);
  }
  if (el.btnUpgradeCheck) {
    el.btnUpgradeCheck.addEventListener("click", () => handleUpgradeCheck());
  }
  if (el.btnUpgradeApply) {
    el.btnUpgradeApply.addEventListener("click", handleUpgradeApply);
  }
  if (el.btnUpgradeUpload) {
    el.btnUpgradeUpload.addEventListener("click", handleUpgradeUpload);
  }
  if (el.btnUpgradeRollback) {
    el.btnUpgradeRollback.addEventListener("click", handleUpgradeRollback);
  }
  if (el.btnUpgradeRecheckHealth) {
    el.btnUpgradeRecheckHealth.addEventListener("click", () => {
      const ctx = state.lastUpgradeContext || { result: { restarting: true }, actionLabel: "系统升级" };
      startUpgradeRestartPolling(ctx.result, ctx.actionLabel);
    });
  }
  if (el.btnUpgradeReloadNow) {
    el.btnUpgradeReloadNow.addEventListener("click", () => window.location.reload());
  }
  el.modalBackdrop.addEventListener("click", closeModals);

  el.orgModalForm.addEventListener("submit", handleOrgModalSubmit);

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

  el.authForm.addEventListener("submit", (e) => {
    e.preventDefault();
    state.adminApiKey = el.authKeyInput.value.trim();
    if (state.adminApiKey) {
      localStorage.setItem(STORAGE_AUTH_KEY, state.adminApiKey);
    } else {
      localStorage.removeItem(STORAGE_AUTH_KEY);
    }
    closeModals();
    loadDashboard();
  });

  el.btnAuthClear.addEventListener("click", () => {
    el.authKeyInput.value = "";
    state.adminApiKey = "";
    localStorage.removeItem(STORAGE_AUTH_KEY);
    closeModals();
    loadDashboard();
  });

  const dismissCliAuth = () => {
    state.pendingCliAuth = null;
    clearCliAuthQuery();
    closeModals();
  };
  el.btnCliApprove.addEventListener("click", handleCliApprove);
  el.btnCliCopyExchange?.addEventListener("click", () => {
    const code = (state.lastCliExchangeCode || el.cliExchangeCodeValue?.textContent || "").trim();
    if (code && code !== "--") {
      copyText(code, "已复制授权码");
    }
  });
  el.btnCliOpenApp?.addEventListener("click", () => {
    if (state.lastCliDeeplinkUrl) {
      launchAgentFlowDeeplink(state.lastCliDeeplinkUrl);
    }
  });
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
