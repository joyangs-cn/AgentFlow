import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { generateSessionToken, hashPassword, hashSessionToken, verifyPassword } from './auth.js';
import { estimateCostUsd } from './config.js';
import { getCurrentLang, tr } from './i18n.js';
import {
  VALID_ROLES,
  buildScopeClause,
  buildScopedOrgTree,
  collectSubtreeDepartments,
  enrichUserRecord,
  normalizeRole,
  resolveUserScope as resolveScopeFromDb
} from './rbac.js';

export const SHARE_STAGES = {
  product: { key: 'product', label: '产品规划', label_en: 'Product Planning', next: 'design' },
  design: { key: 'design', label: '设计出图', label_en: 'UI/UX Design', next: 'dev' },
  dev: { key: 'dev', label: '开发实现', label_en: 'Implementation', next: 'qa' },
  qa: { key: 'qa', label: '测试验收', label_en: 'QA & Acceptance', next: 'ops' },
  ops: { key: 'ops', label: '发布运维', label_en: 'Release & Ops', next: 'general' },
  general: { key: 'general', label: '通用协作', label_en: 'General Collaboration', next: 'general' }
};

export const DEMO_SANDBOX_ENTERPRISE_ID = 'ent-demo-sandbox';
export const DEMO_SANDBOX_ENTERPRISE_SLUG = 'demo-sandbox';
export const DEMO_SANDBOX_DEPT_ID = 'dept-demo-sandbox';
export const DEMO_BOT_USERNAME = 'demo_bot';
export const DEMO_BOT_EMPLOYEE_ID = 'demo-bot';

export function getShareStageLabel(stageKey, lang = getCurrentLang()) {
  const meta = SHARE_STAGES[stageKey] || SHARE_STAGES.general;
  return lang === 'en' && meta.label_en ? meta.label_en : meta.label;
}

function normalizeShareStage(raw) {
  const key = String(raw || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(SHARE_STAGES, key) ? key : 'general';
}

const BASE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS events (
  event_uid TEXT PRIMARY KEY NOT NULL,
  agent_type TEXT NOT NULL,
  hook_event TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  turn_id TEXT NOT NULL DEFAULT '',
  timestamp TEXT NOT NULL,
  enterprise_id TEXT NOT NULL DEFAULT 'ent-default',
  department_id TEXT NOT NULL DEFAULT '',
  employee_id TEXT NOT NULL DEFAULT '',
  employee_name TEXT NOT NULL DEFAULT '',
  employee_email TEXT NOT NULL DEFAULT '',
  department TEXT NOT NULL DEFAULT '',
  project_key TEXT NOT NULL DEFAULT '',
  project_name TEXT NOT NULL DEFAULT '',
  workspace_path TEXT NOT NULL DEFAULT '',
  git_repo TEXT NOT NULL DEFAULT '',
  git_branch TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  response_summary TEXT NOT NULL DEFAULT '',
  work_summary TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  tools_used_json TEXT NOT NULL DEFAULT '[]',
  files_touched_json TEXT NOT NULL DEFAULT '[]',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ok',
  raw_meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_timestamp ON events(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_events_ts_proj ON events(timestamp, project_key);
CREATE INDEX IF NOT EXISTS idx_events_project_ts ON events(project_key, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_events_employee_ts ON events(employee_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_events_agent_ts ON events(agent_type, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id);
CREATE INDEX IF NOT EXISTS idx_events_department ON events(department);

CREATE TABLE IF NOT EXISTS enterprises (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  ingest_key TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS departments (
  id TEXT PRIMARY KEY,
  enterprise_id TEXT NOT NULL,
  parent_id TEXT DEFAULT NULL,
  name TEXT NOT NULL,
  code TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_departments_ent_parent ON departments(enterprise_id, parent_id);

CREATE TABLE IF NOT EXISTS admin_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '管理员',
  role TEXT NOT NULL DEFAULT 'super_admin',
  enterprise_id TEXT DEFAULT NULL,
  department_id TEXT DEFAULT NULL,
  employee_id TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  api_token_hash TEXT DEFAULT NULL,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  user_id INTEGER NOT NULL,
  username TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'super_admin',
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires ON admin_sessions(expires_at);

CREATE TABLE IF NOT EXISTS user_api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  label TEXT NOT NULL DEFAULT 'cli',
  created_at TEXT NOT NULL,
  last_used_at TEXT DEFAULT NULL
);

CREATE INDEX IF NOT EXISTS idx_user_api_keys_user ON user_api_keys(user_id);

CREATE TABLE IF NOT EXISTS cli_auth_requests (
  request_id TEXT PRIMARY KEY NOT NULL,
  poll_secret_hash TEXT NOT NULL,
  user_code TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  approved_payload_json TEXT DEFAULT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cli_auth_requests_expires ON cli_auth_requests(expires_at);
`;

const POST_MIGRATION_INDEX_SQL = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_users_api_token_hash ON admin_users(api_token_hash);
CREATE INDEX IF NOT EXISTS idx_admin_users_ent_dept ON admin_users(enterprise_id, department_id);
CREATE INDEX IF NOT EXISTS idx_admin_users_email_lower ON admin_users(lower(email));
CREATE INDEX IF NOT EXISTS idx_events_ent_ts ON events(enterprise_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_events_ent_proj_ts ON events(enterprise_id, project_key, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_events_ent_dept_ts ON events(enterprise_id, department_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_events_ent_emp_ts ON events(enterprise_id, employee_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_cli_auth_requests_exchange ON cli_auth_requests(exchange_code_hash);

CREATE TABLE IF NOT EXISTS project_aliases (
  enterprise_id TEXT NOT NULL DEFAULT 'ent-default',
  project_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (enterprise_id, project_key)
);

CREATE TABLE IF NOT EXISTS session_shares (
  id TEXT PRIMARY KEY NOT NULL,
  enterprise_id TEXT NOT NULL DEFAULT 'ent-default',
  session_id TEXT NOT NULL,
  project_key TEXT NOT NULL DEFAULT '',
  project_name TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'general',
  handoff_note TEXT NOT NULL DEFAULT '',
  parent_share_id TEXT DEFAULT NULL,
  root_share_id TEXT DEFAULT NULL,
  shared_by_user_id INTEGER DEFAULT NULL,
  shared_by_username TEXT NOT NULL DEFAULT '',
  shared_by_name TEXT NOT NULL DEFAULT '',
  shared_by_department TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_session_shares_ent_ts ON session_shares(enterprise_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_session_shares_ent_sess ON session_shares(enterprise_id, session_id);
CREATE INDEX IF NOT EXISTS idx_session_shares_sharer ON session_shares(shared_by_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_session_shares_root ON session_shares(root_share_id, created_at ASC);

CREATE TABLE IF NOT EXISTS session_share_targets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  share_id TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_name TEXT NOT NULL DEFAULT '',
  target_sublabel TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(share_id, target_type, target_id)
);

CREATE INDEX IF NOT EXISTS idx_share_targets_share ON session_share_targets(share_id);
CREATE INDEX IF NOT EXISTS idx_share_targets_lookup ON session_share_targets(target_type, target_id);

CREATE TABLE IF NOT EXISTS session_share_receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  share_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'viewed',
  memory_note TEXT NOT NULL DEFAULT '',
  linked_session_id TEXT NOT NULL DEFAULT '',
  view_count INTEGER NOT NULL DEFAULT 1,
  first_viewed_at TEXT NOT NULL,
  last_viewed_at TEXT NOT NULL,
  acknowledged_at TEXT DEFAULT NULL,
  UNIQUE(share_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_share_receipts_share ON session_share_receipts(share_id);
CREATE INDEX IF NOT EXISTS idx_share_receipts_user ON session_share_receipts(user_id, last_viewed_at DESC);

CREATE TABLE IF NOT EXISTS session_share_links (
  id TEXT PRIMARY KEY,
  token TEXT UNIQUE NOT NULL,
  enterprise_id TEXT NOT NULL DEFAULT 'ent-default',
  session_id TEXT NOT NULL,
  project_key TEXT NOT NULL DEFAULT '',
  project_name TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by_user_id INTEGER DEFAULT NULL,
  created_by_username TEXT NOT NULL DEFAULT '',
  created_by_name TEXT NOT NULL DEFAULT '',
  expires_at TEXT DEFAULT NULL,
  view_count INTEGER NOT NULL DEFAULT 0,
  last_viewed_at TEXT DEFAULT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_share_links_ent_sess ON session_share_links(enterprise_id, session_id);
CREATE INDEX IF NOT EXISTS idx_share_links_creator ON session_share_links(created_by_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS session_share_artifacts (
  id TEXT PRIMARY KEY,
  enterprise_id TEXT NOT NULL DEFAULT 'ent-default',
  share_id TEXT DEFAULT NULL,
  root_share_id TEXT DEFAULT NULL,
  link_id TEXT DEFAULT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'general',
  round_number INTEGER NOT NULL DEFAULT 1,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  file_size INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL DEFAULT '',
  storage_rel_path TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  uploaded_by_user_id INTEGER DEFAULT NULL,
  uploaded_by_username TEXT NOT NULL DEFAULT '',
  uploaded_by_name TEXT NOT NULL DEFAULT '',
  uploaded_by_department TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_share_artifacts_share ON session_share_artifacts(share_id, status);
CREATE INDEX IF NOT EXISTS idx_share_artifacts_root ON session_share_artifacts(root_share_id, status);
CREATE INDEX IF NOT EXISTS idx_share_artifacts_link ON session_share_artifacts(link_id, status);

CREATE TABLE IF NOT EXISTS employee_id_sequences (
  enterprise_id TEXT PRIMARY KEY NOT NULL,
  last_num INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_notes (
  id TEXT PRIMARY KEY NOT NULL,
  enterprise_id TEXT NOT NULL DEFAULT 'ent-default',
  department_id TEXT NOT NULL DEFAULT '',
  project_key TEXT NOT NULL DEFAULT '',
  project_name TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'note',
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  source_session_id TEXT NOT NULL DEFAULT '',
  source_share_id TEXT NOT NULL DEFAULT '',
  source_agent_type TEXT NOT NULL DEFAULT '',
  author_user_id INTEGER DEFAULT NULL,
  author_name TEXT NOT NULL DEFAULT '',
  author_department TEXT NOT NULL DEFAULT '',
  visibility TEXT NOT NULL DEFAULT 'enterprise',
  is_pinned INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_knowledge_ent_status ON knowledge_notes(enterprise_id, status, is_pinned DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_knowledge_project ON knowledge_notes(enterprise_id, project_key, status);
CREATE INDEX IF NOT EXISTS idx_knowledge_category ON knowledge_notes(enterprise_id, category, status);
`;

const USER_SELECT_SQL = `
SELECT
  u.id,
  u.username,
  u.display_name,
  u.role,
  u.enterprise_id,
  u.department_id,
  u.employee_id,
  u.email,
  u.must_change_password,
  u.created_at,
  u.updated_at,
  e.name AS enterprise_name,
  e.slug AS enterprise_slug,
  d.name AS department_name
FROM admin_users u
LEFT JOIN enterprises e ON e.id = u.enterprise_id
LEFT JOIN departments d ON d.id = u.department_id
`;

function generateIngestKey() {
  return `mr_ing_${crypto.randomBytes(18).toString('hex')}`;
}

function generatePersonalApiToken() {
  return `mr_pat_${crypto.randomBytes(24).toString('base64url')}`;
}

function safeEqualString(aStr, bStr) {
  const a = Buffer.from(String(aStr ?? ''));
  const b = Buffer.from(String(bStr ?? ''));
  if (a.length === 0 || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function toNonNegInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    return 0;
  }
  return Math.floor(n);
}

function roundUsd(value) {
  const n = Number(value) || 0;
  return Math.round(n * 1_000_000) / 1_000_000;
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw) {
    return fallback;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function normalizeTimestamp(raw) {
  if (raw) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) {
      return d.toISOString();
    }
  }
  return new Date().toISOString();
}

function normalizeStringArray(val) {
  if (!Array.isArray(val)) {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of val) {
    const s = String(item ?? '').trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function deriveWorkSummary(workSummary, prompt, responseSummary) {
  const explicit = String(workSummary ?? '').trim();
  if (explicit) {
    return explicit.slice(0, 160);
  }
  const source = String(responseSummary || prompt || '').replace(/\s+/g, ' ').trim();
  if (!source) {
    return '';
  }
  return source.length > 160 ? `${source.slice(0, 157)}...` : source;
}

function formatTitleSnippet(text, maxLen = 64) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    return '';
  }
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

/**
 * Derive a concise display title for a session from its rows (ordered newest-first).
 */
function deriveSessionTitle(rows, sessionId = '') {
  const list = Array.isArray(rows) ? rows : [];
  for (const r of list) {
    const meta = safeJsonParse(r.raw_meta_json ?? r.raw_meta, {});
    const title = formatTitleSnippet(meta?.conversation_title);
    if (title) {
      return title;
    }
  }
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const promptTitle = formatTitleSnippet(list[i]?.prompt);
    if (promptTitle) {
      return promptTitle;
    }
  }
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const summaryTitle = formatTitleSnippet(deriveWorkSummary(list[i]?.work_summary, '', list[i]?.response_summary));
    if (summaryTitle) {
      return summaryTitle;
    }
  }
  const sid = String(sessionId || '').trim();
  return sid ? tr(`会话 ${sid.slice(0, 8)}`, `Session ${sid.slice(0, 8)}`) : tr('未命名会话', 'Untitled Session');
}

function resolveEffectiveSessionId(sessionId, parentMap) {
  let cur = String(sessionId || '').trim();
  if (!cur || !parentMap || parentMap.size === 0) {
    return cur;
  }
  const seen = new Set([cur]);
  for (let hop = 0; hop < 8; hop += 1) {
    const parent = parentMap.get(cur);
    if (!parent || seen.has(parent)) {
      break;
    }
    seen.add(parent);
    cur = parent;
  }
  return cur;
}

/**
 * Derive a readable label for a temporary (`general`) session from its prompt or ID.
 */
function deriveTempSessionLabel(workSummary, prompt, responseSummary, sessionId, eventUid) {
  const candidates = [prompt, workSummary, responseSummary];
  for (const cand of candidates) {
    const cleaned = String(cand || '').replace(/\s+/g, ' ').trim();
    if (cleaned) {
      const snippet = cleaned.length > 28 ? `${cleaned.slice(0, 28)}...` : cleaned;
      return `临时会话 · ${snippet}`;
    }
  }
  const shortId = String(sessionId || eventUid || '').trim().slice(0, 8);
  return shortId ? `临时会话 (${shortId})` : '临时会话';
}

/**
 * Split `general` temporary sessions by session_id (or event_uid) so they never merge together.
 */
function resolveGeneralProject({
  projectKey,
  projectName,
  sessionId,
  eventUid,
  workSummary,
  prompt,
  responseSummary
}) {
  const rawKey = String(projectKey || '').trim();
  const rawName = String(projectName || '').trim();
  if (rawKey.toLowerCase() !== 'general') {
    return {
      projectKey: rawKey || 'general',
      projectName: rawName || rawKey || 'general'
    };
  }

  const safeSessionId = String(sessionId || '').trim().replace(/\//g, '_');
  const nextKey = safeSessionId ? `general:${safeSessionId}` : `general:event:${eventUid}`;
  const hasCustomName = rawName && rawName.toLowerCase() !== 'general';
  const nextName = hasCustomName
    ? rawName
    : deriveTempSessionLabel(workSummary, prompt, responseSummary, safeSessionId, eventUid);
  return { projectKey: nextKey, projectName: nextName };
}

function isGenericCliProjectName(name) {
  return /^cli\s+project$/i.test(String(name || '').trim());
}

function fallbackProjectNameFromContext(projectKey, workspacePath) {
  const wsParts = String(workspacePath || '')
    .trim()
    .split(/[\\/]/)
    .filter(Boolean);
  if (wsParts.length > 0) {
    return wsParts[wsParts.length - 1];
  }
  const pk = String(projectKey || '').trim();
  if (!pk || pk.toLowerCase() === 'general' || pk.toLowerCase().startsWith('general:')) {
    return '';
  }
  const keyParts = pk.split(/[\\/]/).filter(Boolean);
  return keyParts.length > 0 ? keyParts[keyParts.length - 1] : pk;
}

function normalizeEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('Each event must be a JSON object');
  }

  const employee = raw.employee && typeof raw.employee === 'object' ? raw.employee : {};
  const project = raw.project && typeof raw.project === 'object' ? raw.project : {};
  const tokens = raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : {};

  const agentType = String(raw.agent_type ?? raw.agent ?? 'unknown').trim() || 'unknown';
  const hookEvent = String(raw.hook_event ?? raw.event ?? 'turn_complete').trim() || 'turn_complete';
  const sessionId = String(raw.session_id ?? '').trim();
  const turnId = String(raw.turn_id ?? '').trim();
  const timestamp = normalizeTimestamp(raw.timestamp);

  const enterpriseHint = String(raw.enterprise_id ?? raw.org_id ?? employee.enterprise_id ?? '').trim();
  const orgSlugHint = String(raw.org_slug ?? raw.org ?? employee.org_slug ?? employee.org ?? '').trim();
  const departmentIdHint = String(raw.department_id ?? employee.department_id ?? '').trim();

  const employeeId = String(employee.id ?? raw.employee_id ?? 'unknown').trim() || 'unknown';
  const employeeName = String(employee.name ?? raw.employee_name ?? employeeId).trim() || employeeId;
  const employeeEmail = String(employee.email ?? raw.employee_email ?? '').trim();
  const rawDeptName = String(employee.department ?? raw.department ?? '').trim();
  const department = rawDeptName || '未分组';

  const rawProjectKey = String(project.key ?? raw.project_key ?? 'general').trim() || 'general';
  const workspacePath = String(project.workspace_path ?? raw.workspace_path ?? '').trim();
  const inputProjectName = String(project.name ?? raw.project_name ?? '').trim();
  const wasGenericCliProjectName = isGenericCliProjectName(inputProjectName);
  const rawProjectName = wasGenericCliProjectName
    ? fallbackProjectNameFromContext(rawProjectKey, workspacePath) || rawProjectKey
    : inputProjectName || rawProjectKey;
  const gitRepo = String(project.git_repo ?? raw.git_repo ?? '').trim();
  const gitBranch = String(project.git_branch ?? raw.git_branch ?? '').trim();

  const model = String(raw.model ?? 'unknown').trim() || 'unknown';
  const prompt = String(raw.prompt ?? '').slice(0, 8000);
  const responseSummary = String(raw.response_summary ?? '').slice(0, 8000);
  const workSummary = deriveWorkSummary(raw.work_summary, prompt, responseSummary);

  let eventUid = String(raw.event_uid ?? '').trim();
  if (!eventUid) {
    eventUid = crypto.randomUUID();
  }

  const { projectKey, projectName } = resolveGeneralProject({
    projectKey: rawProjectKey,
    projectName: rawProjectName,
    sessionId,
    eventUid,
    workSummary,
    prompt,
    responseSummary
  });

  const inputTokens = toNonNegInt(tokens.input_tokens ?? raw.input_tokens);
  const outputTokens = toNonNegInt(tokens.output_tokens ?? raw.output_tokens);
  const cacheReadTokens = toNonNegInt(tokens.cache_read_tokens ?? raw.cache_read_tokens);
  const cacheCreationTokens = toNonNegInt(tokens.cache_creation_tokens ?? raw.cache_creation_tokens);
  const reasoningTokens = toNonNegInt(tokens.reasoning_tokens ?? raw.reasoning_tokens);
  const providedTotal = toNonNegInt(tokens.total_tokens ?? raw.total_tokens);
  const computedSum = inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens + reasoningTokens;
  const totalTokens = providedTotal > 0 ? providedTotal : computedSum;

  const explicitCost = raw.estimated_cost_usd;
  const estimatedCostUsd =
    explicitCost !== undefined && explicitCost !== null && Number.isFinite(Number(explicitCost)) && Number(explicitCost) >= 0
      ? roundUsd(Number(explicitCost))
      : estimateCostUsd(model, {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cache_read_tokens: cacheReadTokens,
          cache_creation_tokens: cacheCreationTokens,
          reasoning_tokens: reasoningTokens
        });

  const toolsUsed = normalizeStringArray(raw.tools_used ?? safeJsonParse(raw.tools_used_json, []));
  const filesTouched = normalizeStringArray(raw.files_touched ?? safeJsonParse(raw.files_touched_json, []));
  const durationMs = toNonNegInt(raw.duration_ms);
  const status = String(raw.status ?? 'ok').trim() || 'ok';
  const rawMeta =
    raw.raw_meta && typeof raw.raw_meta === 'object'
      ? raw.raw_meta
      : safeJsonParse(raw.raw_meta_json, {});

  return {
    event_uid: eventUid,
    agent_type: agentType,
    hook_event: hookEvent,
    session_id: sessionId,
    turn_id: turnId,
    timestamp,
    enterprise_id: enterpriseHint || 'ent-default',
    department_id: departmentIdHint,
    employee_id: employeeId,
    employee_name: employeeName,
    employee_email: employeeEmail,
    department,
    project_key: projectKey,
    project_name: projectName,
    workspace_path: workspacePath,
    git_repo: gitRepo,
    git_branch: gitBranch,
    model,
    prompt,
    response_summary: responseSummary,
    work_summary: workSummary,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_creation_tokens: cacheCreationTokens,
    reasoning_tokens: reasoningTokens,
    total_tokens: totalTokens,
    estimated_cost_usd: estimatedCostUsd,
    tools_used_json: JSON.stringify(toolsUsed),
    files_touched_json: JSON.stringify(filesTouched),
    duration_ms: durationMs,
    status,
    raw_meta_json: JSON.stringify(rawMeta || {}),
    created_at: new Date().toISOString(),
    _enterpriseHint: enterpriseHint,
    _orgSlugHint: orgSlugHint,
    _hasExplicitDeptName: Boolean(rawDeptName),
    _wasGenericCliProjectName: wasGenericCliProjectName
  };
}

function deserializeEventRow(row) {
  return {
    event_uid: row.event_uid,
    agent_type: row.agent_type,
    hook_event: row.hook_event,
    session_id: row.session_id,
    turn_id: row.turn_id,
    timestamp: row.timestamp,
    enterprise_id: row.enterprise_id || 'ent-default',
    department_id: row.department_id || '',
    employee_id: row.employee_id,
    employee_name: row.employee_name,
    employee_email: row.employee_email,
    department: row.department,
    project_key: row.project_key,
    project_name: row.project_name,
    workspace_path: row.workspace_path,
    git_repo: row.git_repo,
    git_branch: row.git_branch,
    model: row.model,
    prompt: row.prompt,
    response_summary: row.response_summary,
    work_summary: row.work_summary,
    input_tokens: row.input_tokens,
    output_tokens: row.output_tokens,
    cache_read_tokens: row.cache_read_tokens,
    cache_creation_tokens: row.cache_creation_tokens,
    reasoning_tokens: row.reasoning_tokens,
    total_tokens: row.total_tokens,
    estimated_cost_usd: roundUsd(row.estimated_cost_usd),
    tools_used: safeJsonParse(row.tools_used_json, []),
    files_touched: safeJsonParse(row.files_touched_json, []),
    duration_ms: row.duration_ms,
    status: row.status,
    raw_meta: safeJsonParse(row.raw_meta_json, {}),
    created_at: row.created_at
  };
}

function getWindowCutoff(days) {
  const safeDays = clampInt(days, 7, 1, 365);
  const cutoffIso = new Date(Date.now() - safeDays * 86_400_000).toISOString();
  return { days: safeDays, cutoffIso };
}

function buildDateSkeleton(days) {
  const map = new Map();
  const now = new Date();
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(todayUtc.getTime() - i * 86_400_000);
    const key = d.toISOString().slice(0, 10);
    map.set(key, {
      date: key,
      total_events: 0,
      total_tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      reasoning_tokens: 0,
      estimated_cost_usd: 0,
      active_employees: 0
    });
  }
  return map;
}

function parseYmdDate(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const utcMs = Date.UTC(year, month - 1, day);
  const d = new Date(utcMs);
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return { str: s, year, month, day, utcMs };
}

function resolveDateWindow({ days = 7, startDate = '', endDate = '', tzOffsetMin = 0 } = {}) {
  let startParsed = parseYmdDate(startDate);
  let endParsed = parseYmdDate(endDate);

  if (startParsed || endParsed) {
    if (!startParsed) startParsed = endParsed;
    if (!endParsed) endParsed = startParsed;
    if (startParsed.utcMs > endParsed.utcMs) {
      const tmp = startParsed;
      startParsed = endParsed;
      endParsed = tmp;
    }

    // Clamp maximum range to 366 days
    const maxSpanMs = 365 * 86_400_000;
    if (endParsed.utcMs - startParsed.utcMs > maxSpanMs) {
      const clampedStart = new Date(endParsed.utcMs - maxSpanMs);
      startParsed = {
        str: clampedStart.toISOString().slice(0, 10),
        year: clampedStart.getUTCFullYear(),
        month: clampedStart.getUTCMonth() + 1,
        day: clampedStart.getUTCDate(),
        utcMs: clampedStart.getTime()
      };
    }

    const safeOffset = clampInt(tzOffsetMin, 0, -840, 840);
    const startIso = new Date(
      Date.UTC(startParsed.year, startParsed.month - 1, startParsed.day, 0, 0, 0, 0) +
        safeOffset * 60_000
    ).toISOString();
    const endIso = new Date(
      Date.UTC(endParsed.year, endParsed.month - 1, endParsed.day, 23, 59, 59, 999) +
        safeOffset * 60_000
    ).toISOString();

    const shiftMin = -safeOffset;
    const dateExpr =
      shiftMin !== 0
        ? `date(timestamp, '${shiftMin >= 0 ? '+' : ''}${shiftMin} minutes')`
        : 'substr(timestamp, 1, 10)';

    const spanDays = Math.round((endParsed.utcMs - startParsed.utcMs) / 86_400_000) + 1;
    const buildSkeleton = () => {
      const map = new Map();
      for (let i = 0; i < spanDays; i += 1) {
        const key = new Date(startParsed.utcMs + i * 86_400_000).toISOString().slice(0, 10);
        map.set(key, {
          date: key,
          total_events: 0,
          total_tokens: 0,
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          reasoning_tokens: 0,
          estimated_cost_usd: 0,
          active_employees: 0
        });
      }
      return map;
    };

    return {
      mode: 'range',
      startDate: startParsed.str,
      endDate: endParsed.str,
      days: spanDays,
      startIso,
      endIso,
      dateExpr,
      buildSkeleton
    };
  }

  const { days: safeDays, cutoffIso } = getWindowCutoff(days);
  return {
    mode: 'days',
    startDate: '',
    endDate: '',
    days: safeDays,
    startIso: cutoffIso,
    endIso: '',
    dateExpr: 'substr(timestamp, 1, 10)',
    buildSkeleton: () => buildDateSkeleton(safeDays)
  };
}

function buildTimeClause(win) {
  if (win.endIso) {
    return {
      sql: 'timestamp >= ? AND timestamp <= ?',
      params: [win.startIso, win.endIso]
    };
  }
  return {
    sql: 'timestamp >= ?',
    params: [win.startIso]
  };
}

function escapeLike(str) {
  return String(str).replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function ensureColumn(db, tableName, columnName, columnDef) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all().map((c) => c.name);
  if (!cols.includes(columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef};`);
  }
}

function runMigrations(db) {
  ensureColumn(db, 'admin_users', 'enterprise_id', 'TEXT DEFAULT NULL');
  ensureColumn(db, 'admin_users', 'department_id', 'TEXT DEFAULT NULL');
  ensureColumn(db, 'admin_users', 'employee_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'admin_users', 'email', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'admin_users', 'api_token_hash', 'TEXT DEFAULT NULL');

  ensureColumn(db, 'events', 'enterprise_id', "TEXT NOT NULL DEFAULT 'ent-default'");
  ensureColumn(db, 'events', 'department_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'cli_auth_requests', 'exchange_code_hash', 'TEXT DEFAULT NULL');

  db.exec("UPDATE admin_users SET role = 'super_admin' WHERE role = 'admin';");
  db.exec("UPDATE admin_sessions SET role = 'super_admin' WHERE role = 'admin';");

  db.exec(POST_MIGRATION_INDEX_SQL);

  ensureColumn(db, 'session_shares', 'share_scope', "TEXT NOT NULL DEFAULT 'session'");
  ensureColumn(db, 'session_shares', 'session_ids_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'session_shares', 'agent_types_json', "TEXT NOT NULL DEFAULT '[]'");

  ensureColumn(db, 'session_share_links', 'share_scope', "TEXT NOT NULL DEFAULT 'session'");
  ensureColumn(db, 'session_share_links', 'session_ids_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'session_share_links', 'agent_types_json', "TEXT NOT NULL DEFAULT '[]'");

  const existingDefault = db.prepare("SELECT id FROM enterprises WHERE id = 'ent-default'").get();
  if (!existingDefault) {
    const now = new Date().toISOString();
    db.prepare(
      `
      INSERT INTO enterprises (id, slug, name, ingest_key, status, created_at, updated_at)
      VALUES ('ent-default', 'default', '默认企业', ?, 'active', ?, ?)
    `
    ).run(generateIngestKey(), now, now);
  }

  migrateLegacyGeneralEvents(db);
  migrateLegacyGenericCliProjectEvents(db);
  return ensureFts5Tables(db);
}

function ensureFts5Tables(db) {
  const caps = { eventsFts: false, knowledgeFts: false };
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
        event_uid UNINDEXED,
        prompt,
        response_summary,
        work_summary,
        project_name,
        employee_name,
        files_touched_json,
        model,
        tokenize = 'trigram'
      );

      CREATE TRIGGER IF NOT EXISTS trg_events_fts_ai AFTER INSERT ON events BEGIN
        INSERT INTO events_fts(event_uid, prompt, response_summary, work_summary, project_name, employee_name, files_touched_json, model)
        VALUES (new.event_uid, new.prompt, new.response_summary, new.work_summary, new.project_name, new.employee_name, new.files_touched_json, new.model);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_events_fts_ad AFTER DELETE ON events BEGIN
        DELETE FROM events_fts WHERE event_uid = old.event_uid;
      END;

      CREATE TRIGGER IF NOT EXISTS trg_events_fts_au AFTER UPDATE ON events BEGIN
        DELETE FROM events_fts WHERE event_uid = old.event_uid;
        INSERT INTO events_fts(event_uid, prompt, response_summary, work_summary, project_name, employee_name, files_touched_json, model)
        VALUES (new.event_uid, new.prompt, new.response_summary, new.work_summary, new.project_name, new.employee_name, new.files_touched_json, new.model);
      END;
    `);
    const evFtsCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM events_fts').get()?.cnt || 0);
    if (evFtsCount === 0) {
      const evCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM events').get()?.cnt || 0);
      if (evCount > 0) {
        db.exec(`
          INSERT INTO events_fts(event_uid, prompt, response_summary, work_summary, project_name, employee_name, files_touched_json, model)
          SELECT event_uid, prompt, response_summary, work_summary, project_name, employee_name, files_touched_json, model FROM events;
        `);
      }
    }
    caps.eventsFts = true;
  } catch {
    caps.eventsFts = false;
  }

  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_notes_fts USING fts5(
        id UNINDEXED,
        title,
        summary,
        content,
        tags_json,
        project_name,
        tokenize = 'trigram'
      );

      CREATE TRIGGER IF NOT EXISTS trg_knowledge_fts_ai AFTER INSERT ON knowledge_notes BEGIN
        INSERT INTO knowledge_notes_fts(id, title, summary, content, tags_json, project_name)
        VALUES (new.id, new.title, new.summary, new.content, new.tags_json, new.project_name);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_knowledge_fts_ad AFTER DELETE ON knowledge_notes BEGIN
        DELETE FROM knowledge_notes_fts WHERE id = old.id;
      END;

      CREATE TRIGGER IF NOT EXISTS trg_knowledge_fts_au AFTER UPDATE ON knowledge_notes BEGIN
        DELETE FROM knowledge_notes_fts WHERE id = old.id;
        INSERT INTO knowledge_notes_fts(id, title, summary, content, tags_json, project_name)
        VALUES (new.id, new.title, new.summary, new.content, new.tags_json, new.project_name);
      END;
    `);
    const knFtsCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM knowledge_notes_fts').get()?.cnt || 0);
    if (knFtsCount === 0) {
      const knCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM knowledge_notes').get()?.cnt || 0);
      if (knCount > 0) {
        db.exec(`
          INSERT INTO knowledge_notes_fts(id, title, summary, content, tags_json, project_name)
          SELECT id, title, summary, content, tags_json, project_name FROM knowledge_notes;
        `);
      }
    }
    caps.knowledgeFts = true;
  } catch {
    caps.knowledgeFts = false;
  }

  return caps;
}

function buildFts5TrigramQuery(raw) {
  const tokens = String(raw || '')
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/[\u0000-\u001f]/g, '').trim())
    .filter(Boolean);
  if (tokens.length === 0) return null;
  // SQLite trigram tokenizer requires >= 3 characters per token for reliable FTS5 matching.
  if (tokens.some((t) => Array.from(t).length < 3)) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
}

function buildPlainSnippet(parts, query, maxLen = 180) {
  const combined = parts
    .map((p) => String(p || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' · ');
  if (!combined) return '';
  const needle = String(query || '').trim().split(/\s+/).find(Boolean) || '';
  if (!needle) {
    return combined.length > maxLen ? `${combined.slice(0, maxLen)}…` : combined;
  }
  const idx = combined.toLowerCase().indexOf(needle.toLowerCase());
  if (idx < 0) {
    return combined.length > maxLen ? `${combined.slice(0, maxLen)}…` : combined;
  }
  const half = Math.floor(maxLen / 2);
  const start = Math.max(0, idx - half);
  const end = Math.min(combined.length, idx + needle.length + half);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < combined.length ? '…' : '';
  return `${prefix}${combined.slice(start, end)}${suffix}`;
}

const KNOWLEDGE_CATEGORIES = Object.freeze({
  decision: { key: 'decision', label_zh: '架构决策', label_en: 'Decision (ADR)' },
  sop: { key: 'sop', label_zh: '排查 SOP', label_en: 'SOP' },
  troubleshooting: { key: 'troubleshooting', label_zh: '故障复盘', label_en: 'Troubleshooting' },
  pattern: { key: 'pattern', label_zh: '最佳实践', label_en: 'Pattern' },
  note: { key: 'note', label_zh: '经验笔记', label_en: 'Note' }
});

function normalizeKnowledgeCategory(raw) {
  const key = String(raw || '').trim().toLowerCase();
  return KNOWLEDGE_CATEGORIES[key] ? key : 'note';
}

function parseKnowledgeTags(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) list = parsed;
      } catch {
        list = [];
      }
    } else if (trimmed) {
      list = trimmed.split(/[,，]/);
    }
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const tag = String(item || '').trim().replace(/^#/, '');
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    out.push(tag.slice(0, 40));
    if (out.length >= 12) break;
  }
  return out;
}

/**
 * Migrate legacy `project_key = 'general'` rows so each temporary session has its own key.
 */
function migrateLegacyGeneralEvents(db) {
  const legacyRows = db
    .prepare(
      `
    SELECT event_uid, session_id, project_name, work_summary, prompt, response_summary
    FROM events
    WHERE lower(trim(project_key)) = 'general'
    ORDER BY timestamp ASC, event_uid ASC
  `
    )
    .all();

  if (!legacyRows.length) {
    return;
  }

  const existingSessionNames = new Map();
  const findExistingNameStmt = db.prepare(
    'SELECT project_name FROM events WHERE project_key = ? ORDER BY timestamp ASC LIMIT 1'
  );
  const updateStmt = db.prepare(
    'UPDATE events SET project_key = ?, project_name = ? WHERE event_uid = ?'
  );

  db.exec('BEGIN IMMEDIATE;');
  try {
    for (const row of legacyRows) {
      const resolved = resolveGeneralProject({
        projectKey: 'general',
        projectName: row.project_name,
        sessionId: row.session_id,
        eventUid: row.event_uid,
        workSummary: row.work_summary,
        prompt: row.prompt,
        responseSummary: row.response_summary
      });

      let finalName = resolved.projectName;
      if (row.session_id) {
        if (existingSessionNames.has(resolved.projectKey)) {
          finalName = existingSessionNames.get(resolved.projectKey);
        } else {
          const existing = findExistingNameStmt.get(resolved.projectKey);
          if (existing?.project_name) {
            finalName = existing.project_name;
          }
          existingSessionNames.set(resolved.projectKey, finalName);
        }
      }

      updateStmt.run(resolved.projectKey, finalName, row.event_uid);
    }
    db.exec('COMMIT;');
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // Ignore rollback failure
    }
    throw err;
  }
}

/**
 * Repair historical events that were stored with Antigravity's placeholder "CLI Project" name.
 */
function migrateLegacyGenericCliProjectEvents(db) {
  const genericRows = db
    .prepare(
      `
    SELECT event_uid, enterprise_id, project_key, workspace_path, session_id, work_summary, prompt, response_summary
    FROM events
    WHERE lower(trim(project_name)) = 'cli project'
  `
    )
    .all();

  if (!genericRows.length) {
    return;
  }

  const findDominantStmt = db.prepare(`
    SELECT project_name
    FROM events
    WHERE enterprise_id = ?
      AND project_key = ?
      AND trim(project_name) != ''
      AND lower(trim(project_name)) != 'cli project'
    GROUP BY project_name
    ORDER BY COUNT(*) DESC, MAX(timestamp) DESC
    LIMIT 1
  `);
  const updateStmt = db.prepare('UPDATE events SET project_name = ? WHERE event_uid = ?');
  const dominantCache = new Map();

  db.exec('BEGIN IMMEDIATE;');
  try {
    for (const row of genericRows) {
      const entId = String(row.enterprise_id || 'ent-default').trim() || 'ent-default';
      const pk = String(row.project_key || '').trim();
      let nextName = '';

      if (pk.toLowerCase().startsWith('general:')) {
        nextName = deriveTempSessionLabel(
          row.work_summary,
          row.prompt,
          row.response_summary,
          row.session_id,
          row.event_uid
        );
      } else {
        const cacheKey = `${entId}\0${pk}`;
        if (!dominantCache.has(cacheKey)) {
          const dominant = findDominantStmt.get(entId, pk);
          dominantCache.set(cacheKey, dominant?.project_name ? String(dominant.project_name).trim() : '');
        }
        nextName =
          dominantCache.get(cacheKey) ||
          fallbackProjectNameFromContext(pk, row.workspace_path) ||
          pk;
      }

      if (nextName && !isGenericCliProjectName(nextName)) {
        updateStmt.run(nextName, row.event_uid);
      }
    }
    db.exec('COMMIT;');
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // Ignore rollback failure
    }
    throw err;
  }
}

function sanitizeEnterprise(row, { includeIngestKey = false } = {}) {
  if (!row) {
    return null;
  }
  const base = {
    id: row.id,
    slug: row.slug,
    name: row.name,
    status: row.status || 'active',
    created_at: row.created_at,
    updated_at: row.updated_at
  };
  if (row.user_count !== undefined) {
    base.user_count = Number(row.user_count || 0);
  }
  if (row.department_count !== undefined) {
    base.department_count = Number(row.department_count || 0);
  }
  if (includeIngestKey) {
    base.ingest_key = row.ingest_key;
  }
  return base;
}

/**
 * Open SQLite database in WAL mode and expose repository query and org/RBAC functions.
 */
export function openDatabase(dbPath, options = {}) {
  if (dbPath !== ':memory:' && !dbPath.startsWith('file:')) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  let autoCreatedArtifactsDir = '';
  let artifactsDir = String(options?.artifactsDir ?? '').trim();
  if (artifactsDir) {
    artifactsDir = path.resolve(artifactsDir);
  } else if (dbPath === ':memory:' || String(dbPath || '').startsWith('file:')) {
    autoCreatedArtifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-share-artifacts-'));
    artifactsDir = autoCreatedArtifactsDir;
  } else {
    artifactsDir = path.join(path.dirname(path.resolve(dbPath)), 'share-artifacts');
  }
  fs.mkdirSync(artifactsDir, { recursive: true });

  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(BASE_SCHEMA_SQL);
  const ftsCaps = runMigrations(db) || { eventsFts: false, knowledgeFts: false };

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO events (
      event_uid, agent_type, hook_event, session_id, turn_id, timestamp,
      enterprise_id, department_id,
      employee_id, employee_name, employee_email, department,
      project_key, project_name, workspace_path, git_repo, git_branch,
      model, prompt, response_summary, work_summary,
      input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, reasoning_tokens, total_tokens,
      estimated_cost_usd, tools_used_json, files_touched_json, duration_ms, status, raw_meta_json, created_at
    ) VALUES (
      @event_uid, @agent_type, @hook_event, @session_id, @turn_id, @timestamp,
      @enterprise_id, @department_id,
      @employee_id, @employee_name, @employee_email, @department,
      @project_key, @project_name, @workspace_path, @git_repo, @git_branch,
      @model, @prompt, @response_summary, @work_summary,
      @input_tokens, @output_tokens, @cache_read_tokens, @cache_creation_tokens, @reasoning_tokens, @total_tokens,
      @estimated_cost_usd, @tools_used_json, @files_touched_json, @duration_ms, @status, @raw_meta_json, @created_at
    )
  `);

  const findTempSessionNameStmt = db.prepare(
    'SELECT project_name FROM events WHERE project_key = ? ORDER BY timestamp ASC LIMIT 1'
  );

  const findDominantProjectNameStmt = db.prepare(`
    SELECT project_name
    FROM events
    WHERE enterprise_id = ?
      AND project_key = ?
      AND trim(project_name) != ''
      AND lower(trim(project_name)) != 'cli project'
    GROUP BY project_name
    ORDER BY COUNT(*) DESC, MAX(timestamp) DESC
    LIMIT 1
  `);

  const repairGeneralProjectStmt = db.prepare(`
    UPDATE events
    SET project_key = @project_key,
        project_name = @project_name,
        workspace_path = @workspace_path,
        git_repo = @git_repo,
        git_branch = @git_branch
    WHERE event_uid = @event_uid
      AND event_uid NOT LIKE 'sync\\_%' ESCAPE '\\'
      AND (
        (project_key LIKE 'general:%' AND @project_key NOT LIKE 'general:%')
        OR (project_key LIKE 'general:%' AND workspace_path = '' AND @workspace_path != '')
      )
  `);

  const repairSyncEventStmt = db.prepare(`
    UPDATE events
    SET project_key = @project_key,
        project_name = @project_name,
        workspace_path = @workspace_path,
        git_repo = @git_repo,
        git_branch = @git_branch,
        model = @model,
        prompt = @prompt,
        response_summary = @response_summary,
        work_summary = @work_summary,
        input_tokens = @input_tokens,
        output_tokens = @output_tokens,
        cache_read_tokens = @cache_read_tokens,
        cache_creation_tokens = @cache_creation_tokens,
        reasoning_tokens = @reasoning_tokens,
        total_tokens = @total_tokens,
        estimated_cost_usd = @estimated_cost_usd,
        tools_used_json = @tools_used_json,
        files_touched_json = @files_touched_json,
        raw_meta_json = @raw_meta_json
    WHERE event_uid = @event_uid
      AND event_uid LIKE 'sync\\_%' ESCAPE '\\'
  `);

  function resolveUserScope(user, { enterpriseId } = {}) {
    return resolveScopeFromDb(db, user, { enterpriseId });
  }

  function loadProjectAliasLookup(scope) {
    const exactMap = new Map();
    const keyMap = new Map();
    const targetEnt = String(scope?.enterpriseId || '').trim();
    const rows = targetEnt
      ? db
          .prepare('SELECT enterprise_id, project_key, display_name FROM project_aliases WHERE enterprise_id = ?')
          .all(targetEnt)
      : db.prepare('SELECT enterprise_id, project_key, display_name FROM project_aliases').all();

    for (const r of rows) {
      if (!r.project_key || !r.display_name) continue;
      exactMap.set(`${r.enterprise_id}::${r.project_key}`, r.display_name);
      if (!keyMap.has(r.project_key)) {
        keyMap.set(r.project_key, r.display_name);
      }
    }

    return function resolveAlias(projectKey, enterpriseId = '', fallbackName = '') {
      if (enterpriseId) {
        const hit = exactMap.get(`${enterpriseId}::${projectKey}`);
        if (hit) return hit;
      }
      if (keyMap.has(projectKey)) {
        return keyMap.get(projectKey);
      }
      return fallbackName || projectKey;
    };
  }

  function setProjectAlias({ enterpriseId = '', projectKey, displayName = '', updatedBy = '' } = {}) {
    const cleanKey = String(projectKey || '').trim();
    if (!cleanKey) {
      const err = new Error('project_key is required');
      err.statusCode = 400;
      throw err;
    }

    let entId = String(enterpriseId || '').trim();
    if (!entId) {
      const row = db
        .prepare('SELECT enterprise_id FROM events WHERE project_key = ? ORDER BY timestamp DESC LIMIT 1')
        .get(cleanKey);
      entId = row?.enterprise_id || 'ent-default';
    }

    const cleanName = String(displayName ?? '').trim().slice(0, 120);
    if (!cleanName) {
      db.prepare('DELETE FROM project_aliases WHERE enterprise_id = ? AND project_key = ?').run(
        entId,
        cleanKey
      );
      return {
        enterprise_id: entId,
        project_key: cleanKey,
        display_name: ''
      };
    }

    const now = new Date().toISOString();
    db.prepare(
      `
      INSERT INTO project_aliases (enterprise_id, project_key, display_name, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(enterprise_id, project_key) DO UPDATE SET
        display_name = excluded.display_name,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at
    `
    ).run(entId, cleanKey, cleanName, String(updatedBy || '').trim(), now);

    return {
      enterprise_id: entId,
      project_key: cleanKey,
      display_name: cleanName
    };
  }

  function buildViewerInfo(scope, user) {
    const viewerRole = scope?.role || (user ? normalizeRole(user.role) : 'employee');
    return {
      role: viewerRole,
      is_admin: ['super_admin', 'org_admin', 'dept_admin'].includes(viewerRole),
      employee_id: user?.employee_id || '',
      username: user?.username || '',
      display_name: user?.display_name || '',
      email: user?.email || ''
    };
  }

  function resolveLocalDayAwareWindow({
    days,
    defaultDays = 7,
    startDate = '',
    endDate = '',
    tzOffsetMin = 0
  } = {}) {
    const hasRange = Boolean(parseYmdDate(startDate) || parseYmdDate(endDate));
    const requestedDays = clampInt(days, defaultDays, 1, 365);
    let effectiveStartDate = startDate;
    let effectiveEndDate = endDate;
    if (!hasRange && requestedDays === 1) {
      const safeOffset = clampInt(tzOffsetMin, 0, -840, 840);
      const localNow = new Date(Date.now() - safeOffset * 60_000);
      const todayYmd = localNow.toISOString().slice(0, 10);
      effectiveStartDate = todayYmd;
      effectiveEndDate = todayYmd;
    }
    return resolveDateWindow({
      days: hasRange ? days : requestedDays,
      startDate: effectiveStartDate,
      endDate: effectiveEndDate,
      tzOffsetMin
    });
  }

  function buildAnalyticsFilterClause({
    scope,
    department = '',
    departmentId = '',
    employeeId = '',
    model = '',
    agent = '',
    mineOnly = false,
    user = null
  } = {}) {
    const sc = buildScopeClause(scope);
    const clauses = [sc.sql];
    const params = [...sc.params];
    const deptTrim = String(department || '').trim();
    const deptIdTrim = String(departmentId || '').trim();
    const empIdTrim = String(employeeId || '').trim();
    const modelTrim = String(model || '').trim();
    const agentTrim = String(agent || '').trim();

    if (deptIdTrim) {
      const deptRow = db
        .prepare('SELECT id, enterprise_id, name FROM departments WHERE id = ? LIMIT 1')
        .get(deptIdTrim);
      if (!deptRow) {
        clauses.push('1 = 0');
      } else {
        const entDepts = db
          .prepare('SELECT id, enterprise_id, parent_id, name FROM departments WHERE enterprise_id = ?')
          .all(deptRow.enterprise_id);
        const { departmentIds, departmentNames } = collectSubtreeDepartments(entDepts, deptRow.id);
        if (departmentIds.length === 0) {
          clauses.push('1 = 0');
        } else {
          const deptPlaceholders = departmentIds.map(() => '?').join(', ');
          const orParts = [`department_id IN (${deptPlaceholders})`];
          params.push(...departmentIds);

          if (departmentNames.length > 0) {
            const namePlaceholders = departmentNames.map(() => '?').join(', ');
            orParts.push(`(department_id = '' AND department IN (${namePlaceholders}))`);
            params.push(...departmentNames);
          }

          const memberRows = db
            .prepare(
              `SELECT DISTINCT employee_id, username FROM admin_users WHERE enterprise_id = ? AND department_id IN (${deptPlaceholders})`
            )
            .all(deptRow.enterprise_id, ...departmentIds);
          const empIds = Array.from(
            new Set(memberRows.map((m) => m.employee_id || m.username).filter(Boolean))
          );
          if (empIds.length > 0) {
            const empPlaceholders = empIds.map(() => '?').join(', ');
            orParts.push(`employee_id IN (${empPlaceholders})`);
            params.push(...empIds);
          }

          clauses.push(`(${orParts.join(' OR ')})`);
        }
      }
    } else if (deptTrim) {
      clauses.push('department = ?');
      params.push(deptTrim);
    }

    if (empIdTrim) {
      clauses.push('employee_id = ?');
      params.push(empIdTrim);
    }

    if (modelTrim) {
      clauses.push('model = ?');
      params.push(modelTrim);
    }

    if (agentTrim) {
      clauses.push('agent_type = ?');
      params.push(agentTrim);
    }

    if (mineOnly && user) {
      const ownerParts = [];
      const uEmpId = String(user.employee_id || '').trim();
      const uEmail = String(user.email || '').trim().toLowerCase();
      const uUsername = String(user.username || '').trim().toLowerCase();
      const uDisplay = String(user.display_name || '').trim();

      if (uEmpId) {
        ownerParts.push('employee_id = ?');
        params.push(uEmpId);
      }
      if (uEmail) {
        ownerParts.push("employee_email != '' AND lower(employee_email) = ?");
        params.push(uEmail);
      }
      if (uUsername) {
        ownerParts.push("employee_id != '' AND lower(employee_id) = ?");
        params.push(uUsername);
      }
      if (uDisplay) {
        ownerParts.push("(employee_id = '' AND employee_name = ?)");
        params.push(uDisplay);
      }
      if (ownerParts.length === 0) {
        clauses.push('1 = 0');
      } else {
        clauses.push(`(${ownerParts.join(' OR ')})`);
      }
    }

    return {
      sql: clauses.join(' AND '),
      params,
      sc,
      department: deptTrim,
      departmentId: deptIdTrim,
      employeeId: empIdTrim,
      model: modelTrim,
      agent: agentTrim
    };
  }

  function resolveEventAttribution(normalized, forcedEnterpriseId = '', authenticatedUser = null) {
    let enterpriseId = '';
    let matchedUser = null;

    if (authenticatedUser) {
      if (
        authenticatedUser.role === 'employee' ||
        !normalized.employee_id ||
        normalized.employee_id === 'unknown'
      ) {
        if (authenticatedUser.employee_id) {
          normalized.employee_id = authenticatedUser.employee_id;
        }
        if (
          (authenticatedUser.role === 'employee' ||
            !normalized.employee_name ||
            normalized.employee_name === 'unknown' ||
            normalized.employee_name === normalized.employee_id) &&
          (authenticatedUser.display_name || authenticatedUser.username)
        ) {
          normalized.employee_name = authenticatedUser.display_name || authenticatedUser.username;
        }
        if (
          authenticatedUser.email &&
          (authenticatedUser.role === 'employee' || !normalized.employee_email)
        ) {
          normalized.employee_email = authenticatedUser.email;
        }
      }
      if (!forcedEnterpriseId && authenticatedUser.enterprise_id) {
        forcedEnterpriseId = authenticatedUser.enterprise_id;
      }
    }

    const findMatchingUser = (entFilter = '') => {
      const empId = normalized.employee_id && normalized.employee_id !== 'unknown' ? normalized.employee_id : '';
      const email = normalized.employee_email || '';
      if (entFilter) {
        if (empId) {
          const byId = db
            .prepare('SELECT enterprise_id, department_id FROM admin_users WHERE enterprise_id = ? AND employee_id = ? LIMIT 1')
            .get(entFilter, empId);
          if (byId) return byId;
        }
        if (email) {
          const byEmail = db
            .prepare('SELECT enterprise_id, department_id FROM admin_users WHERE enterprise_id = ? AND lower(email) = lower(?) LIMIT 1')
            .get(entFilter, email);
          if (byEmail) return byEmail;
        }
        return null;
      }
      if (empId) {
        const byId = db
          .prepare("SELECT enterprise_id, department_id FROM admin_users WHERE employee_id = ? AND enterprise_id IS NOT NULL AND enterprise_id != '' LIMIT 1")
          .get(empId);
        if (byId) return byId;
      }
      if (email) {
        const byEmail = db
          .prepare("SELECT enterprise_id, department_id FROM admin_users WHERE lower(email) = lower(?) AND enterprise_id IS NOT NULL AND enterprise_id != '' LIMIT 1")
          .get(email);
        if (byEmail) return byEmail;
      }
      return null;
    };

    if (forcedEnterpriseId) {
      enterpriseId = forcedEnterpriseId;
    } else if (normalized._enterpriseHint) {
      const ent = db
        .prepare('SELECT id FROM enterprises WHERE id = ? OR slug = ? LIMIT 1')
        .get(normalized._enterpriseHint, normalized._enterpriseHint);
      if (ent?.id) {
        enterpriseId = ent.id;
      }
    }

    if (!enterpriseId && normalized._orgSlugHint) {
      const ent = db
        .prepare('SELECT id FROM enterprises WHERE slug = ? OR id = ? LIMIT 1')
        .get(normalized._orgSlugHint, normalized._orgSlugHint);
      if (ent?.id) {
        enterpriseId = ent.id;
      }
    }

    if (!enterpriseId) {
      matchedUser = findMatchingUser('');
      if (matchedUser?.enterprise_id) {
        enterpriseId = matchedUser.enterprise_id;
      }
    }

    if (!enterpriseId) {
      enterpriseId = 'ent-default';
    }

    if (!matchedUser) {
      matchedUser = findMatchingUser(enterpriseId);
    }

    let departmentId = '';
    if (normalized.department_id) {
      const dept = db
        .prepare('SELECT id, name FROM departments WHERE id = ? AND enterprise_id = ? LIMIT 1')
        .get(normalized.department_id, enterpriseId);
      if (dept) {
        departmentId = dept.id;
        if (!normalized._hasExplicitDeptName && dept.name) {
          normalized.department = dept.name;
        }
      }
    }

    if (!departmentId && authenticatedUser?.department_id) {
      const dept = db
        .prepare('SELECT id, name FROM departments WHERE id = ? AND enterprise_id = ? LIMIT 1')
        .get(authenticatedUser.department_id, enterpriseId);
      if (dept) {
        departmentId = dept.id;
        if (!normalized._hasExplicitDeptName && dept.name) {
          normalized.department = dept.name;
        }
      }
    }

    if (!departmentId && matchedUser?.department_id) {
      const dept = db
        .prepare('SELECT id, name FROM departments WHERE id = ? AND enterprise_id = ? LIMIT 1')
        .get(matchedUser.department_id, enterpriseId);
      if (dept) {
        departmentId = dept.id;
        if (!normalized._hasExplicitDeptName && dept.name) {
          normalized.department = dept.name;
        }
      }
    }

    if (!departmentId && normalized.department && normalized.department !== '未分组') {
      const dept = db
        .prepare('SELECT id FROM departments WHERE enterprise_id = ? AND (name = ? OR (code != \'\' AND code = ?)) LIMIT 1')
        .get(enterpriseId, normalized.department, normalized.department);
      if (dept) {
        departmentId = dept.id;
      }
    }

    normalized.enterprise_id = enterpriseId;
    normalized.department_id = departmentId;
  }

  function ingestEvents(events, { enterpriseId = '', authenticatedUser = null } = {}) {
    const list = Array.isArray(events) ? events : [events];
    const normalized = list.map(normalizeEvent);
    let accepted = 0;
    let deduplicated = 0;
    const tempSessionNameCache = new Map();
    const dominantNameCache = new Map();

    db.exec('BEGIN IMMEDIATE;');
    try {
      for (const row of normalized) {
        resolveEventAttribution(row, enterpriseId, authenticatedUser);
        if (row._wasGenericCliProjectName && !row.project_key.startsWith('general:')) {
          const cacheKey = `${row.enterprise_id}\0${row.project_key}`;
          let dominantName = dominantNameCache.get(cacheKey);
          if (dominantName === undefined) {
            const existingProj = findDominantProjectNameStmt.get(row.enterprise_id, row.project_key);
            dominantName = existingProj?.project_name ? String(existingProj.project_name).trim() : '';
            if (dominantName) {
              dominantNameCache.set(cacheKey, dominantName);
            }
          }
          if (dominantName) {
            row.project_name = dominantName;
          }
        } else if (
          !row._wasGenericCliProjectName &&
          !row.project_key.startsWith('general:') &&
          row.project_name
        ) {
          dominantNameCache.set(`${row.enterprise_id}\0${row.project_key}`, row.project_name);
        }
        if (row.project_key.startsWith('general:') && row.session_id) {
          if (tempSessionNameCache.has(row.project_key)) {
            row.project_name = tempSessionNameCache.get(row.project_key);
          } else {
            if (!String(row.event_uid).startsWith('sync_')) {
              const existing = findTempSessionNameStmt.get(row.project_key);
              if (existing?.project_name) {
                row.project_name = existing.project_name;
              }
            }
            tempSessionNameCache.set(row.project_key, row.project_name);
          }
        }
        const {
          _enterpriseHint,
          _orgSlugHint,
          _hasExplicitDeptName,
          _wasGenericCliProjectName,
          ...dbRow
        } = row;
        const result = insertStmt.run(dbRow);
        if (Number(result.changes) > 0) {
          accepted += 1;
        } else {
          if (String(dbRow.event_uid).startsWith('sync_')) {
            repairSyncEventStmt.run({
              event_uid: dbRow.event_uid,
              project_key: dbRow.project_key,
              project_name: dbRow.project_name,
              workspace_path: dbRow.workspace_path,
              git_repo: dbRow.git_repo,
              git_branch: dbRow.git_branch,
              model: dbRow.model,
              prompt: dbRow.prompt,
              response_summary: dbRow.response_summary,
              work_summary: dbRow.work_summary,
              input_tokens: dbRow.input_tokens,
              output_tokens: dbRow.output_tokens,
              cache_read_tokens: dbRow.cache_read_tokens,
              cache_creation_tokens: dbRow.cache_creation_tokens,
              reasoning_tokens: dbRow.reasoning_tokens,
              total_tokens: dbRow.total_tokens,
              estimated_cost_usd: dbRow.estimated_cost_usd,
              tools_used_json: dbRow.tools_used_json,
              files_touched_json: dbRow.files_touched_json,
              raw_meta_json: dbRow.raw_meta_json
            });
          } else {
            repairGeneralProjectStmt.run({
              event_uid: dbRow.event_uid,
              project_key: dbRow.project_key,
              project_name: dbRow.project_name,
              workspace_path: dbRow.workspace_path,
              git_repo: dbRow.git_repo,
              git_branch: dbRow.git_branch
            });
          }
          deduplicated += 1;
        }
      }
      db.exec('COMMIT;');
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }

    return { accepted, deduplicated };
  }

  function getEventCount() {
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM events').get();
    return Number(row?.cnt || 0);
  }

  function getDashboardOverview({
    days = 7,
    startDate = '',
    endDate = '',
    tzOffsetMin = 0,
    department = '',
    departmentId = '',
    employeeId = '',
    model = '',
    agent = '',
    mineOnly = false,
    scope,
    user = null
  } = {}) {
    const win = resolveLocalDayAwareWindow({
      days,
      defaultDays: 7,
      startDate,
      endDate,
      tzOffsetMin
    });
    const tc = buildTimeClause(win);
    const fc = buildAnalyticsFilterClause({
      scope,
      department,
      departmentId,
      employeeId,
      model,
      agent,
      mineOnly,
      user
    });
    const deptFc = buildAnalyticsFilterClause({
      scope,
      department,
      departmentId,
      employeeId,
      model: '',
      agent,
      mineOnly,
      user
    });

    const summaryRow = db
      .prepare(
        `
      SELECT
        COUNT(*) AS total_events,
        COUNT(DISTINCT NULLIF(session_id, '')) AS total_sessions,
        COUNT(DISTINCT NULLIF(employee_id, '')) AS active_employees,
        COUNT(DISTINCT NULLIF(project_key, '')) AS active_projects,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
      FROM events
      WHERE ${tc.sql} AND ${fc.sql}
    `
      )
      .get(...tc.params, ...fc.params);

    const dailyRows = db
      .prepare(
        `
      SELECT
        ${win.dateExpr} AS date,
        COUNT(*) AS total_events,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd,
        COUNT(DISTINCT NULLIF(employee_id, '')) AS active_employees
      FROM events
      WHERE ${tc.sql} AND ${fc.sql}
      GROUP BY ${win.dateExpr}
      ORDER BY date ASC
    `
      )
      .all(...tc.params, ...fc.params);

    const trendMap = win.buildSkeleton();
    for (const r of dailyRows) {
      trendMap.set(r.date, {
        date: r.date,
        total_events: Number(r.total_events || 0),
        total_tokens: Number(r.total_tokens || 0),
        input_tokens: Number(r.input_tokens || 0),
        output_tokens: Number(r.output_tokens || 0),
        cache_read_tokens: Number(r.cache_read_tokens || 0),
        cache_creation_tokens: Number(r.cache_creation_tokens || 0),
        reasoning_tokens: Number(r.reasoning_tokens || 0),
        estimated_cost_usd: roundUsd(r.estimated_cost_usd),
        active_employees: Number(r.active_employees || 0)
      });
    }
    const daily_trend = Array.from(trendMap.values()).sort((a, b) => a.date.localeCompare(b.date));

    const by_agent = db
      .prepare(
        `
      SELECT
        agent_type,
        COUNT(*) AS total_events,
        COUNT(DISTINCT NULLIF(session_id, '')) AS total_sessions,
        COUNT(DISTINCT NULLIF(employee_id, '')) AS active_employees,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
      FROM events
      WHERE ${tc.sql} AND ${fc.sql}
      GROUP BY agent_type
      ORDER BY total_tokens DESC, total_events DESC
    `
      )
      .all(...tc.params, ...fc.params)
      .map((r) => ({
        agent_type: r.agent_type,
        total_events: Number(r.total_events || 0),
        total_sessions: Number(r.total_sessions || 0),
        active_employees: Number(r.active_employees || 0),
        total_tokens: Number(r.total_tokens || 0),
        estimated_cost_usd: roundUsd(r.estimated_cost_usd)
      }));

    const by_model = db
      .prepare(
        `
      SELECT
        model,
        COUNT(*) AS total_events,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
      FROM events
      WHERE ${tc.sql} AND ${fc.sql}
      GROUP BY model
      ORDER BY total_tokens DESC, total_events DESC
    `
      )
      .all(...tc.params, ...fc.params)
      .map((r) => ({
        model: r.model,
        total_events: Number(r.total_events || 0),
        total_tokens: Number(r.total_tokens || 0),
        input_tokens: Number(r.input_tokens || 0),
        output_tokens: Number(r.output_tokens || 0),
        cache_read_tokens: Number(r.cache_read_tokens || 0),
        cache_creation_tokens: Number(r.cache_creation_tokens || 0),
        reasoning_tokens: Number(r.reasoning_tokens || 0),
        estimated_cost_usd: roundUsd(r.estimated_cost_usd)
      }));

    const available_departments = db
      .prepare(
        `
      SELECT DISTINCT department
      FROM events
      WHERE ${tc.sql} AND ${fc.sc.sql} AND department != ''
      ORDER BY department ASC
    `
      )
      .all(...tc.params, ...fc.sc.params)
      .map((r) => r.department);

    const available_models = db
      .prepare(
        `
      SELECT
        model,
        COUNT(*) AS total_events,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
      FROM events
      WHERE ${tc.sql} AND ${deptFc.sql} AND model != ''
      GROUP BY model
      ORDER BY total_tokens DESC, total_events DESC
    `
      )
      .all(...tc.params, ...deptFc.params)
      .map((r) => ({
        model: r.model,
        total_events: Number(r.total_events || 0),
        total_tokens: Number(r.total_tokens || 0),
        estimated_cost_usd: roundUsd(r.estimated_cost_usd)
      }));

    return {
      days: win.days,
      start_date: win.startDate,
      end_date: win.endDate,
      department: fc.department,
      department_id: fc.departmentId,
      employee_id: fc.employeeId,
      model: fc.model,
      viewer: buildViewerInfo(scope, user),
      available_departments,
      available_models,
      summary: {
        total_events: Number(summaryRow?.total_events || 0),
        total_sessions: Number(summaryRow?.total_sessions || 0),
        active_employees: Number(summaryRow?.active_employees || 0),
        active_projects: Number(summaryRow?.active_projects || 0),
        total_tokens: Number(summaryRow?.total_tokens || 0),
        input_tokens: Number(summaryRow?.input_tokens || 0),
        output_tokens: Number(summaryRow?.output_tokens || 0),
        cache_read_tokens: Number(summaryRow?.cache_read_tokens || 0),
        cache_creation_tokens: Number(summaryRow?.cache_creation_tokens || 0),
        reasoning_tokens: Number(summaryRow?.reasoning_tokens || 0),
        estimated_cost_usd: roundUsd(summaryRow?.estimated_cost_usd)
      },
      daily_trend,
      by_agent,
      by_model
    };
  }

  function listProjects({
    days = 7,
    startDate = '',
    endDate = '',
    tzOffsetMin = 0,
    department = '',
    departmentId = '',
    employeeId = '',
    model = '',
    agent = '',
    scope
  } = {}) {
    const win = resolveDateWindow({ days, startDate, endDate, tzOffsetMin });
    const tc = buildTimeClause(win);
    const fc = buildAnalyticsFilterClause({ scope, department, departmentId, employeeId, model, agent });
    const resolveAlias = loadProjectAliasLookup(scope);

    const projectRows = db
      .prepare(
        `
      SELECT
        project_key,
        MAX(enterprise_id) AS enterprise_id,
        MAX(project_name) AS project_name,
        MAX(git_repo) AS git_repo,
        MAX(git_branch) AS git_branch,
        COUNT(*) AS total_events,
        COUNT(DISTINCT NULLIF(session_id, '')) AS total_sessions,
        COUNT(DISTINCT NULLIF(employee_id, '')) AS active_employees,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd,
        MAX(timestamp) AS last_activity_at
      FROM events
      WHERE ${tc.sql} AND ${fc.sql}
      GROUP BY project_key
      ORDER BY last_activity_at DESC
    `
      )
      .all(...tc.params, ...fc.params);

    const contribRows = db
      .prepare(
        `
      SELECT
        project_key,
        employee_id,
        MAX(employee_name) AS employee_name,
        MAX(department) AS department,
        COUNT(*) AS total_events,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        MAX(timestamp) AS last_activity_at
      FROM events
      WHERE ${tc.sql} AND ${fc.sql}
      GROUP BY project_key, employee_id
      ORDER BY total_events DESC, total_tokens DESC
    `
      )
      .all(...tc.params, ...fc.params);

    const contribsByProj = new Map();
    for (const c of contribRows) {
      if (!contribsByProj.has(c.project_key)) {
        contribsByProj.set(c.project_key, []);
      }
      contribsByProj.get(c.project_key).push({
        employee_id: c.employee_id,
        employee_name: c.employee_name,
        department: c.department,
        total_events: Number(c.total_events || 0),
        total_tokens: Number(c.total_tokens || 0),
        last_activity_at: c.last_activity_at
      });
    }

    const agentRows = db
      .prepare(
        `
      SELECT DISTINCT project_key, agent_type
      FROM events
      WHERE ${tc.sql} AND ${fc.sql}
      ORDER BY project_key, agent_type ASC
    `
      )
      .all(...tc.params, ...fc.params);

    const agentsByProj = new Map();
    for (const a of agentRows) {
      if (!agentsByProj.has(a.project_key)) {
        agentsByProj.set(a.project_key, []);
      }
      agentsByProj.get(a.project_key).push(a.agent_type);
    }

    const rawEvents = db
      .prepare(
        `
      SELECT
        department,
        department_id,
        enterprise_id,
        employee_id,
        employee_name,
        project_key,
        project_name,
        git_branch,
        agent_type,
        session_id,
        model,
        SUBSTR(prompt, 1, 200) AS prompt_head,
        SUBSTR(work_summary, 1, 180) AS work_summary_head,
        SUBSTR(response_summary, 1, 200) AS response_head,
        total_tokens,
        estimated_cost_usd,
        timestamp,
        CASE WHEN json_valid(raw_meta_json) THEN COALESCE(json_extract(raw_meta_json, '$.conversation_title'), '') ELSE '' END AS conv_title,
        CASE WHEN json_valid(raw_meta_json) THEN COALESCE(NULLIF(json_extract(raw_meta_json, '$.parent_conversation_id'), ''), NULLIF(json_extract(raw_meta_json, '$.parent_thread_id'), ''), '') ELSE '' END AS parent_session_id
      FROM events
      WHERE ${tc.sql} AND ${fc.sql}
      ORDER BY timestamp DESC
    `
      )
      .all(...tc.params, ...fc.params);

    // Pass 1: build per-project parent map for subagent folding and capture latest project summaries/names.
    const parentMapByProj = new Map();
    const latestInfoByProj = new Map();
    for (const r of rawEvents) {
      if (!latestInfoByProj.has(r.project_key)) {
        latestInfoByProj.set(r.project_key, {
          project_name: r.project_name,
          latest_summary: ''
        });
      }
      const pInfo = latestInfoByProj.get(r.project_key);
      if (!pInfo.latest_summary && (r.work_summary_head || r.response_head || r.prompt_head)) {
        pInfo.latest_summary = deriveWorkSummary(r.work_summary_head, r.prompt_head, r.response_head);
      }
      if (r.session_id && r.parent_session_id) {
        let pm = parentMapByProj.get(r.project_key);
        if (!pm) {
          pm = new Map();
          parentMapByProj.set(r.project_key, pm);
        }
        if (!pm.has(r.session_id) && r.parent_session_id !== r.session_id) {
          pm.set(r.session_id, r.parent_session_id);
        }
      }
    }

    // Pass 2: build folded session counts, project_tree_rows, and project_session_rows in one linear scan.
    const effectiveSessByProj = new Map();
    const treeBucketMap = new Map();
    const sessionBucketMap = new Map();

    for (const r of rawEvents) {
      const dept = r.department || tr('未分配部门', 'Unassigned');
      const empId = r.employee_id || '';
      const agentType = r.agent_type || 'unknown';
      const parentMap = parentMapByProj.get(r.project_key);
      const effSid = r.session_id ? resolveEffectiveSessionId(r.session_id, parentMap) : '';

      if (effSid) {
        let pSet = effectiveSessByProj.get(r.project_key);
        if (!pSet) {
          pSet = new Set();
          effectiveSessByProj.set(r.project_key, pSet);
        }
        pSet.add(effSid);
      }

      const tKey = `${dept}\0${empId}\0${r.project_key}\0${agentType}`;
      let tb = treeBucketMap.get(tKey);
      if (!tb) {
        tb = {
          department: dept,
          department_id: r.department_id || '',
          enterprise_id: r.enterprise_id || '',
          employee_id: empId,
          employee_name: r.employee_name || empId || tr('未知成员', 'Unknown Member'),
          project_key: r.project_key,
          project_name: resolveAlias(r.project_key, r.enterprise_id, r.project_name || r.project_key),
          git_branch: r.git_branch || '',
          agent_type: agentType,
          total_events: 0,
          sessionSet: new Set(),
          total_tokens: 0,
          estimated_cost_usd: 0,
          last_activity_at: r.timestamp
        };
        treeBucketMap.set(tKey, tb);
      }
      tb.total_events += 1;
      tb.total_tokens += Number(r.total_tokens || 0);
      tb.estimated_cost_usd = roundUsd(tb.estimated_cost_usd + Number(r.estimated_cost_usd || 0));
      if (!tb.git_branch && r.git_branch) {
        tb.git_branch = r.git_branch;
      }
      if (effSid) {
        tb.sessionSet.add(effSid);
      }

      if (!effSid) {
        continue;
      }

      const sKey = `${dept}\0${empId}\0${r.project_key}\0${agentType}\0${effSid}`;
      let sb = sessionBucketMap.get(sKey);
      if (!sb) {
        sb = {
          department: dept,
          department_id: r.department_id || '',
          employee_id: empId,
          employee_name: r.employee_name || empId || tr('未知成员', 'Unknown Member'),
          project_key: r.project_key,
          project_name: resolveAlias(r.project_key, r.enterprise_id, r.project_name || r.project_key),
          agent_type: agentType,
          session_id: effSid,
          model: r.model || '',
          total_events: 0,
          total_tokens: 0,
          estimated_cost_usd: 0,
          first_activity_at: r.timestamp,
          last_activity_at: r.timestamp,
          parent_conv_title: '',
          any_conv_title: '',
          parent_earliest_prompt: '',
          earliest_prompt: '',
          earliest_summary: ''
        };
        sessionBucketMap.set(sKey, sb);
      }

      sb.total_events += 1;
      sb.total_tokens += Number(r.total_tokens || 0);
      sb.estimated_cost_usd = roundUsd(sb.estimated_cost_usd + Number(r.estimated_cost_usd || 0));
      if (r.timestamp && r.timestamp < sb.first_activity_at) {
        sb.first_activity_at = r.timestamp;
      }
      if (!sb.model && r.model) {
        sb.model = r.model;
      }
      const isRootRow = r.session_id === effSid;
      const convTitle = formatTitleSnippet(r.conv_title);
      if (convTitle) {
        if (isRootRow && !sb.parent_conv_title) sb.parent_conv_title = convTitle;
        if (!sb.any_conv_title) sb.any_conv_title = convTitle;
      }
      const promptSnippet = formatTitleSnippet(r.prompt_head);
      if (promptSnippet) {
        if (isRootRow) sb.parent_earliest_prompt = promptSnippet;
        sb.earliest_prompt = promptSnippet;
      }
      const summarySnippet = formatTitleSnippet(deriveWorkSummary(r.work_summary_head, '', r.response_head));
      if (summarySnippet) {
        sb.earliest_summary = summarySnippet;
      }
    }

    const projects = projectRows.map((row) => {
      const pInfo = latestInfoByProj.get(row.project_key);
      const rawProjectName = pInfo?.project_name || row.project_name || row.project_key;
      const foldedSessionCount = effectiveSessByProj.get(row.project_key)?.size;
      return {
        project_key: row.project_key,
        project_name: resolveAlias(row.project_key, row.enterprise_id, rawProjectName),
        git_repo: row.git_repo || '',
        git_branch: row.git_branch || '',
        total_events: Number(row.total_events || 0),
        total_sessions: foldedSessionCount ?? Number(row.total_sessions || 0),
        active_employees: Number(row.active_employees || 0),
        contributors: contribsByProj.get(row.project_key) || [],
        agents_used: agentsByProj.get(row.project_key) || [],
        total_tokens: Number(row.total_tokens || 0),
        estimated_cost_usd: roundUsd(row.estimated_cost_usd),
        last_activity_at: row.last_activity_at,
        latest_summary: pInfo?.latest_summary || ''
      };
    });

    const project_tree_rows = Array.from(treeBucketMap.values())
      .map(({ enterprise_id, sessionSet, ...rest }) => ({
        ...rest,
        total_sessions: sessionSet.size
      }))
      .sort((a, b) => (b.last_activity_at || '').localeCompare(a.last_activity_at || '') || b.total_tokens - a.total_tokens);

    const project_session_rows = Array.from(sessionBucketMap.values())
      .map(({ parent_conv_title, any_conv_title, parent_earliest_prompt, earliest_prompt, earliest_summary, ...rest }) => ({
        ...rest,
        session_title:
          parent_conv_title ||
          any_conv_title ||
          parent_earliest_prompt ||
          earliest_prompt ||
          earliest_summary ||
          tr(`会话 ${String(rest.session_id || '').slice(0, 8)}`, `Session ${String(rest.session_id || '').slice(0, 8)}`)
      }))
      .sort((a, b) => (b.last_activity_at || '').localeCompare(a.last_activity_at || '') || b.total_tokens - a.total_tokens);

    return {
      days: win.days,
      start_date: win.startDate,
      end_date: win.endDate,
      projects,
      project_tree_rows,
      project_session_rows
    };
  }

  function resolveProjectKey(projectQuery, timeClause, scope) {
    const query = String(projectQuery || '').trim();
    if (!query) {
      return null;
    }
    const sc = buildScopeClause(scope);

    const exact = db
      .prepare(
        `
      SELECT project_key FROM events
      WHERE ${timeClause.sql} AND ${sc.sql}
        AND (project_key = ? OR lower(project_key) = lower(?) OR lower(project_name) = lower(?))
      ORDER BY timestamp DESC
      LIMIT 1
    `
      )
      .get(...timeClause.params, ...sc.params, query, query, query);
    if (exact?.project_key) {
      return exact.project_key;
    }

    const aliasExact = db
      .prepare(
        `
      SELECT project_key FROM events
      WHERE ${timeClause.sql} AND ${sc.sql}
        AND EXISTS (
          SELECT 1 FROM project_aliases pa
          WHERE pa.enterprise_id = events.enterprise_id
            AND pa.project_key = events.project_key
            AND lower(pa.display_name) = lower(?)
        )
      ORDER BY timestamp DESC
      LIMIT 1
    `
      )
      .get(...timeClause.params, ...sc.params, query);
    if (aliasExact?.project_key) {
      return aliasExact.project_key;
    }

    const likePattern = `%${escapeLike(query.toLowerCase())}%`;
    const fuzzy = db
      .prepare(
        `
      SELECT project_key FROM events
      WHERE ${timeClause.sql} AND ${sc.sql} AND (
        lower(project_key) LIKE ? ESCAPE '\\'
        OR lower(project_name) LIKE ? ESCAPE '\\'
        OR lower(git_repo) LIKE ? ESCAPE '\\'
      )
      ORDER BY timestamp DESC
      LIMIT 1
    `
      )
      .get(...timeClause.params, ...sc.params, likePattern, likePattern, likePattern);

    return fuzzy?.project_key || null;
  }

  function getProjectTimeline(
    projectQuery,
    {
      days = 7,
      startDate = '',
      endDate = '',
      tzOffsetMin = 0,
      limit = 50,
      department = '',
      departmentId = '',
      employeeId = '',
      model = '',
      agent = '',
      sessionId = '',
      scope
    } = {}
  ) {
    const win = resolveDateWindow({ days, startDate, endDate, tzOffsetMin });
    const tc = buildTimeClause(win);
    const safeLimit = clampInt(limit, 50, 1, 500);
    const projectKey = resolveProjectKey(projectQuery, tc, scope);
    if (!projectKey) {
      return null;
    }
    const fc = buildAnalyticsFilterClause({ scope, department, departmentId, employeeId, model, agent });
    const resolveAlias = loadProjectAliasLookup(scope);

    const agg = db
      .prepare(
        `
      SELECT
        project_key,
        MAX(enterprise_id) AS enterprise_id,
        MAX(project_name) AS project_name,
        MAX(workspace_path) AS workspace_path,
        MAX(git_repo) AS git_repo,
        MAX(git_branch) AS git_branch,
        COUNT(*) AS total_events,
        COUNT(DISTINCT NULLIF(session_id, '')) AS total_sessions,
        COUNT(DISTINCT NULLIF(employee_id, '')) AS active_employees,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd,
        MIN(timestamp) AS first_activity_at,
        MAX(timestamp) AS last_activity_at
      FROM events
      WHERE ${tc.sql} AND ${fc.sql} AND project_key = ?
    `
      )
      .get(...tc.params, ...fc.params, projectKey);

    const allRows = db
      .prepare(
        `
      SELECT *
      FROM events
      WHERE ${tc.sql} AND ${fc.sql} AND project_key = ?
      ORDER BY timestamp DESC
    `
      )
      .all(...tc.params, ...fc.params, projectKey);

    if (!allRows.length) {
      return null;
    }

    const parentMap = new Map();
    for (const row of allRows) {
      const sid = String(row.session_id || '').trim();
      if (!sid || parentMap.has(sid)) continue;
      const meta = safeJsonParse(row.raw_meta_json, {});
      const parentId = String(meta?.parent_conversation_id || meta?.parent_thread_id || '').trim();
      if (parentId && parentId !== sid) {
        parentMap.set(sid, parentId);
      }
    }

    const sessionBuckets = new Map();
    for (const row of allRows) {
      const rawSid = String(row.session_id || '').trim();
      const sid = rawSid ? resolveEffectiveSessionId(rawSid, parentMap) : '';
      const sKey = sid || `__event:${row.event_uid}`;
      let sb = sessionBuckets.get(sKey);
      if (!sb) {
        sb = {
          session_id: sid,
          agent_type: row.agent_type || 'unknown',
          agents_used: new Set(),
          employee_id: row.employee_id || '',
          employee_name: row.employee_name || row.employee_id || tr('未知成员', 'Unknown Member'),
          department: row.department || tr('未分配部门', 'Unassigned'),
          model: row.model || '',
          total_events: 0,
          total_tokens: 0,
          estimated_cost_usd: 0,
          first_activity_at: row.timestamp,
          last_activity_at: row.timestamp,
          latest_summary: '',
          rows: [],
          rootRows: []
        };
        sessionBuckets.set(sKey, sb);
      }
      sb.total_events += 1;
      sb.total_tokens += Number(row.total_tokens || 0);
      sb.estimated_cost_usd = roundUsd(sb.estimated_cost_usd + Number(row.estimated_cost_usd || 0));
      if (row.agent_type) {
        sb.agents_used.add(row.agent_type);
      }
      if (!sb.model && row.model) {
        sb.model = row.model;
      }
      if (row.timestamp && row.timestamp < sb.first_activity_at) {
        sb.first_activity_at = row.timestamp;
      }
      if (rawSid === sid || !sb.latest_summary) {
        const s = deriveWorkSummary(row.work_summary, row.prompt, row.response_summary);
        if (s && (!sb.latest_summary || rawSid === sid)) {
          sb.latest_summary = s;
        }
      }
      sb.rows.push(row);
      if (rawSid === sid) {
        sb.rootRows.push(row);
      }
    }

    const sessions = Array.from(sessionBuckets.values())
      .map(({ rows: sbRows, rootRows, agents_used, ...rest }) => ({
        ...rest,
        agents_used: Array.from(agents_used).sort(),
        title: deriveSessionTitle(rootRows.length > 0 ? rootRows : sbRows, rest.session_id)
      }))
      .sort((a, b) => (b.last_activity_at || '').localeCompare(a.last_activity_at || '') || b.total_tokens - a.total_tokens);

    const targetSessionId = String(sessionId || '').trim();
    const activeRows = targetSessionId
      ? allRows.filter((r) => {
          const sid = String(r.session_id || '').trim();
          return sid === targetSessionId || resolveEffectiveSessionId(sid, parentMap) === targetSessionId;
        })
      : allRows;
    const selected_session = targetSessionId
      ? (sessions.find((s) => s.session_id === targetSessionId) || null)
      : null;

    const contributorMap = new Map();
    const fileMap = new Map();
    const summarySnippets = [];

    let scopedTokens = 0;
    let scopedInput = 0;
    let scopedOutput = 0;
    let scopedCacheRead = 0;
    let scopedCacheCreate = 0;
    let scopedReasoning = 0;
    let scopedCost = 0;
    const scopedEmployees = new Set();

    for (const row of activeRows) {
      scopedTokens += Number(row.total_tokens || 0);
      scopedInput += Number(row.input_tokens || 0);
      scopedOutput += Number(row.output_tokens || 0);
      scopedCacheRead += Number(row.cache_read_tokens || 0);
      scopedCacheCreate += Number(row.cache_creation_tokens || 0);
      scopedReasoning += Number(row.reasoning_tokens || 0);
      scopedCost = roundUsd(scopedCost + Number(row.estimated_cost_usd || 0));
      if (row.employee_id) {
        scopedEmployees.add(row.employee_id);
      }

      const summary = deriveWorkSummary(row.work_summary, row.prompt, row.response_summary);
      if (summary && summarySnippets.length < 5) {
        summarySnippets.push(`${row.employee_name}: ${summary}`);
      }

      const empKey = row.employee_id || row.employee_name || 'unknown';
      if (!contributorMap.has(empKey)) {
        contributorMap.set(empKey, {
          employee_id: row.employee_id,
          employee_name: row.employee_name,
          email: row.employee_email,
          department: row.department,
          total_events: 0,
          total_tokens: 0,
          estimated_cost_usd: 0,
          agents_used: new Set(),
          last_activity_at: row.timestamp,
          latest_summary: summary
        });
      }
      const c = contributorMap.get(empKey);
      c.total_events += 1;
      c.total_tokens += Number(row.total_tokens || 0);
      c.estimated_cost_usd = roundUsd(c.estimated_cost_usd + Number(row.estimated_cost_usd || 0));
      if (row.agent_type) {
        c.agents_used.add(row.agent_type);
      }
      if (!c.latest_summary && summary) {
        c.latest_summary = summary;
      }

      const files = safeJsonParse(row.files_touched_json, []);
      for (const filePath of files) {
        if (!fileMap.has(filePath)) {
          fileMap.set(filePath, {
            path: filePath,
            touch_count: 0,
            last_touched_at: row.timestamp,
            contributors: new Set()
          });
        }
        const f = fileMap.get(filePath);
        f.touch_count += 1;
        if (row.timestamp > f.last_touched_at) {
          f.last_touched_at = row.timestamp;
        }
        if (row.employee_name) {
          f.contributors.add(row.employee_name);
        }
      }
    }

    const contributors = Array.from(contributorMap.values())
      .map((c) => ({
        ...c,
        agents_used: Array.from(c.agents_used).sort()
      }))
      .sort((a, b) => b.total_events - a.total_events || b.total_tokens - a.total_tokens);

    const files_touched = Array.from(fileMap.values())
      .map((f) => ({
        path: f.path,
        touch_count: f.touch_count,
        last_touched_at: f.last_touched_at,
        contributors: Array.from(f.contributors)
      }))
      .sort((a, b) => b.touch_count - a.touch_count || b.last_touched_at.localeCompare(a.last_touched_at));

    const refRow = activeRows[0] || allRows[0];
    const oldestActiveRow = activeRows[activeRows.length - 1] || allRows[allRows.length - 1];
    const latest_summary = activeRows[0]
      ? deriveWorkSummary(refRow.work_summary, refRow.prompt, refRow.response_summary)
      : '';

    const rawProjName = allRows[0].project_name || agg.project_name || agg.project_key;
    const entId = allRows[0].enterprise_id || agg.enterprise_id || '';
    const resolvedProjName = resolveAlias(agg.project_key, entId, rawProjName);
    const effectiveLimit = targetSessionId ? clampInt(Math.max(safeLimit, 200), 200, 1, 500) : safeLimit;

    return {
      days: win.days,
      start_date: win.startDate,
      end_date: win.endDate,
      project: {
        project_key: agg.project_key,
        project_name: resolvedProjName,
        workspace_path: refRow.workspace_path || agg.workspace_path || '',
        git_repo: refRow.git_repo || agg.git_repo || '',
        git_branch: refRow.git_branch || agg.git_branch || '',
        total_events: targetSessionId ? activeRows.length : Number(agg.total_events || 0),
        total_sessions: sessions.length || Number(agg.total_sessions || 0),
        active_employees: targetSessionId ? scopedEmployees.size : Number(agg.active_employees || 0),
        total_tokens: targetSessionId ? scopedTokens : Number(agg.total_tokens || 0),
        input_tokens: targetSessionId ? scopedInput : Number(agg.input_tokens || 0),
        output_tokens: targetSessionId ? scopedOutput : Number(agg.output_tokens || 0),
        cache_read_tokens: targetSessionId ? scopedCacheRead : Number(agg.cache_read_tokens || 0),
        cache_creation_tokens: targetSessionId ? scopedCacheCreate : Number(agg.cache_creation_tokens || 0),
        reasoning_tokens: targetSessionId ? scopedReasoning : Number(agg.reasoning_tokens || 0),
        estimated_cost_usd: targetSessionId ? scopedCost : roundUsd(agg.estimated_cost_usd),
        first_activity_at: targetSessionId ? (oldestActiveRow?.timestamp || null) : agg.first_activity_at,
        last_activity_at: targetSessionId ? (activeRows[0]?.timestamp || null) : agg.last_activity_at,
        latest_summary,
        progress_summary: summarySnippets.join('；')
      },
      selected_session,
      sessions,
      contributors,
      files_touched,
      events: activeRows.slice(0, effectiveLimit).map((r) => {
        const ev = deserializeEventRow(r);
        ev.project_name = resolveAlias(ev.project_key, r.enterprise_id, ev.project_name);
        return ev;
      })
    };
  }

  function listEmployees({
    days = 7,
    startDate = '',
    endDate = '',
    tzOffsetMin = 0,
    department = '',
    departmentId = '',
    employeeId = '',
    model = '',
    agent = '',
    scope
  } = {}) {
    const win = resolveDateWindow({ days, startDate, endDate, tzOffsetMin });
    const tc = buildTimeClause(win);
    const fc = buildAnalyticsFilterClause({ scope, department, departmentId, employeeId, model, agent });
    const resolveAlias = loadProjectAliasLookup(scope);

    const deptRows = db
      .prepare(
        `
      SELECT DISTINCT department
      FROM events
      WHERE ${tc.sql} AND ${fc.sc.sql} AND department != ''
      ORDER BY department ASC
    `
      )
      .all(...tc.params, ...fc.sc.params);
    const departments = deptRows.map((d) => d.department);

    const empRows = db
      .prepare(
        `
      SELECT
        employee_id,
        MAX(employee_name) AS employee_name,
        MAX(department) AS department,
        MAX(employee_email) AS email,
        COUNT(*) AS total_events,
        COUNT(DISTINCT NULLIF(session_id, '')) AS total_sessions,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd,
        COUNT(DISTINCT NULLIF(project_key, '')) AS projects_count,
        MAX(timestamp) AS last_activity_at
      FROM events
      WHERE ${tc.sql} AND ${fc.sql}
      GROUP BY employee_id
      ORDER BY total_tokens DESC, total_events DESC
    `
      )
      .all(...tc.params, ...fc.params);

    const agentsStmt = db.prepare(`
      SELECT DISTINCT agent_type
      FROM events
      WHERE ${tc.sql} AND ${fc.sql} AND employee_id = ?
      ORDER BY agent_type ASC
    `);

    const projStmt = db.prepare(`
      SELECT project_key, MAX(enterprise_id) AS enterprise_id, MAX(project_name) AS project_name, COUNT(*) AS total_events
      FROM events
      WHERE ${tc.sql} AND ${fc.sql} AND employee_id = ?
      GROUP BY project_key
      ORDER BY total_events DESC
    `);

    const latestStmt = db.prepare(`
      SELECT work_summary, prompt, response_summary, employee_name, department, employee_email
      FROM events
      WHERE ${tc.sql} AND ${fc.sql} AND employee_id = ?
      ORDER BY timestamp DESC
      LIMIT 5
    `);

    const employees = empRows.map((row) => {
      const recent = latestStmt.all(...tc.params, ...fc.params, row.employee_id);
      const firstWithSummary = recent.find((r) => r.work_summary || r.response_summary || r.prompt);
      const latest_summary = firstWithSummary
        ? deriveWorkSummary(
            firstWithSummary.work_summary,
            firstWithSummary.prompt,
            firstWithSummary.response_summary
          )
        : '';

      return {
        employee_id: row.employee_id,
        employee_name: recent[0]?.employee_name || row.employee_name || row.employee_id,
        department: recent[0]?.department || row.department || tr('未分组', 'Unassigned'),
        email: recent[0]?.employee_email || row.email || '',
        total_events: Number(row.total_events || 0),
        total_sessions: Number(row.total_sessions || 0),
        total_tokens: Number(row.total_tokens || 0),
        estimated_cost_usd: roundUsd(row.estimated_cost_usd),
        agents_used: agentsStmt.all(...tc.params, ...fc.params, row.employee_id).map((a) => a.agent_type),
        projects_count: Number(row.projects_count || 0),
        projects: projStmt.all(...tc.params, ...fc.params, row.employee_id).map((p) => ({
          project_key: p.project_key,
          project_name: resolveAlias(p.project_key, p.enterprise_id, p.project_name || p.project_key),
          total_events: Number(p.total_events || 0)
        })),
        last_activity_at: row.last_activity_at,
        latest_summary
      };
    });

    return {
      days: win.days,
      start_date: win.startDate,
      end_date: win.endDate,
      department: fc.department,
      department_id: fc.departmentId,
      employee_id: fc.employeeId,
      model: fc.model,
      departments,
      employees
    };
  }

  function resolveEmployeeId(employeeQuery, timeClause, scope) {
    const query = String(employeeQuery || '').trim();
    if (!query) {
      return null;
    }
    const sc = buildScopeClause(scope);

    const exact = db
      .prepare(
        `
      SELECT employee_id FROM events
      WHERE ${timeClause.sql} AND ${sc.sql} AND (
        employee_id = ?
        OR lower(employee_id) = lower(?)
        OR lower(employee_name) = lower(?)
        OR lower(employee_email) = lower(?)
      )
      ORDER BY timestamp DESC
      LIMIT 1
    `
      )
      .get(...timeClause.params, ...sc.params, query, query, query, query);
    if (exact?.employee_id) {
      return exact.employee_id;
    }

    const likePattern = `%${escapeLike(query.toLowerCase())}%`;
    const fuzzy = db
      .prepare(
        `
      SELECT employee_id FROM events
      WHERE ${timeClause.sql} AND ${sc.sql} AND (
        lower(employee_id) LIKE ? ESCAPE '\\'
        OR lower(employee_name) LIKE ? ESCAPE '\\'
        OR lower(employee_email) LIKE ? ESCAPE '\\'
      )
      ORDER BY timestamp DESC
      LIMIT 1
    `
      )
      .get(...timeClause.params, ...sc.params, likePattern, likePattern, likePattern);

    return fuzzy?.employee_id || null;
  }

  function getEmployeeActivity(
    employeeQuery,
    {
      days = 7,
      startDate = '',
      endDate = '',
      tzOffsetMin = 0,
      limit = 50,
      department = '',
      departmentId = '',
      employeeId: filterEmpId = '',
      model = '',
      agent = '',
      scope
    } = {}
  ) {
    const win = resolveDateWindow({ days, startDate, endDate, tzOffsetMin });
    const tc = buildTimeClause(win);
    const safeLimit = clampInt(limit, 50, 1, 500);
    const employeeId = resolveEmployeeId(employeeQuery, tc, scope);
    if (!employeeId) {
      return null;
    }
    const fc = buildAnalyticsFilterClause({
      scope,
      department,
      departmentId,
      employeeId: filterEmpId,
      model,
      agent
    });
    const resolveAlias = loadProjectAliasLookup(scope);

    const agg = db
      .prepare(
        `
      SELECT
        employee_id,
        MAX(employee_name) AS employee_name,
        MAX(employee_email) AS email,
        MAX(department) AS department,
        COUNT(*) AS total_events,
        COUNT(DISTINCT NULLIF(session_id, '')) AS total_sessions,
        COUNT(DISTINCT NULLIF(project_key, '')) AS projects_count,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd,
        MAX(timestamp) AS last_activity_at
      FROM events
      WHERE ${tc.sql} AND ${fc.sql} AND employee_id = ?
    `
      )
      .get(...tc.params, ...fc.params, employeeId);

    const allRows = db
      .prepare(
        `
      SELECT *
      FROM events
      WHERE ${tc.sql} AND ${fc.sql} AND employee_id = ?
      ORDER BY timestamp DESC
    `
      )
      .all(...tc.params, ...fc.params, employeeId);

    if (!allRows.length) {
      return null;
    }

    const agentsUsed = new Set();
    const projectMap = new Map();

    for (const row of allRows) {
      if (row.agent_type) {
        agentsUsed.add(row.agent_type);
      }
      const pKey = row.project_key || 'general';
      const summary = deriveWorkSummary(row.work_summary, row.prompt, row.response_summary);
      if (!projectMap.has(pKey)) {
        projectMap.set(pKey, {
          project_key: pKey,
          project_name: resolveAlias(pKey, row.enterprise_id, row.project_name || pKey),
          total_events: 0,
          total_tokens: 0,
          estimated_cost_usd: 0,
          last_activity_at: row.timestamp,
          latest_summary: summary
        });
      }
      const p = projectMap.get(pKey);
      p.total_events += 1;
      p.total_tokens += Number(row.total_tokens || 0);
      p.estimated_cost_usd = roundUsd(p.estimated_cost_usd + Number(row.estimated_cost_usd || 0));
      if (!p.latest_summary && summary) {
        p.latest_summary = summary;
      }
    }

    const latestRow = allRows[0];
    const latest_summary = deriveWorkSummary(
      latestRow.work_summary,
      latestRow.prompt,
      latestRow.response_summary
    );

    return {
      days: win.days,
      start_date: win.startDate,
      end_date: win.endDate,
      employee: {
        employee_id: agg.employee_id,
        employee_name: latestRow.employee_name || agg.employee_name || agg.employee_id,
        email: latestRow.employee_email || agg.email || '',
        department: latestRow.department || agg.department || tr('未分组', 'Unassigned'),
        total_events: Number(agg.total_events || 0),
        total_sessions: Number(agg.total_sessions || 0),
        projects_count: Number(agg.projects_count || 0),
        total_tokens: Number(agg.total_tokens || 0),
        input_tokens: Number(agg.input_tokens || 0),
        output_tokens: Number(agg.output_tokens || 0),
        cache_read_tokens: Number(agg.cache_read_tokens || 0),
        cache_creation_tokens: Number(agg.cache_creation_tokens || 0),
        reasoning_tokens: Number(agg.reasoning_tokens || 0),
        estimated_cost_usd: roundUsd(agg.estimated_cost_usd),
        agents_used: Array.from(agentsUsed).sort(),
        last_activity_at: agg.last_activity_at,
        latest_summary
      },
      projects: Array.from(projectMap.values()).sort(
        (a, b) => b.last_activity_at.localeCompare(a.last_activity_at)
      ),
      events: allRows.slice(0, safeLimit).map((r) => {
        const ev = deserializeEventRow(r);
        ev.project_name = resolveAlias(ev.project_key, r.enterprise_id, ev.project_name);
        return ev;
      })
    };
  }

  function searchEvents({ q = '', project = '', employee = '', agent = '', department = '', model = '', days = 7, limit = 50, scope, mineOnly = false, user = null } = {}) {
    const { days: safeDays, cutoffIso } = getWindowCutoff(days);
    const safeLimit = clampInt(limit, 50, 1, 500);
    const fc = buildAnalyticsFilterClause({ scope, department, model, mineOnly, user });
    const qualifiedFcSql = fc.sql.replace(
      /\b(enterprise_id|department_id|department|employee_id|employee_name|employee_email|model|agent_type|project_key|project_name)\b/g,
      'events.$1'
    );
    const resolveAlias = loadProjectAliasLookup(scope);

    const conditions = ['events.timestamp >= ?', qualifiedFcSql];
    const params = [cutoffIso, ...fc.params];

    const projectTrim = String(project || '').trim().toLowerCase();
    if (projectTrim) {
      const pat = `%${escapeLike(projectTrim)}%`;
      conditions.push(
        `(lower(events.project_key) LIKE ? ESCAPE '\\' OR lower(events.project_name) LIKE ? ESCAPE '\\')`
      );
      params.push(pat, pat);
    }

    const employeeTrim = String(employee || '').trim().toLowerCase();
    if (employeeTrim) {
      const pat = `%${escapeLike(employeeTrim)}%`;
      conditions.push(
        `(lower(events.employee_id) LIKE ? ESCAPE '\\' OR lower(events.employee_name) LIKE ? ESCAPE '\\' OR lower(events.employee_email) LIKE ? ESCAPE '\\')`
      );
      params.push(pat, pat, pat);
    }

    const agentTrim = String(agent || '').trim();
    if (agentTrim) {
      conditions.push('events.agent_type = ?');
      params.push(agentTrim);
    }

    const qRaw = String(q || '').trim();
    const ftsQuery = qRaw && ftsCaps.eventsFts ? buildFts5TrigramQuery(qRaw) : null;
    let searchEngine = 'like';
    let countRow;
    let rows;

    if (ftsQuery) {
      try {
        searchEngine = 'fts5';
        const ftsWhere = ['events_fts MATCH ?', ...conditions].join(' AND ');
        const ftsParams = [ftsQuery, ...params];
        countRow = db
          .prepare(`SELECT COUNT(*) AS total FROM events_fts JOIN events ON events.event_uid = events_fts.event_uid WHERE ${ftsWhere}`)
          .get(...ftsParams);
        rows = db
          .prepare(
            `SELECT events.*, snippet(events_fts, -1, '', '', '…', 64) AS fts_snippet
             FROM events_fts
             JOIN events ON events.event_uid = events_fts.event_uid
             WHERE ${ftsWhere}
             ORDER BY bm25(events_fts), events.timestamp DESC
             LIMIT ?`
          )
          .all(...ftsParams, safeLimit);
      } catch {
        searchEngine = 'like';
      }
    }

    if (!rows) {
      const likeConds = [...conditions];
      const likeParams = [...params];
      const qTrim = qRaw.toLowerCase();
      if (qTrim) {
        const pat = `%${escapeLike(qTrim)}%`;
        likeConds.push(
          `(lower(events.prompt) LIKE ? ESCAPE '\\' OR lower(events.response_summary) LIKE ? ESCAPE '\\' OR lower(events.work_summary) LIKE ? ESCAPE '\\' OR lower(events.project_name) LIKE ? ESCAPE '\\' OR lower(events.employee_name) LIKE ? ESCAPE '\\' OR lower(events.files_touched_json) LIKE ? ESCAPE '\\' OR lower(events.model) LIKE ? ESCAPE '\\')`
        );
        likeParams.push(pat, pat, pat, pat, pat, pat, pat);
      }
      const whereSql = likeConds.join(' AND ');
      countRow = db
        .prepare(`SELECT COUNT(*) AS total FROM events WHERE ${whereSql}`)
        .get(...likeParams);
      rows = db
        .prepare(`SELECT * FROM events WHERE ${whereSql} ORDER BY events.timestamp DESC LIMIT ?`)
        .all(...likeParams, safeLimit);
    }

    return {
      days: safeDays,
      search_engine: searchEngine,
      total: Number(countRow?.total || 0),
      events: rows.map((r) => {
        const ev = deserializeEventRow(r);
        ev.project_name = resolveAlias(ev.project_key, r.enterprise_id, ev.project_name);
        const rawSnippet = String(r.fts_snippet || '').trim();
        const firstNeedle = qRaw.split(/\s+/).find(Boolean) || '';
        ev.snippet =
          rawSnippet && (!firstNeedle || rawSnippet.toLowerCase().includes(firstNeedle.toLowerCase()))
            ? rawSnippet
            : buildPlainSnippet([ev.work_summary, ev.prompt, ev.response_summary, (ev.files_touched || []).join(' ')], qRaw);
        return ev;
      })
    };
  }

  function normalizeKnowledgeVisibility(raw, { hasDepartment = false, hasShare = false, hasAuthor = false } = {}) {
    const v = String(raw || '').trim().toLowerCase();
    if (v === 'private') return hasAuthor ? 'private' : 'enterprise';
    if (v === 'share') return hasShare ? 'share' : (hasAuthor ? 'private' : 'enterprise');
    if (v === 'department') return hasDepartment ? 'department' : (hasAuthor ? 'private' : 'enterprise');
    if (v === 'enterprise') return 'enterprise';
    if (hasShare) return 'share';
    return 'enterprise';
  }

  function serializeKnowledgeVisibility(raw) {
    const v = String(raw || '').trim().toLowerCase();
    if (v === 'private' || v === 'share' || v === 'department') return v;
    return 'enterprise';
  }

  function serializeKnowledgeRow(row) {
    if (!row) return null;
    const catKey = normalizeKnowledgeCategory(row.category);
    const catMeta = KNOWLEDGE_CATEGORIES[catKey];
    const tags = parseKnowledgeTags(row.tags_json);
    const summary = String(row.summary || '').trim();
    const content = String(row.content || '').trim();
    return {
      id: row.id,
      enterprise_id: row.enterprise_id,
      department_id: row.department_id || '',
      project_key: row.project_key || '',
      project_name: row.project_name || row.project_key || '',
      category: catKey,
      category_label: tr(catMeta.label_zh, catMeta.label_en),
      title: row.title || '',
      summary,
      content,
      tags,
      source_session_id: row.source_session_id || '',
      source_share_id: row.source_share_id || '',
      source_agent_type: row.source_agent_type || '',
      author_user_id: row.author_user_id ? Number(row.author_user_id) : null,
      author_name: row.author_name || '',
      author_department: row.author_department || '',
      visibility: serializeKnowledgeVisibility(row.visibility),
      is_pinned: Boolean(row.is_pinned),
      status: row.status === 'archived' ? 'archived' : 'active',
      created_at: row.created_at,
      updated_at: row.updated_at,
      mcp_prompt: tr(
        `请调用 AgentFlow MCP 工具 search_team_knowledge(query="${row.title}") 读取团队知识「${row.title}」（ID: ${row.id}）作为本次任务上下文。`,
        `Please call AgentFlow MCP tool search_team_knowledge(query="${row.title}") to read team knowledge "${row.title}" (ID: ${row.id}) as context for this task.`
      )
    };
  }

  function getReadableKnowledgeDeptIds(entId, user, scope = null) {
    if (!user?.department_id) return [];
    const ids = new Set(getUserAncestorDepartmentIds(entId, user.department_id));
    if (normalizeRole(user.role) === 'dept_admin') {
      const managed =
        Array.isArray(scope?.departmentIds) && scope.departmentIds.length > 0
          ? scope.departmentIds
          : getDepartmentSubtreeIds(entId, user.department_id);
      for (const did of managed) {
        if (did) ids.add(String(did));
      }
    }
    return Array.from(ids).filter(Boolean);
  }

  function canAccessKnowledgeNote(row, user, scope, shareAuthCache = null) {
    if (!row) return false;
    const role = user?.role || (scope?.role === 'super_admin' ? 'super_admin' : 'employee');
    if (role === 'super_admin') return true;
    const entId = user?.enterprise_id || scope?.enterpriseId || 'ent-default';
    if (row.enterprise_id !== entId) return false;
    if (role === 'org_admin') return true;
    if (user?.id && row.author_user_id && Number(row.author_user_id) === Number(user.id)) return true;

    const vis = serializeKnowledgeVisibility(row.visibility);
    if (vis === 'private') return false;
    if (vis === 'department') {
      return Boolean(
        row.department_id && getReadableKnowledgeDeptIds(entId, user, scope).includes(row.department_id)
      );
    }
    if (vis === 'share') {
      const sid = String(row.source_share_id || '').trim();
      if (!sid) return false;
      if (shareAuthCache && shareAuthCache.has(sid)) {
        return shareAuthCache.get(sid);
      }
      const shRow = db.prepare('SELECT * FROM session_shares WHERE id = ? LIMIT 1').get(sid);
      let allowed = false;
      if (shRow && shRow.status === 'active') {
        const shTargets = db.prepare('SELECT target_type, target_id FROM session_share_targets WHERE share_id = ?').all(sid);
        allowed = isUserAuthorizedForShare(shRow, user, shTargets).allowed;
      }
      if (shareAuthCache) shareAuthCache.set(sid, allowed);
      return allowed;
    }
    return true;
  }

  function canManageKnowledgeNote(row, user, scope = null) {
    if (!row || !user) return false;
    const role = normalizeRole(user.role);
    if (role === 'super_admin') return true;
    if (row.enterprise_id !== user.enterprise_id) return false;
    if (role === 'org_admin') return true;
    if (user.id && row.author_user_id && Number(row.author_user_id) === Number(user.id)) return true;
    if (role === 'dept_admin' && user.department_id && row.department_id) {
      const managed =
        Array.isArray(scope?.departmentIds) && scope.departmentIds.length > 0
          ? scope.departmentIds
          : getDepartmentSubtreeIds(user.enterprise_id, user.department_id);
      return managed.includes(row.department_id);
    }
    return false;
  }

  function listKnowledgeNotes({
    q = '',
    project = '',
    category = '',
    tag = '',
    status = 'active',
    limit = 50,
    offset = 0,
    mineOnly = false,
    user = null,
    scope = null
  } = {}) {
    const safeLimit = clampInt(limit, 50, 1, 200);
    const safeOffset = Math.max(0, Number.parseInt(String(offset || 0), 10) || 0);
    const role = user?.role || (scope?.role === 'super_admin' ? 'super_admin' : 'employee');
    const entId = user?.enterprise_id || scope?.enterpriseId || 'ent-default';

    const conditions = [];
    const params = [];

    if (mineOnly && user) {
      if (role !== 'super_admin') {
        conditions.push('knowledge_notes.enterprise_id = ?');
        params.push(entId);
      } else if (scope?.enterpriseId) {
        conditions.push('knowledge_notes.enterprise_id = ?');
        params.push(scope.enterpriseId);
      }
      const viewerId = Number(user.id || -1);
      const ancestorDepts = getUserAncestorDepartmentIds(entId, user.department_id);
      const shareTargetChecks = ["(st.target_type = 'user' AND st.target_id = ?)"];
      const shareParams = [viewerId, String(viewerId)];
      if (ancestorDepts.length > 0) {
        const ancPh = ancestorDepts.map(() => '?').join(', ');
        shareTargetChecks.push(`(st.target_type = 'department' AND st.target_id IN (${ancPh}))`);
        shareParams.push(...ancestorDepts);
      }
      conditions.push(
        `(knowledge_notes.author_user_id = ? OR (knowledge_notes.visibility = 'share' AND EXISTS (
          SELECT 1 FROM session_shares sh
          WHERE sh.id = knowledge_notes.source_share_id
            AND sh.enterprise_id = knowledge_notes.enterprise_id
            AND sh.status = 'active'
            AND (
              sh.shared_by_user_id = ?
              OR EXISTS (
                SELECT 1 FROM session_share_targets st
                WHERE st.share_id = sh.id
                  AND (${shareTargetChecks.join(' OR ')})
              )
            )
        )))`
      );
      params.push(viewerId, ...shareParams);
    } else if (role !== 'super_admin') {
      conditions.push('knowledge_notes.enterprise_id = ?');
      params.push(entId);
      if (role !== 'org_admin') {
        const viewerId = Number(user?.id || -1);
        const readableDepts = getReadableKnowledgeDeptIds(entId, user, scope);
        const ancestorDepts = getUserAncestorDepartmentIds(entId, user?.department_id);
        const visParts = [
          "knowledge_notes.visibility = 'enterprise'",
          'knowledge_notes.author_user_id = ?'
        ];
        const visParams = [viewerId];

        if (readableDepts.length > 0) {
          const deptPh = readableDepts.map(() => '?').join(', ');
          visParts.push(`(knowledge_notes.visibility = 'department' AND knowledge_notes.department_id IN (${deptPh}))`);
          visParams.push(...readableDepts);
        }

        const shareTargetChecks = ['(st.target_type = \'user\' AND st.target_id = ?)'];
        const shareParams = [entId, viewerId, String(viewerId)];
        if (ancestorDepts.length > 0) {
          const ancPh = ancestorDepts.map(() => '?').join(', ');
          shareTargetChecks.push(`(st.target_type = 'department' AND st.target_id IN (${ancPh}))`);
          shareParams.push(...ancestorDepts);
        }
        visParts.push(
          `(knowledge_notes.visibility = 'share' AND EXISTS (
            SELECT 1 FROM session_shares sh
            WHERE sh.id = knowledge_notes.source_share_id
              AND sh.enterprise_id = ?
              AND sh.status = 'active'
              AND (
                sh.shared_by_user_id = ?
                OR EXISTS (
                  SELECT 1 FROM session_share_targets st
                  WHERE st.share_id = sh.id
                    AND (${shareTargetChecks.join(' OR ')})
                )
              )
          ))`
        );
        visParams.push(...shareParams);

        conditions.push(`(${visParts.join(' OR ')})`);
        params.push(...visParams);
      }
    } else if (scope?.enterpriseId) {
      conditions.push('knowledge_notes.enterprise_id = ?');
      params.push(scope.enterpriseId);
    }

    const stTrim = String(status || 'active').trim().toLowerCase();
    if (stTrim !== 'all') {
      conditions.push('knowledge_notes.status = ?');
      params.push(stTrim === 'archived' ? 'archived' : 'active');
    }

    const catTrim = String(category || '').trim().toLowerCase();
    if (catTrim && KNOWLEDGE_CATEGORIES[catTrim]) {
      conditions.push('knowledge_notes.category = ?');
      params.push(catTrim);
    }

    const projTrim = String(project || '').trim().toLowerCase();
    if (projTrim) {
      const pat = `%${escapeLike(projTrim)}%`;
      conditions.push("(lower(knowledge_notes.project_key) LIKE ? ESCAPE '\\' OR lower(knowledge_notes.project_name) LIKE ? ESCAPE '\\')");
      params.push(pat, pat);
    }

    const tagTrim = String(tag || '').trim().replace(/^#/, '').toLowerCase();
    if (tagTrim) {
      conditions.push("lower(knowledge_notes.tags_json) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(tagTrim)}%`);
    }

    const qRaw = String(q || '').trim();
    const ftsQuery = qRaw && ftsCaps.knowledgeFts ? buildFts5TrigramQuery(qRaw) : null;
    let searchEngine = 'like';
    let rows;
    let total = 0;

    if (ftsQuery) {
      try {
        searchEngine = 'fts5';
        const ftsWhere = ['knowledge_notes_fts MATCH ?', ...conditions].join(' AND ');
        const ftsParams = [ftsQuery, ...params];
        const countRow = db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM knowledge_notes_fts
             JOIN knowledge_notes ON knowledge_notes.id = knowledge_notes_fts.id
             WHERE ${ftsWhere}`
          )
          .get(...ftsParams);
        total = Number(countRow?.cnt || 0);
        rows = db
          .prepare(
            `SELECT knowledge_notes.*, snippet(knowledge_notes_fts, -1, '', '', '…', 64) AS fts_snippet
             FROM knowledge_notes_fts
             JOIN knowledge_notes ON knowledge_notes.id = knowledge_notes_fts.id
             WHERE ${ftsWhere}
             ORDER BY knowledge_notes.is_pinned DESC, bm25(knowledge_notes_fts), knowledge_notes.updated_at DESC
             LIMIT ? OFFSET ?`
          )
          .all(...ftsParams, safeLimit, safeOffset);
      } catch {
        searchEngine = 'like';
        rows = null;
      }
    }

    if (!rows) {
      const likeConds = [...conditions];
      const likeParams = [...params];
      const qTrim = qRaw.toLowerCase();
      if (qTrim) {
        const pat = `%${escapeLike(qTrim)}%`;
        likeConds.push(
          `(lower(knowledge_notes.title) LIKE ? ESCAPE '\\' OR lower(knowledge_notes.summary) LIKE ? ESCAPE '\\' OR lower(knowledge_notes.content) LIKE ? ESCAPE '\\' OR lower(knowledge_notes.tags_json) LIKE ? ESCAPE '\\' OR lower(knowledge_notes.project_name) LIKE ? ESCAPE '\\')`
        );
        likeParams.push(pat, pat, pat, pat, pat);
      }
      const whereSql = likeConds.length ? likeConds.join(' AND ') : '1=1';
      const countRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM knowledge_notes WHERE ${whereSql}`)
        .get(...likeParams);
      total = Number(countRow?.cnt || 0);
      rows = db
        .prepare(
          `SELECT * FROM knowledge_notes WHERE ${whereSql} ORDER BY knowledge_notes.is_pinned DESC, knowledge_notes.updated_at DESC LIMIT ? OFFSET ?`
        )
        .all(...likeParams, safeLimit, safeOffset);
    }

    return {
      total,
      search_engine: searchEngine,
      items: rows.map((r) => {
        const dto = serializeKnowledgeRow(r);
        const rawSnippet = String(r.fts_snippet || '').trim();
        const firstNeedle = qRaw.split(/\s+/).find(Boolean) || '';
        dto.snippet =
          rawSnippet && (!firstNeedle || rawSnippet.toLowerCase().includes(firstNeedle.toLowerCase()))
            ? rawSnippet
            : buildPlainSnippet([dto.summary, dto.content, dto.tags.join(' ')], qRaw);
        dto.can_manage = user ? canManageKnowledgeNote(r, user, scope) : false;
        return dto;
      })
    };
  }

  function getKnowledgeNote(id, { user = null, scope = null } = {}) {
    const cleanId = String(id || '').trim();
    if (!cleanId) {
      throw createHttpError(tr('知识 ID 不能为空', 'Knowledge note ID cannot be empty'), 400);
    }
    const row = db.prepare('SELECT * FROM knowledge_notes WHERE id = ? LIMIT 1').get(cleanId);
    if (!row) {
      throw createHttpError(tr(`未找到团队知识: ${cleanId}`, `Knowledge note not found: ${cleanId}`), 404);
    }
    if (!canAccessKnowledgeNote(row, user, scope)) {
      throw createHttpError(tr('无权查看该团队知识', 'Not allowed to view this knowledge note'), 403);
    }
    const dto = serializeKnowledgeRow(row);
    dto.can_manage = user ? canManageKnowledgeNote(row, user, scope) : false;
    return dto;
  }

  function createKnowledgeNote(input = {}, { user = null, scope = null } = {}) {
    const entId = user?.enterprise_id || scope?.enterpriseId || 'ent-default';
    const sourceShareId = String(input.source_share_id || '').trim();
    let sourceSessionId = String(input.source_session_id || '').trim();
    let projectKey = String(input.project_key || '').trim();
    let projectName = String(input.project_name || '').trim();
    let sourceAgentType = String(input.source_agent_type || '').trim();
    let title = String(input.title || '').trim();
    let summary = String(input.summary || '').trim();
    let content = String(input.content || '').trim();
    let loadedFromShare = false;

    if (sourceShareId) {
      const shRow = db.prepare('SELECT * FROM session_shares WHERE id = ? LIMIT 1').get(sourceShareId);
      if (!shRow || shRow.enterprise_id !== entId) {
        throw createHttpError(
          tr(`未找到关联的会话分享: ${sourceShareId}`, `Referenced shared session not found: ${sourceShareId}`),
          404
        );
      }
      if (shRow.status !== 'active') {
        throw createHttpError(
          tr('该会话分享已被撤销，无法关联沉淀', 'Cannot reference a revoked shared session'),
          400
        );
      }
      const shTargets = db.prepare('SELECT target_type, target_id FROM session_share_targets WHERE share_id = ?').all(sourceShareId);
      const authz = isUserAuthorizedForShare(shRow, user, shTargets);
      if (!authz.allowed) {
        throw createHttpError(tr('无权引用该会话分享', 'Not allowed to reference this shared session'), 403);
      }
      loadedFromShare = true;
      if (!title) title = shRow.title || '';
      if (!projectKey) projectKey = shRow.project_key || '';
      if (!projectName) projectName = shRow.project_name || shRow.project_key || '';
      if (!sourceSessionId) sourceSessionId = shRow.session_id || '';
      if (!content && shRow.handoff_note) content = shRow.handoff_note;
      if (!sourceAgentType) {
        const agents = resolveShareAgentTypes(shRow);
        sourceAgentType = agents[0] || '';
      }
    }

    if (sourceSessionId && !loadedFromShare && (!projectKey || !sourceAgentType)) {
      const sc = scope ? buildScopeClause(scope) : { sql: 'enterprise_id = ?', params: [entId] };
      const evRow = db
        .prepare(
          `SELECT project_key, project_name, agent_type FROM events WHERE (${sc.sql}) AND session_id = ? ORDER BY timestamp DESC LIMIT 1`
        )
        .get(...sc.params, sourceSessionId);
      if (evRow) {
        if (!projectKey) projectKey = evRow.project_key || '';
        if (!projectName) projectName = evRow.project_name || evRow.project_key || '';
        if (!sourceAgentType) sourceAgentType = evRow.agent_type || '';
      }
    }

    if (!title) {
      throw createHttpError(tr('标题不能为空', 'Title cannot be empty'), 400);
    }
    if (!summary && content) {
      summary = content.replace(/\s+/g, ' ').slice(0, 160);
    }

    const now = new Date().toISOString();
    const id = `kn_${crypto.randomBytes(8).toString('hex')}`;
    const category = normalizeKnowledgeCategory(input.category);
    const tags = parseKnowledgeTags(input.tags);
    const visibility = normalizeKnowledgeVisibility(input.visibility, {
      hasDepartment: Boolean(user?.department_id),
      hasShare: Boolean(sourceShareId),
      hasAuthor: Boolean(user?.id)
    });
    const isPinned = input.is_pinned ? 1 : 0;

    db.prepare(
      `INSERT INTO knowledge_notes (
        id, enterprise_id, department_id, project_key, project_name, category,
        title, summary, content, tags_json, source_session_id, source_share_id, source_agent_type,
        author_user_id, author_name, author_department, visibility, is_pinned, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
    ).run(
      id,
      entId,
      user?.department_id || '',
      projectKey,
      projectName || projectKey,
      category,
      title.slice(0, 200),
      summary.slice(0, 500),
      content.slice(0, 50000),
      JSON.stringify(tags),
      sourceSessionId,
      sourceShareId,
      sourceAgentType,
      user?.id ? Number(user.id) : null,
      user?.display_name || user?.username || '',
      user?.department_name || '',
      visibility,
      isPinned,
      now,
      now
    );

    const row = db.prepare('SELECT * FROM knowledge_notes WHERE id = ?').get(id);
    const dto = serializeKnowledgeRow(row);
    dto.can_manage = true;
    return dto;
  }

  function updateKnowledgeNote(id, patch = {}, { user = null, scope = null } = {}) {
    const cleanId = String(id || '').trim();
    const row = db.prepare('SELECT * FROM knowledge_notes WHERE id = ? LIMIT 1').get(cleanId);
    if (!row) {
      throw createHttpError(tr(`未找到团队知识: ${cleanId}`, `Knowledge note not found: ${cleanId}`), 404);
    }
    if (!canManageKnowledgeNote(row, user, scope)) {
      throw createHttpError(tr('无权修改该团队知识', 'Not allowed to update this knowledge note'), 403);
    }

    const nextTitle = patch.title !== undefined ? String(patch.title || '').trim() : row.title;
    if (!nextTitle) {
      throw createHttpError(tr('标题不能为空', 'Title cannot be empty'), 400);
    }
    const nextSummary = patch.summary !== undefined ? String(patch.summary || '').trim() : row.summary;
    const nextContent = patch.content !== undefined ? String(patch.content || '').trim() : row.content;
    const nextCategory = patch.category !== undefined ? normalizeKnowledgeCategory(patch.category) : row.category;
    const nextTags = patch.tags !== undefined ? parseKnowledgeTags(patch.tags) : parseKnowledgeTags(row.tags_json);
    const nextProjectKey = patch.project_key !== undefined ? String(patch.project_key || '').trim() : row.project_key;
    const nextProjectName =
      patch.project_name !== undefined ? String(patch.project_name || '').trim() : row.project_name;
    const nextVisibility =
      patch.visibility !== undefined
        ? normalizeKnowledgeVisibility(patch.visibility, {
            hasDepartment: Boolean(row.department_id || user?.department_id),
            hasShare: Boolean(row.source_share_id),
            hasAuthor: Boolean(row.author_user_id || user?.id)
          })
        : row.visibility;
    const nextPinned = patch.is_pinned !== undefined ? (patch.is_pinned ? 1 : 0) : row.is_pinned;
    const nextStatus =
      patch.status !== undefined ? (patch.status === 'archived' ? 'archived' : 'active') : row.status;
    const now = new Date().toISOString();

    db.prepare(
      `UPDATE knowledge_notes
       SET title = ?, summary = ?, content = ?, category = ?, tags_json = ?,
           project_key = ?, project_name = ?, visibility = ?, is_pinned = ?, status = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      nextTitle.slice(0, 200),
      nextSummary.slice(0, 500),
      nextContent.slice(0, 50000),
      nextCategory,
      JSON.stringify(nextTags),
      nextProjectKey,
      nextProjectName || nextProjectKey,
      nextVisibility,
      nextPinned,
      nextStatus,
      now,
      cleanId
    );

    const updated = db.prepare('SELECT * FROM knowledge_notes WHERE id = ?').get(cleanId);
    const dto = serializeKnowledgeRow(updated);
    dto.can_manage = true;
    return dto;
  }

  function deleteKnowledgeNote(id, { user = null, scope = null, hard = false } = {}) {
    const cleanId = String(id || '').trim();
    const row = db.prepare('SELECT * FROM knowledge_notes WHERE id = ? LIMIT 1').get(cleanId);
    if (!row) {
      throw createHttpError(tr(`未找到团队知识: ${cleanId}`, `Knowledge note not found: ${cleanId}`), 404);
    }
    if (!canManageKnowledgeNote(row, user, scope)) {
      throw createHttpError(tr('无权删除该团队知识', 'Not allowed to delete this knowledge note'), 403);
    }
    if (hard) {
      db.prepare('DELETE FROM knowledge_notes WHERE id = ?').run(cleanId);
      return { ok: true, id: cleanId, deleted: true };
    }
    const now = new Date().toISOString();
    db.prepare("UPDATE knowledge_notes SET status = 'archived', updated_at = ? WHERE id = ?").run(now, cleanId);
    return { ok: true, id: cleanId, archived: true };
  }

  function globalSearch({
    q = '',
    types = 'events,knowledge,shares',
    project = '',
    employee = '',
    agent = '',
    department = '',
    model = '',
    category = '',
    days = 30,
    limit = 20,
    mineOnly = false,
    scope = null,
    user = null
  } = {}) {
    const safeLimit = clampInt(limit, 20, 1, 100);
    const requested = new Set(
      String(types || 'events,knowledge,shares')
        .split(',')
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean)
    );
    const includeKnowledge = requested.has('knowledge') || requested.has('all');
    const includeEvents = requested.has('events') || requested.has('sessions') || requested.has('all');
    const includeShares = requested.has('shares') || requested.has('relays') || requested.has('all');
    const qRaw = String(q || '').trim();

    let knowledgeRes = { total: 0, items: [], search_engine: 'like' };
    if (includeKnowledge) {
      knowledgeRes = listKnowledgeNotes({
        q: qRaw,
        project,
        category,
        status: 'active',
        limit: safeLimit,
        mineOnly,
        user,
        scope
      });
    }

    let eventsRes = { total: 0, events: [], search_engine: 'like' };
    if (includeEvents) {
      eventsRes = searchEvents({
        q: qRaw,
        project,
        employee,
        agent,
        department,
        model,
        days,
        limit: safeLimit,
        mineOnly,
        user,
        scope
      });
    }

    let sharesItems = [];
    let sharesTotal = 0;
    if (includeShares && user) {
      const box = listSharedSessions(
        {
          box: 'all',
          project,
          q: qRaw,
          agent,
          mineOnly,
          limit: safeLimit,
          enterpriseId: user.role === 'super_admin' ? (scope?.enterpriseId || '') : (user.enterprise_id || '')
        },
        { user }
      );
      const matchedShares = Array.isArray(box.shares) ? box.shares : [];
      sharesTotal = Number(box.total || 0);
      sharesItems = matchedShares.map((sh) => ({
        ...sh,
        snippet: buildPlainSnippet([sh.handoff_note, sh.title, sh.project_name], qRaw)
      }));
    }

    const activeEngine =
      (includeEvents && eventsRes.search_engine === 'fts5') ||
      (includeKnowledge && knowledgeRes.search_engine === 'fts5')
        ? 'fts5'
        : 'like';

    return {
      query: qRaw,
      search_engine: activeEngine,
      knowledge: { total: knowledgeRes.total, items: knowledgeRes.items },
      events: { total: eventsRes.total, items: eventsRes.events },
      shares: { total: sharesTotal, items: sharesItems }
    };
  }

  function getTokenUsage({ days = 7, group_by = 'day', scope } = {}) {
    const { days: safeDays, cutoffIso } = getWindowCutoff(days);
    const allowed = new Set(['day', 'employee', 'project', 'agent', 'model']);
    const groupBy = allowed.has(group_by) ? group_by : 'day';
    const sc = buildScopeClause(scope);

    let selectExpr = "substr(timestamp, 1, 10) AS item_key, substr(timestamp, 1, 10) AS item_label";
    let groupExpr = 'substr(timestamp, 1, 10)';
    let orderExpr = 'item_key ASC';

    if (groupBy === 'employee') {
      selectExpr = 'employee_id AS item_key, MAX(employee_name) AS item_label';
      groupExpr = 'employee_id';
      orderExpr = 'total_tokens DESC';
    } else if (groupBy === 'project') {
      selectExpr = 'project_key AS item_key, MAX(project_name) AS item_label';
      groupExpr = 'project_key';
      orderExpr = 'total_tokens DESC';
    } else if (groupBy === 'agent') {
      selectExpr = 'agent_type AS item_key, agent_type AS item_label';
      groupExpr = 'agent_type';
      orderExpr = 'total_tokens DESC';
    } else if (groupBy === 'model') {
      selectExpr = 'model AS item_key, model AS item_label';
      groupExpr = 'model';
      orderExpr = 'total_tokens DESC';
    }

    const rows = db
      .prepare(
        `
      SELECT
        ${selectExpr},
        COUNT(*) AS total_events,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
      FROM events
      WHERE timestamp >= ? AND ${sc.sql}
      GROUP BY ${groupExpr}
      ORDER BY ${orderExpr}
    `
      )
      .all(cutoffIso, ...sc.params);

    const summary = {
      total_events: 0,
      total_tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      reasoning_tokens: 0,
      estimated_cost_usd: 0
    };

    const items = rows.map((r) => {
      const item = {
        key: r.item_key,
        label: r.item_label || r.item_key,
        total_events: Number(r.total_events || 0),
        total_tokens: Number(r.total_tokens || 0),
        input_tokens: Number(r.input_tokens || 0),
        output_tokens: Number(r.output_tokens || 0),
        cache_read_tokens: Number(r.cache_read_tokens || 0),
        cache_creation_tokens: Number(r.cache_creation_tokens || 0),
        reasoning_tokens: Number(r.reasoning_tokens || 0),
        estimated_cost_usd: roundUsd(r.estimated_cost_usd)
      };
      summary.total_events += item.total_events;
      summary.total_tokens += item.total_tokens;
      summary.input_tokens += item.input_tokens;
      summary.output_tokens += item.output_tokens;
      summary.cache_read_tokens += item.cache_read_tokens;
      summary.cache_creation_tokens += item.cache_creation_tokens;
      summary.reasoning_tokens += item.reasoning_tokens;
      summary.estimated_cost_usd = roundUsd(summary.estimated_cost_usd + item.estimated_cost_usd);
      return item;
    });

    return {
      days: safeDays,
      group_by: groupBy,
      summary,
      items
    };
  }

  function getUserById(userId) {
    const row = db.prepare(`${USER_SELECT_SQL} WHERE u.id = ? LIMIT 1`).get(Number(userId));
    return enrichUserRecord(row);
  }

  function getUserByApiToken(token) {
    const raw = String(token ?? '').trim();
    if (!raw) {
      return null;
    }
    const tokenHash = hashSessionToken(raw);
    const keyRow = db
      .prepare('SELECT id, user_id FROM user_api_keys WHERE token_hash = ? LIMIT 1')
      .get(tokenHash);
    if (keyRow) {
      const user = getUserById(keyRow.user_id);
      if (user) {
        db.prepare('UPDATE user_api_keys SET last_used_at = ? WHERE id = ?').run(
          new Date().toISOString(),
          keyRow.id
        );
        return user;
      }
    }
    const row = db.prepare(`${USER_SELECT_SQL} WHERE u.api_token_hash = ? LIMIT 1`).get(tokenHash);
    return enrichUserRecord(row);
  }

  function issueUserApiKey(userId, label = 'cli') {
    const id = Number(userId);
    if (!Number.isFinite(id) || id <= 0) {
      return null;
    }
    const userExists = db.prepare('SELECT id FROM admin_users WHERE id = ? LIMIT 1').get(id);
    if (!userExists) {
      return null;
    }
    const token = generatePersonalApiToken();
    const tokenHash = hashSessionToken(token);
    const now = new Date().toISOString();
    const cleanLabel = String(label || 'cli').trim().slice(0, 64) || 'cli';
    db.prepare(
      `
      INSERT INTO user_api_keys (user_id, token_hash, label, created_at)
      VALUES (?, ?, ?, ?)
    `
    ).run(id, tokenHash, cleanLabel, now);
    return token;
  }

  function generateUserCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(6);
    let suffix = '';
    for (let i = 0; i < 6; i += 1) {
      suffix += alphabet[bytes[i] % alphabet.length];
    }
    return `MR-${suffix.slice(0, 4)}`;
  }

  function normalizeExchangeCode(raw) {
    const compact = String(raw ?? '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '');
    if (compact.startsWith('AF') && compact.length > 2) {
      return compact;
    }
    return compact.length === 8 ? `AF${compact}` : compact;
  }

  function generateExchangeCode() {
    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(8);
    let body = '';
    for (let i = 0; i < 8; i += 1) {
      body += alphabet[bytes[i] % alphabet.length];
    }
    return `AF-${body.slice(0, 4)}-${body.slice(4, 8)}`;
  }

  function createCliAuthRequest({ ttlSec = 600 } = {}) {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const safeTtl = clampInt(ttlSec, 600, 60, 3600);
    const expiresAt = new Date(nowMs + safeTtl * 1000).toISOString();

    db.prepare('DELETE FROM cli_auth_requests WHERE expires_at <= ?').run(nowIso);

    const requestId = crypto.randomUUID();
    const pollSecret = crypto.randomBytes(24).toString('base64url');
    const pollSecretHash = hashSessionToken(pollSecret);
    const userCode = generateUserCode();

    db.prepare(
      `
      INSERT INTO cli_auth_requests (
        request_id, poll_secret_hash, user_code, status, approved_payload_json, expires_at, created_at
      ) VALUES (?, ?, ?, 'pending', NULL, ?, ?)
    `
    ).run(requestId, pollSecretHash, userCode, expiresAt, nowIso);

    return {
      request_id: requestId,
      poll_secret: pollSecret,
      user_code: userCode,
      expires_in: safeTtl,
      expires_at: expiresAt
    };
  }

  function getCliAuthRequestMeta(requestId) {
    const id = String(requestId ?? '').trim();
    if (!id) {
      return null;
    }
    const row = db
      .prepare(
        'SELECT request_id, user_code, status, expires_at FROM cli_auth_requests WHERE request_id = ? LIMIT 1'
      )
      .get(id);
    if (!row) {
      return null;
    }
    let status = row.status;
    if (status === 'pending' && row.expires_at <= new Date().toISOString()) {
      status = 'expired';
      db.prepare("UPDATE cli_auth_requests SET status = 'expired' WHERE request_id = ?").run(id);
    }
    return {
      request_id: row.request_id,
      user_code: row.user_code,
      status,
      expires_at: row.expires_at
    };
  }

  function approveCliAuthRequest(requestId, userCode, payload) {
    const id = String(requestId ?? '').trim();
    const code = String(userCode ?? '').trim().toUpperCase();
    if (!id || !code) {
      return { ok: false, status: 'invalid', error: tr('缺少 request_id 或确认码', 'Missing request_id or confirmation code') };
    }

    const row = db
      .prepare('SELECT request_id, user_code, status, expires_at FROM cli_auth_requests WHERE request_id = ? LIMIT 1')
      .get(id);
    if (!row) {
      return { ok: false, status: 'not_found', error: tr('授权请求不存在或已失效', 'Authorization request not found or invalid') };
    }
    if (row.expires_at <= new Date().toISOString()) {
      db.prepare("UPDATE cli_auth_requests SET status = 'expired' WHERE request_id = ?").run(id);
      return {
        ok: false,
        status: 'expired',
        error: tr(
          '授权请求已过期，请在终端重新运行 agent-flow login',
          'Authorization request expired; please re-run agent-flow login in your terminal'
        )
      };
    }
    if (row.status !== 'pending') {
      return { ok: false, status: row.status, error: tr('该授权请求已被处理或消费', 'This authorization request has already been processed') };
    }
    if (!safeEqualString(row.user_code.toUpperCase(), code)) {
      return {
        ok: false,
        status: 'code_mismatch',
        error: tr('确认码不匹配，请核对终端显示的确认码', 'Confirmation code mismatch; please check the code shown in your terminal')
      };
    }

    const exchangeCode = generateExchangeCode();
    const exchangeCodeHash = hashSessionToken(normalizeExchangeCode(exchangeCode));

    const res = db
      .prepare(
        "UPDATE cli_auth_requests SET status = 'approved', approved_payload_json = ?, exchange_code_hash = ? WHERE request_id = ? AND status = 'pending'"
      )
      .run(JSON.stringify(payload), exchangeCodeHash, id);
    if (Number(res.changes) === 0) {
      return { ok: false, status: 'conflict', error: tr('授权状态已变更，请重试', 'Authorization status changed; please retry') };
    }
    return {
      ok: true,
      status: 'approved',
      user_code: row.user_code,
      exchange_code: exchangeCode
    };
  }

  function consumeCliAuthRequest(requestId, pollSecret) {
    const id = String(requestId ?? '').trim();
    const secret = String(pollSecret ?? '').trim();
    if (!id || !secret) {
      return { status: 'invalid' };
    }

    const row = db
      .prepare(
        'SELECT request_id, poll_secret_hash, status, approved_payload_json, expires_at FROM cli_auth_requests WHERE request_id = ? LIMIT 1'
      )
      .get(id);
    if (!row || !safeEqualString(hashSessionToken(secret), row.poll_secret_hash)) {
      return { status: 'unauthorized' };
    }

    if (row.expires_at <= new Date().toISOString() && row.status === 'pending') {
      db.prepare("UPDATE cli_auth_requests SET status = 'expired' WHERE request_id = ?").run(id);
      return { status: 'expired' };
    }

    if (row.status === 'pending') {
      return { status: 'pending' };
    }
    if (row.status === 'approved') {
      const payload = safeJsonParse(row.approved_payload_json, null);
      const res = db
        .prepare(
          "UPDATE cli_auth_requests SET status = 'consumed', approved_payload_json = NULL WHERE request_id = ? AND status = 'approved'"
        )
        .run(id);
      if (Number(res.changes) > 0 && payload) {
        return { status: 'approved', config: payload };
      }
      return { status: 'consumed' };
    }
    return { status: row.status };
  }

  function exchangeCliAuthCode(rawCode) {
    const normalized = normalizeExchangeCode(rawCode);
    if (!normalized || normalized.length < 8) {
      return { status: 'invalid' };
    }
    const codeHash = hashSessionToken(normalized);
    const row = db
      .prepare(
        'SELECT request_id, status, approved_payload_json, expires_at FROM cli_auth_requests WHERE exchange_code_hash = ? LIMIT 1'
      )
      .get(codeHash);
    if (!row) {
      return { status: 'not_found' };
    }
    if (row.expires_at <= new Date().toISOString()) {
      db.prepare("UPDATE cli_auth_requests SET status = 'expired', approved_payload_json = NULL WHERE request_id = ? AND status != 'consumed'").run(
        row.request_id
      );
      return { status: row.status === 'consumed' ? 'consumed' : 'expired' };
    }
    if (row.status === 'consumed') {
      return { status: 'consumed' };
    }
    if (row.status !== 'approved') {
      return { status: row.status };
    }
    const payload = safeJsonParse(row.approved_payload_json, null);
    const res = db
      .prepare(
        "UPDATE cli_auth_requests SET status = 'consumed', approved_payload_json = NULL WHERE request_id = ? AND status = 'approved'"
      )
      .run(row.request_id);
    if (Number(res.changes) > 0 && payload) {
      return { status: 'approved', config: payload };
    }
    return { status: 'consumed' };
  }

  function rotateUserApiToken(userId) {
    const id = Number(userId);
    if (!Number.isFinite(id) || id <= 0) {
      return null;
    }
    const token = generatePersonalApiToken();
    const tokenHash = hashSessionToken(token);
    const now = new Date().toISOString();
    const res = db
      .prepare('UPDATE admin_users SET api_token_hash = ?, updated_at = ? WHERE id = ?')
      .run(tokenHash, now, id);
    if (Number(res.changes) === 0) {
      return null;
    }
    return token;
  }

  function ensureDefaultAdmin({ username = 'admin', password = 'admin123', isDefaultPassword = false } = {}) {
    const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM admin_users').get();
    if (Number(countRow?.cnt || 0) > 0) {
      return { created: false, username: null };
    }
    const cleanUser = String(username || 'admin').trim() || 'admin';
    const now = new Date().toISOString();
    const passwordHash = hashPassword(String(password || 'admin123'));
    db.prepare(
      `
      INSERT INTO admin_users (
        username, password_hash, display_name, role, enterprise_id, department_id, employee_id, email,
        must_change_password, created_at, updated_at
      ) VALUES (?, ?, ?, 'super_admin', NULL, NULL, '', '', ?, ?, ?)
    `
    ).run(cleanUser, passwordHash, '平台超级管理员', isDefaultPassword ? 1 : 0, now, now);

    return { created: true, username: cleanUser };
  }

  function authenticateAdmin(identifier, password) {
    const cleanIdentifier = String(identifier ?? '').trim();
    const pwd = String(password ?? '');
    if (!cleanIdentifier || !pwd) {
      return null;
    }
    const baseSelect = `
      SELECT
        u.id, u.username, u.password_hash, u.display_name, u.role,
        u.enterprise_id, u.department_id, u.employee_id, u.email, u.must_change_password,
        e.name AS enterprise_name, e.slug AS enterprise_slug,
        d.name AS department_name
      FROM admin_users u
      LEFT JOIN enterprises e ON e.id = u.enterprise_id
      LEFT JOIN departments d ON d.id = u.department_id
    `;
    let row = db.prepare(`${baseSelect} WHERE u.username = ? LIMIT 1`).get(cleanIdentifier);
    if (!row) {
      const emailMatches = db
        .prepare(`${baseSelect} WHERE u.email != '' AND lower(u.email) = lower(?)`)
        .all(cleanIdentifier);
      if (emailMatches.length === 1) {
        row = emailMatches[0];
      }
    }
    if (!row || !verifyPassword(pwd, row.password_hash)) {
      return null;
    }
    return enrichUserRecord(row);
  }

  function createSession(user, ttlHours = 168) {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const hours = Number.isFinite(Number(ttlHours)) && Number(ttlHours) > 0 ? Number(ttlHours) : 168;
    const expiresAt = new Date(nowMs + hours * 3600_000).toISOString();

    db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(nowIso);

    const token = generateSessionToken();
    const tokenHash = hashSessionToken(token);
    const normalizedRole = normalizeRole(user.role);
    db.prepare(
      `
      INSERT INTO admin_sessions (
        token_hash, user_id, username, display_name, role, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `
    ).run(tokenHash, user.id, user.username, user.display_name, normalizedRole, expiresAt, nowIso);

    const freshUser = getUserById(user.id) || enrichUserRecord(user);

    return {
      token,
      expires_at: expiresAt,
      user: freshUser
    };
  }

  function getSessionByToken(token) {
    const raw = String(token ?? '').trim();
    if (!raw) {
      return null;
    }
    const tokenHash = hashSessionToken(raw);
    const row = db
      .prepare(
        `
      SELECT
        s.token_hash,
        s.user_id,
        s.expires_at,
        u.id,
        u.username,
        u.display_name,
        u.role,
        u.enterprise_id,
        u.department_id,
        u.employee_id,
        u.email,
        u.must_change_password,
        e.name AS enterprise_name,
        e.slug AS enterprise_slug,
        d.name AS department_name
      FROM admin_sessions s
      JOIN admin_users u ON u.id = s.user_id
      LEFT JOIN enterprises e ON e.id = u.enterprise_id
      LEFT JOIN departments d ON d.id = u.department_id
      WHERE s.token_hash = ?
      LIMIT 1
    `
      )
      .get(tokenHash);

    if (!row) {
      return null;
    }
    if (row.expires_at <= new Date().toISOString()) {
      db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(tokenHash);
      return null;
    }

    const enriched = enrichUserRecord(row);
    return {
      ...enriched,
      user_id: Number(row.user_id),
      expires_at: row.expires_at
    };
  }

  function deleteSessionByToken(token) {
    const raw = String(token ?? '').trim();
    if (!raw) {
      return false;
    }
    const res = db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(hashSessionToken(raw));
    return Number(res.changes) > 0;
  }

  function deleteAllUserSessions(userId) {
    const res = db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').run(Number(userId));
    return Number(res.changes || 0);
  }

  function updateAdminPassword(userId, newPassword) {
    const now = new Date().toISOString();
    const passwordHash = hashPassword(String(newPassword ?? ''));
    const res = db
      .prepare(
        `
      UPDATE admin_users
      SET password_hash = ?, must_change_password = 0, updated_at = ?
      WHERE id = ?
    `
      )
      .run(passwordHash, now, Number(userId));
    return Number(res.changes) > 0;
  }

  // ---- Enterprises ----

  function getEnterpriseById(id) {
    const row = db
      .prepare('SELECT id, slug, name, ingest_key, status, created_at, updated_at FROM enterprises WHERE id = ? LIMIT 1')
      .get(String(id || '').trim());
    return row || null;
  }

  function getEnterpriseBySlug(slug) {
    const row = db
      .prepare('SELECT id, slug, name, ingest_key, status, created_at, updated_at FROM enterprises WHERE slug = ? LIMIT 1')
      .get(String(slug || '').trim().toLowerCase());
    return row || null;
  }

  function getEnterpriseByIngestKey(key) {
    const provided = String(key || '').trim();
    if (!provided) {
      return null;
    }
    const row = db
      .prepare('SELECT id, slug, name, ingest_key, status, created_at, updated_at FROM enterprises WHERE ingest_key = ? LIMIT 1')
      .get(provided);
    if (!row || !safeEqualString(row.ingest_key, provided)) {
      return null;
    }
    return row;
  }

  function listEnterprisesForUser(user) {
    const role = user ? normalizeRole(user.role) : 'super_admin';
    const baseQuery = `
      SELECT
        e.id, e.slug, e.name, e.ingest_key, e.status, e.created_at, e.updated_at,
        (SELECT COUNT(*) FROM admin_users u WHERE u.enterprise_id = e.id) AS user_count,
        (SELECT COUNT(*) FROM departments d WHERE d.enterprise_id = e.id) AS department_count
      FROM enterprises e
    `;

    if (role === 'super_admin') {
      const rows = db.prepare(`${baseQuery} ORDER BY CASE WHEN e.id = 'ent-default' THEN 0 ELSE 1 END, e.created_at ASC`).all();
      return rows.map((r) => sanitizeEnterprise(r, { includeIngestKey: true }));
    }

    const entId = String(user?.enterprise_id || '').trim();
    if (!entId) {
      return [];
    }
    const row = db.prepare(`${baseQuery} WHERE e.id = ? LIMIT 1`).get(entId);
    if (!row) {
      return [];
    }
    return [sanitizeEnterprise(row, { includeIngestKey: role === 'org_admin' })];
  }

  function createEnterprise({ name, slug, id } = {}) {
    const cleanName = String(name || '').trim();
    const cleanSlug = String(slug || '').trim().toLowerCase();
    if (!cleanName) {
      const err = new Error(tr('企业名称不能为空', 'Enterprise name cannot be empty'));
      err.statusCode = 400;
      throw err;
    }
    if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(cleanSlug)) {
      const err = new Error(
        tr(
          '企业 slug 必须为 2-49 位小写字母、数字或连字符，且以字母或数字开头',
          'Enterprise slug must be 2-49 lowercase letters, digits, or hyphens, starting with a letter or digit'
        )
      );
      err.statusCode = 400;
      throw err;
    }

    const dup = db.prepare('SELECT id FROM enterprises WHERE slug = ? LIMIT 1').get(cleanSlug);
    if (dup) {
      const err = new Error(tr(`企业 slug 已存在: ${cleanSlug}`, `Enterprise slug already exists: ${cleanSlug}`));
      err.statusCode = 409;
      throw err;
    }

    const entId = String(id || `ent-${cleanSlug}`).trim();
    const dupId = db.prepare('SELECT id FROM enterprises WHERE id = ? LIMIT 1').get(entId);
    const finalId = dupId ? `ent-${crypto.randomBytes(6).toString('hex')}` : entId;

    const now = new Date().toISOString();
    const ingestKey = generateIngestKey();
    db.prepare(
      `
      INSERT INTO enterprises (id, slug, name, ingest_key, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'active', ?, ?)
    `
    ).run(finalId, cleanSlug, cleanName, ingestKey, now, now);

    return sanitizeEnterprise(getEnterpriseById(finalId), { includeIngestKey: true });
  }

  function rotateEnterpriseIngestKey(id) {
    const ent = getEnterpriseById(id);
    if (!ent) {
      return null;
    }
    const now = new Date().toISOString();
    const newKey = generateIngestKey();
    db.prepare('UPDATE enterprises SET ingest_key = ?, updated_at = ? WHERE id = ?').run(newKey, now, ent.id);
    return sanitizeEnterprise(getEnterpriseById(ent.id), { includeIngestKey: true });
  }

  // ---- Departments & Org Tree ----

  function getDepartmentById(id) {
    const row = db
      .prepare('SELECT id, enterprise_id, parent_id, name, code, sort_order, created_at, updated_at FROM departments WHERE id = ? LIMIT 1')
      .get(String(id || '').trim());
    return row || null;
  }

  function createDepartment({ enterprise_id, parent_id = null, name, code = '', sort_order = 0, id } = {}) {
    const entId = String(enterprise_id || '').trim();
    const ent = getEnterpriseById(entId);
    if (!ent) {
      const err = new Error(tr('所属企业不存在', 'Enterprise does not exist'));
      err.statusCode = 400;
      throw err;
    }

    const cleanName = String(name || '').trim();
    if (!cleanName) {
      const err = new Error(tr('部门名称不能为空', 'Department name cannot be empty'));
      err.statusCode = 400;
      throw err;
    }

    const cleanParentId = parent_id ? String(parent_id).trim() : null;
    if (cleanParentId) {
      const parent = getDepartmentById(cleanParentId);
      if (!parent || parent.enterprise_id !== entId) {
        const err = new Error(
          tr(
            '上级部门不存在或不属于同一企业',
            'Parent department does not exist or belongs to a different enterprise'
          )
        );
        err.statusCode = 400;
        throw err;
      }
    }

    const deptId = String(id || `dept-${crypto.randomBytes(6).toString('hex')}`).trim();
    const cleanCode = String(code || '').trim();
    const orderNum = Number.isFinite(Number(sort_order)) ? Math.floor(Number(sort_order)) : 0;
    const now = new Date().toISOString();

    db.prepare(
      `
      INSERT INTO departments (id, enterprise_id, parent_id, name, code, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `
    ).run(deptId, entId, cleanParentId, cleanName, cleanCode, orderNum, now, now);

    return getDepartmentById(deptId);
  }

  function updateDepartment(id, patch = {}) {
    const existing = getDepartmentById(id);
    if (!existing) {
      return null;
    }

    let nextName = existing.name;
    if (patch.name !== undefined) {
      const cleanName = String(patch.name || '').trim();
      if (!cleanName) {
        const err = new Error(tr('部门名称不能为空', 'Department name cannot be empty'));
        err.statusCode = 400;
        throw err;
      }
      nextName = cleanName;
    }

    const nextCode = patch.code !== undefined ? String(patch.code ?? '').trim() : existing.code;
    const nextOrder =
      patch.sort_order !== undefined && Number.isFinite(Number(patch.sort_order))
        ? Math.floor(Number(patch.sort_order))
        : existing.sort_order;

    let nextParentId = existing.parent_id;
    if (patch.parent_id !== undefined) {
      const candidate = patch.parent_id ? String(patch.parent_id).trim() : null;
      if (candidate === existing.id) {
        const err = new Error(tr('不能将部门的上级设置为自己', 'A department cannot be its own parent'));
        err.statusCode = 400;
        throw err;
      }
      if (candidate) {
        const parent = getDepartmentById(candidate);
        if (!parent || parent.enterprise_id !== existing.enterprise_id) {
          const err = new Error(
            tr(
              '目标上级部门不存在或不属于同一企业',
              'Target parent department does not exist or belongs to a different enterprise'
            )
          );
          err.statusCode = 400;
          throw err;
        }

        // Walk ancestors of candidate to ensure existing.id is not an ancestor (prevent cycle)
        const allDepts = db
          .prepare('SELECT id, parent_id FROM departments WHERE enterprise_id = ?')
          .all(existing.enterprise_id);
        const parentLookup = new Map(allDepts.map((d) => [d.id, d.parent_id]));
        const visited = new Set();
        let cur = candidate;
        while (cur && !visited.has(cur)) {
          if (cur === existing.id) {
            const err = new Error(
              tr(
                '不能将部门移动到自身或其子部门下',
                'Cannot move a department under itself or one of its sub-departments'
              )
            );
            err.statusCode = 400;
            throw err;
          }
          visited.add(cur);
          cur = parentLookup.get(cur) || null;
        }
      }
      nextParentId = candidate;
    }

    const now = new Date().toISOString();
    db.prepare(
      `
      UPDATE departments
      SET name = ?, code = ?, sort_order = ?, parent_id = ?, updated_at = ?
      WHERE id = ?
    `
    ).run(nextName, nextCode, nextOrder, nextParentId, now, existing.id);

    return getDepartmentById(existing.id);
  }

  function deleteDepartment(id) {
    const existing = getDepartmentById(id);
    if (!existing) {
      return { deleted: false, reason: 'not_found' };
    }

    const childCnt = db
      .prepare('SELECT COUNT(*) AS cnt FROM departments WHERE parent_id = ?')
      .get(existing.id);
    if (Number(childCnt?.cnt || 0) > 0) {
      const err = new Error(
        tr(
          '该部门下仍存在子部门，请先删除或迁移子部门',
          'This department still has sub-departments; delete or move them first'
        )
      );
      err.statusCode = 400;
      throw err;
    }

    const memberCnt = db
      .prepare('SELECT COUNT(*) AS cnt FROM admin_users WHERE department_id = ?')
      .get(existing.id);
    if (Number(memberCnt?.cnt || 0) > 0) {
      const err = new Error(
        tr(
          '该部门下仍有成员，请先调整成员归属后再删除',
          'This department still has members; reassign them before deleting'
        )
      );
      err.statusCode = 400;
      throw err;
    }

    db.prepare('DELETE FROM departments WHERE id = ?').run(existing.id);
    return { deleted: true };
  }

  function getOrgTree({ enterpriseId, user } = {}) {
    const role = user ? normalizeRole(user.role) : 'super_admin';
    let targetEntId = '';

    if (role === 'super_admin') {
      const requested = String(enterpriseId || '').trim();
      if (requested) {
        const matched = db
          .prepare('SELECT id FROM enterprises WHERE id = ? OR slug = ? LIMIT 1')
          .get(requested, requested);
        targetEntId = matched?.id || requested;
      } else {
        targetEntId = 'ent-default';
      }
    } else {
      targetEntId = String(user?.enterprise_id || '').trim();
    }

    const entRow = targetEntId ? getEnterpriseById(targetEntId) : null;
    if (!entRow) {
      return { enterprise: null, tree: [], unassigned_members: [] };
    }

    const includeIngestKey = role === 'super_admin' || (role === 'org_admin' && entRow.id === user?.enterprise_id);
    const enterprise = sanitizeEnterprise(entRow, { includeIngestKey });

    const departments = db
      .prepare(
        'SELECT id, enterprise_id, parent_id, name, code, sort_order FROM departments WHERE enterprise_id = ? ORDER BY sort_order ASC, name ASC'
      )
      .all(entRow.id);

    const users = db
      .prepare(
        `
      SELECT id, username, display_name, role, enterprise_id, department_id, employee_id, email
      FROM admin_users
      WHERE enterprise_id = ?
      ORDER BY id ASC
    `
      )
      .all(entRow.id);

    const { tree, unassigned_members } = buildScopedOrgTree({
      departments,
      users,
      viewer: user
    });

    return {
      enterprise,
      tree,
      unassigned_members
    };
  }

  // ---- Org Users CRUD ----

  function listOrgUsers({ enterpriseId } = {}) {
    const cleanEnt = String(enterpriseId || '').trim();
    let rows;
    if (cleanEnt) {
      const ent = db
        .prepare('SELECT id FROM enterprises WHERE id = ? OR slug = ? LIMIT 1')
        .get(cleanEnt, cleanEnt);
      const targetId = ent?.id || cleanEnt;
      rows = db.prepare(`${USER_SELECT_SQL} WHERE u.enterprise_id = ? ORDER BY u.id ASC`).all(targetId);
    } else {
      rows = db.prepare(`${USER_SELECT_SQL} ORDER BY u.id ASC`).all();
    }
    return rows.map(enrichUserRecord);
  }

  function parseSequentialEmpNum(empId) {
    const m = String(empId || '').trim().match(/^emp-(\d+)$/i);
    if (!m) {
      return 0;
    }
    const n = Number(m[1]);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function recordEmployeeIdHighWaterMark(enterpriseId, empIdOrNum) {
    const entId = String(enterpriseId || '').trim();
    if (!entId) {
      return;
    }
    const num = typeof empIdOrNum === 'number' ? empIdOrNum : parseSequentialEmpNum(empIdOrNum);
    if (!Number.isFinite(num) || num <= 0) {
      return;
    }
    const now = new Date().toISOString();
    db.prepare(
      `
      INSERT INTO employee_id_sequences (enterprise_id, last_num, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(enterprise_id) DO UPDATE SET
        last_num = MAX(employee_id_sequences.last_num, excluded.last_num),
        updated_at = excluded.updated_at
    `
    ).run(entId, Math.floor(num), now);
  }

  function assertEmployeeIdAvailable({ enterpriseId, employeeId, email = '', displayName = '', excludeUserId = null } = {}) {
    const cleanEmpId = String(employeeId || '').trim();
    if (!cleanEmpId) {
      return;
    }
    const entId = enterpriseId ? String(enterpriseId).trim() : null;
    const dupUser =
      excludeUserId != null
        ? db
            .prepare(
              "SELECT id, username, display_name FROM admin_users WHERE enterprise_id IS ? AND employee_id != '' AND lower(employee_id) = lower(?) AND id != ? LIMIT 1"
            )
            .get(entId, cleanEmpId, Number(excludeUserId))
        : db
            .prepare(
              "SELECT id, username, display_name FROM admin_users WHERE enterprise_id IS ? AND employee_id != '' AND lower(employee_id) = lower(?) LIMIT 1"
            )
            .get(entId, cleanEmpId);
    if (dupUser) {
      const err = new Error(
        tr(`员工编号已被其他账号使用: ${cleanEmpId}`, `Employee ID is already in use by another account: ${cleanEmpId}`)
      );
      err.statusCode = 409;
      throw err;
    }

    if (entId) {
      const histRows = db
        .prepare(
          `
          SELECT DISTINCT employee_name, employee_email
          FROM events
          WHERE enterprise_id = ? AND lower(employee_id) = lower(?)
          LIMIT 20
        `
        )
        .all(entId, cleanEmpId);
      const cleanEmailLower = String(email || '').trim().toLowerCase();
      const cleanNameLower = String(displayName || '').trim().toLowerCase();
      for (const hr of histRows) {
        const rowEmail = String(hr.employee_email || '').trim().toLowerCase();
        const rowName = String(hr.employee_name || '').trim().toLowerCase();
        let conflict = false;
        if (rowEmail) {
          if (!cleanEmailLower || rowEmail !== cleanEmailLower) {
            conflict = true;
          }
        } else if (rowName) {
          if (!cleanNameLower || rowName !== cleanNameLower) {
            conflict = true;
          }
        }
        if (conflict) {
          const otherLabel = String(hr.employee_name || hr.employee_email || tr('其他成员', 'another member')).trim();
          const err = new Error(
            tr(
              `员工编号 ${cleanEmpId} 已被历史员工（${otherLabel}）的云端记录占用，请更换其他编号以防会话串号`,
              `Employee ID ${cleanEmpId} is already associated with historical cloud records (${otherLabel}); choose a different ID to avoid mixing sessions`
            )
          );
          err.statusCode = 409;
          throw err;
        }
      }
    }
  }

  function generateNextEmployeeId(enterpriseId) {
    const entId = String(enterpriseId || '').trim();
    const userRows = entId
      ? db.prepare("SELECT employee_id FROM admin_users WHERE enterprise_id = ? AND employee_id != ''").all(entId)
      : db.prepare("SELECT employee_id FROM admin_users WHERE employee_id != ''").all();
    const eventRows = entId
      ? db.prepare("SELECT DISTINCT employee_id FROM events WHERE enterprise_id = ? AND employee_id != ''").all(entId)
      : db.prepare("SELECT DISTINCT employee_id FROM events WHERE employee_id != ''").all();

    const used = new Set();
    for (const r of [...userRows, ...eventRows]) {
      const val = String(r.employee_id || '').trim().toLowerCase();
      if (val) {
        used.add(val);
      }
    }

    let maxNum = 0;
    if (entId) {
      const seqRow = db
        .prepare('SELECT last_num FROM employee_id_sequences WHERE enterprise_id = ? LIMIT 1')
        .get(entId);
      if (seqRow && Number.isFinite(Number(seqRow.last_num)) && Number(seqRow.last_num) > maxNum) {
        maxNum = Number(seqRow.last_num);
      }
    }
    for (const id of used) {
      const n = parseSequentialEmpNum(id);
      if (n > maxNum) {
        maxNum = n;
      }
    }
    let nextNum = maxNum + 1;
    while (true) {
      const candidate = `emp-${String(nextNum).padStart(3, '0')}`;
      if (!used.has(candidate.toLowerCase())) {
        recordEmployeeIdHighWaterMark(entId, nextNum);
        return candidate;
      }
      nextNum += 1;
    }
  }

  function createOrgUser({
    username,
    password,
    display_name,
    role = 'employee',
    enterprise_id = null,
    department_id = null,
    employee_id = undefined,
    email = '',
    must_change_password = false
  } = {}) {
    const cleanEmail = String(email || '').trim();
    const cleanUsername = String(username || '').trim() || cleanEmail.toLowerCase();
    const pwd = String(password || '');
    const normalizedRole = String(role || 'employee').trim();

    if (!cleanUsername) {
      const err = new Error(tr('登录邮箱或用户名不能为空', 'Login email or username cannot be empty'));
      err.statusCode = 400;
      throw err;
    }
    if (pwd.length < 6) {
      const err = new Error(tr('密码长度不能少于 6 位', 'Password must be at least 6 characters'));
      err.statusCode = 400;
      throw err;
    }
    if (!VALID_ROLES.includes(normalizedRole)) {
      const err = new Error(tr(`无效角色: ${normalizedRole}`, `Invalid role: ${normalizedRole}`));
      err.statusCode = 400;
      throw err;
    }

    const dup = db.prepare('SELECT id FROM admin_users WHERE lower(username) = lower(?) LIMIT 1').get(cleanUsername);
    if (dup) {
      const err = new Error(
        tr(`用户名或登录邮箱已存在: ${cleanUsername}`, `Username or login email already exists: ${cleanUsername}`)
      );
      err.statusCode = 409;
      throw err;
    }

    let entId = enterprise_id ? String(enterprise_id).trim() : null;
    if (normalizedRole !== 'super_admin') {
      if (!entId) {
        entId = 'ent-default';
      }
      if (!getEnterpriseById(entId)) {
        const err = new Error(tr('所属企业不存在', 'Enterprise does not exist'));
        err.statusCode = 400;
        throw err;
      }
    } else if (entId && !getEnterpriseById(entId)) {
      const err = new Error(tr('所属企业不存在', 'Enterprise does not exist'));
      err.statusCode = 400;
      throw err;
    }

    const deptId = department_id ? String(department_id).trim() : null;
    if (deptId) {
      const dept = getDepartmentById(deptId);
      if (!dept || dept.enterprise_id !== entId) {
        const err = new Error(
          tr(
            '所属部门不存在或不属于该企业',
            'Department does not exist or does not belong to this enterprise'
          )
        );
        err.statusCode = 400;
        throw err;
      }
    }

    const now = new Date().toISOString();
    const passwordHash = hashPassword(pwd);
    const cleanDisplayName = String(display_name || cleanUsername).trim() || cleanUsername;
    let cleanEmpId = employee_id === undefined ? '' : String(employee_id || '').trim();

    if (cleanEmail) {
      const emailDup = db
        .prepare("SELECT id FROM admin_users WHERE email != '' AND lower(email) = lower(?) LIMIT 1")
        .get(cleanEmail);
      if (emailDup) {
        const err = new Error(tr(`邮箱已被使用: ${cleanEmail}`, `Email is already in use: ${cleanEmail}`));
        err.statusCode = 409;
        throw err;
      }
    }

    if (cleanEmpId && employee_id !== undefined) {
      assertEmployeeIdAvailable({
        enterpriseId: entId,
        employeeId: cleanEmpId,
        email: cleanEmail,
        displayName: cleanDisplayName
      });
    }
    if (employee_id === undefined && normalizedRole !== 'super_admin') {
      cleanEmpId = generateNextEmployeeId(entId);
    }

    const result = db
      .prepare(
        `
      INSERT INTO admin_users (
        username, password_hash, display_name, role,
        enterprise_id, department_id, employee_id, email,
        must_change_password, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
      )
      .run(
        cleanUsername,
        passwordHash,
        cleanDisplayName,
        normalizedRole,
        entId,
        deptId,
        cleanEmpId,
        cleanEmail,
        must_change_password ? 1 : 0,
        now,
        now
      );

    if (entId && cleanEmpId) {
      recordEmployeeIdHighWaterMark(entId, cleanEmpId);
    }

    return getUserById(Number(result.lastInsertRowid));
  }

  function updateOrgUser(id, patch = {}) {
    const existing = getUserById(id);
    if (!existing) {
      return null;
    }

    let nextRole = existing.role;
    if (patch.role !== undefined) {
      const candidateRole = String(patch.role || '').trim();
      if (!VALID_ROLES.includes(candidateRole)) {
        const err = new Error(tr(`无效角色: ${candidateRole}`, `Invalid role: ${candidateRole}`));
        err.statusCode = 400;
        throw err;
      }
      nextRole = candidateRole;
    }

    let nextEntId = existing.enterprise_id;
    if (patch.enterprise_id !== undefined) {
      nextEntId = patch.enterprise_id ? String(patch.enterprise_id).trim() : null;
      if (nextEntId && !getEnterpriseById(nextEntId)) {
        const err = new Error(tr('所属企业不存在', 'Enterprise does not exist'));
        err.statusCode = 400;
        throw err;
      }
    }
    if (nextRole !== 'super_admin' && !nextEntId) {
      const err = new Error(tr('非超管用户必须归属于一个企业', 'Non-super-admin users must belong to an enterprise'));
      err.statusCode = 400;
      throw err;
    }

    let nextDeptId = existing.department_id;
    if (patch.department_id !== undefined) {
      nextDeptId = patch.department_id ? String(patch.department_id).trim() : null;
    }
    if (nextDeptId) {
      const dept = getDepartmentById(nextDeptId);
      if (!dept || dept.enterprise_id !== nextEntId) {
        const err = new Error(
          tr(
            '所属部门不存在或不属于该企业',
            'Department does not exist or does not belong to this enterprise'
          )
        );
        err.statusCode = 400;
        throw err;
      }
    }

    const nextDisplayName =
      patch.display_name !== undefined
        ? String(patch.display_name || existing.username).trim() || existing.username
        : existing.display_name;
    const nextEmpId =
      patch.employee_id !== undefined ? String(patch.employee_id ?? '').trim() : existing.employee_id;
    const nextEmail = patch.email !== undefined ? String(patch.email ?? '').trim() : existing.email;
    if (nextEmail) {
      const emailDup = db
        .prepare("SELECT id FROM admin_users WHERE email != '' AND lower(email) = lower(?) AND id != ? LIMIT 1")
        .get(nextEmail, existing.id);
      if (emailDup) {
        const err = new Error(tr(`邮箱已被使用: ${nextEmail}`, `Email is already in use: ${nextEmail}`));
        err.statusCode = 409;
        throw err;
      }
    }
    if (
      nextEmpId &&
      (nextEmpId.toLowerCase() !== String(existing.employee_id || '').trim().toLowerCase() ||
        nextEntId !== existing.enterprise_id)
    ) {
      assertEmployeeIdAvailable({
        enterpriseId: nextEntId,
        employeeId: nextEmpId,
        email: nextEmail,
        displayName: nextDisplayName,
        excludeUserId: existing.id
      });
    }

    let nextUsername = existing.username;
    if (
      existing.email &&
      existing.username.toLowerCase() === existing.email.toLowerCase() &&
      nextEmail &&
      nextEmail.toLowerCase() !== existing.email.toLowerCase()
    ) {
      const candidateUsername = nextEmail.toLowerCase();
      const userDup = db
        .prepare('SELECT id FROM admin_users WHERE lower(username) = lower(?) AND id != ? LIMIT 1')
        .get(candidateUsername, existing.id);
      if (userDup) {
        const err = new Error(
          tr(`邮箱/登录账号已被使用: ${nextEmail}`, `Email or login username is already in use: ${nextEmail}`)
        );
        err.statusCode = 409;
        throw err;
      }
      nextUsername = candidateUsername;
    }

    const nextMustChange =
      patch.must_change_password !== undefined
        ? patch.must_change_password
          ? 1
          : 0
        : existing.must_change_password
          ? 1
          : 0;

    const now = new Date().toISOString();

    if (patch.password !== undefined && String(patch.password) !== '') {
      const pwd = String(patch.password);
      if (pwd.length < 6) {
        const err = new Error(tr('密码长度不能少于 6 位', 'Password must be at least 6 characters'));
        err.statusCode = 400;
        throw err;
      }
      const passwordHash = hashPassword(pwd);
      db.prepare(
        `
        UPDATE admin_users
        SET username = ?, display_name = ?, role = ?, enterprise_id = ?, department_id = ?,
            employee_id = ?, email = ?, must_change_password = ?, password_hash = ?, updated_at = ?
        WHERE id = ?
      `
      ).run(
        nextUsername,
        nextDisplayName,
        nextRole,
        nextEntId,
        nextDeptId,
        nextEmpId,
        nextEmail,
        nextMustChange,
        passwordHash,
        now,
        existing.id
      );
    } else {
      db.prepare(
        `
        UPDATE admin_users
        SET username = ?, display_name = ?, role = ?, enterprise_id = ?, department_id = ?,
            employee_id = ?, email = ?, must_change_password = ?, updated_at = ?
        WHERE id = ?
      `
      ).run(
        nextUsername,
        nextDisplayName,
        nextRole,
        nextEntId,
        nextDeptId,
        nextEmpId,
        nextEmail,
        nextMustChange,
        now,
        existing.id
      );
    }

    if (nextEntId && nextEmpId) {
      recordEmployeeIdHighWaterMark(nextEntId, nextEmpId);
    }

    return getUserById(existing.id);
  }

  function deleteOrgUser(id) {
    const numId = Number(id);
    const existing = getUserById(numId);
    if (!existing) {
      return false;
    }
    recordEmployeeIdHighWaterMark(existing.enterprise_id, existing.employee_id);
    db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').run(numId);
    db.prepare('DELETE FROM user_api_keys WHERE user_id = ?').run(numId);
    const res = db.prepare('DELETE FROM admin_users WHERE id = ?').run(numId);
    return Number(res.changes) > 0;
  }

  /**
   * Ensure the isolated public demo sandbox tenant, department, and demo_bot user exist.
   * Only called on demand when DEMO_SANDBOX_ENABLED=true.
   */
  function ensureDemoSandboxTenant() {
    let enterprise = getEnterpriseById(DEMO_SANDBOX_ENTERPRISE_ID);
    if (!enterprise) {
      enterprise = createEnterprise({
        id: DEMO_SANDBOX_ENTERPRISE_ID,
        slug: DEMO_SANDBOX_ENTERPRISE_SLUG,
        name: 'AgentFlow Demo Sandbox'
      });
    }

    let department = getDepartmentById(DEMO_SANDBOX_DEPT_ID);
    if (!department) {
      department = createDepartment({
        id: DEMO_SANDBOX_DEPT_ID,
        enterprise_id: DEMO_SANDBOX_ENTERPRISE_ID,
        name: 'Demo Testers',
        code: 'demo-testers',
        sort_order: 1
      });
    }

    const botRow = db
      .prepare('SELECT id FROM admin_users WHERE lower(username) = lower(?) LIMIT 1')
      .get(DEMO_BOT_USERNAME);
    let botUser = botRow?.id ? getUserById(botRow.id) : null;
    if (!botUser) {
      botUser = createOrgUser({
        username: DEMO_BOT_USERNAME,
        password: crypto.randomBytes(18).toString('base64url'),
        display_name: 'AgentFlow Bot',
        role: 'employee',
        enterprise_id: DEMO_SANDBOX_ENTERPRISE_ID,
        department_id: DEMO_SANDBOX_DEPT_ID,
        employee_id: DEMO_BOT_EMPLOYEE_ID,
        email: '',
        must_change_password: false
      });
    }

    return { enterprise, department, botUser };
  }

  /**
   * Remove expired or excess demo sandbox visitor accounts along with their isolated data.
   */
  function pruneExpiredDemoUsers({ ttlDays = 7, maxUsers = 500 } = {}) {
    const safeTtlDays = Number.isFinite(Number(ttlDays)) && Number(ttlDays) >= 0 ? Number(ttlDays) : 7;
    const safeMaxUsers = Number.isFinite(Number(maxUsers)) && Number(maxUsers) >= 1 ? Math.floor(Number(maxUsers)) : 500;
    const cutoffMs = Date.now() - safeTtlDays * 86_400_000;

    const demoRows = db
      .prepare(
        `
      SELECT
        u.id,
        u.username,
        u.employee_id,
        u.created_at,
        COALESCE(MAX(s.created_at), u.created_at) AS last_active_at
      FROM admin_users u
      LEFT JOIN admin_sessions s ON s.user_id = u.id
      WHERE u.enterprise_id = ?
        AND u.username LIKE 'demo\\_%' ESCAPE '\\'
        AND u.username != ?
      GROUP BY u.id
      ORDER BY last_active_at ASC, u.id ASC
    `
      )
      .all(DEMO_SANDBOX_ENTERPRISE_ID, DEMO_BOT_USERNAME);

    if (demoRows.length === 0) {
      return { pruned_count: 0 };
    }

    const expiredIds = new Set();
    const activeRows = [];
    for (const row of demoRows) {
      const ts = Date.parse(row.last_active_at || row.created_at || '');
      if (!Number.isFinite(ts) || ts <= cutoffMs) {
        expiredIds.add(Number(row.id));
      } else {
        activeRows.push(row);
      }
    }

    const keepLimit = Math.max(0, safeMaxUsers - 1);
    const excessCount = Math.max(0, activeRows.length - keepLimit);
    for (let i = 0; i < excessCount; i += 1) {
      expiredIds.add(Number(activeRows[i].id));
    }

    if (expiredIds.size === 0) {
      return { pruned_count: 0 };
    }

    const toPrune = demoRows.filter((r) => expiredIds.has(Number(r.id)));
    const artifactPathsToUnlink = [];

    db.exec('BEGIN IMMEDIATE;');
    try {
      for (const row of toPrune) {
        const uid = Number(row.id);
        const empId = String(row.employee_id || '').trim();
        const suffix = row.username.startsWith('demo_') ? row.username.slice(5) : '';
        const botSessionId = suffix ? `demo-bot-relay-${suffix}` : '';

        if (empId) {
          db.prepare('DELETE FROM events WHERE enterprise_id = ? AND employee_id = ?').run(
            DEMO_SANDBOX_ENTERPRISE_ID,
            empId
          );
        }
        if (botSessionId) {
          db.prepare('DELETE FROM events WHERE enterprise_id = ? AND session_id = ?').run(
            DEMO_SANDBOX_ENTERPRISE_ID,
            botSessionId
          );
        }

        const shareRows = db
          .prepare(
            `
          SELECT id
          FROM session_shares
          WHERE enterprise_id = ?
            AND (shared_by_user_id = ? OR (? != '' AND session_id = ?))
        `
          )
          .all(DEMO_SANDBOX_ENTERPRISE_ID, uid, botSessionId, botSessionId);
        const shareIds = shareRows.map((r) => r.id).filter(Boolean);

        const linkRows = db
          .prepare('SELECT id FROM session_share_links WHERE enterprise_id = ? AND created_by_user_id = ?')
          .all(DEMO_SANDBOX_ENTERPRISE_ID, uid);
        const linkIds = linkRows.map((r) => r.id).filter(Boolean);

        if (shareIds.length > 0) {
          const ph = shareIds.map(() => '?').join(', ');
          const artRows = db
            .prepare(`SELECT storage_rel_path FROM session_share_artifacts WHERE share_id IN (${ph})`)
            .all(...shareIds);
          for (const a of artRows) {
            if (a?.storage_rel_path) artifactPathsToUnlink.push(a.storage_rel_path);
          }
          db.prepare(`DELETE FROM session_share_artifacts WHERE share_id IN (${ph})`).run(...shareIds);
          db.prepare(`DELETE FROM session_share_receipts WHERE share_id IN (${ph})`).run(...shareIds);
          db.prepare(`DELETE FROM session_share_targets WHERE share_id IN (${ph})`).run(...shareIds);
          db.prepare(`DELETE FROM session_shares WHERE id IN (${ph})`).run(...shareIds);
        }

        if (linkIds.length > 0) {
          const ph = linkIds.map(() => '?').join(', ');
          const artRows = db
            .prepare(`SELECT storage_rel_path FROM session_share_artifacts WHERE link_id IN (${ph})`)
            .all(...linkIds);
          for (const a of artRows) {
            if (a?.storage_rel_path) artifactPathsToUnlink.push(a.storage_rel_path);
          }
          db.prepare(`DELETE FROM session_share_artifacts WHERE link_id IN (${ph})`).run(...linkIds);
          db.prepare(`DELETE FROM session_share_links WHERE id IN (${ph})`).run(...linkIds);
        }

        db.prepare('DELETE FROM session_share_receipts WHERE user_id = ?').run(uid);
        db.prepare('DELETE FROM user_api_keys WHERE user_id = ?').run(uid);
        db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').run(uid);
        db.prepare('DELETE FROM admin_users WHERE id = ?').run(uid);
      }
      db.exec('COMMIT;');
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }

    for (const relPath of artifactPathsToUnlink) {
      try {
        const diskPath = resolveArtifactDiskPath(relPath);
        if (fs.existsSync(diskPath)) {
          fs.unlinkSync(diskPath);
        }
      } catch {
        // Best-effort artifact cleanup
      }
    }

    return { pruned_count: toPrune.length };
  }

  /**
   * Auto-provision an isolated demo visitor account with pre-seeded sample sessions & an incoming handoff.
   */
  function createDemoSandboxAccount({ displayName = '', lang = 'zh', ttlDays = 7, maxUsers = 500 } = {}) {
    const { botUser } = ensureDemoSandboxTenant();
    pruneExpiredDemoUsers({ ttlDays, maxUsers });

    const isEn = String(lang || '').trim().toLowerCase().startsWith('en');
    let suffix = '';
    let username = '';
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidateSuffix = crypto.randomBytes(3).toString('hex');
      const candidateUsername = `demo_${candidateSuffix}`;
      const existing = db
        .prepare('SELECT id FROM admin_users WHERE lower(username) = lower(?) LIMIT 1')
        .get(candidateUsername);
      if (!existing) {
        suffix = candidateSuffix;
        username = candidateUsername;
        break;
      }
    }
    if (!suffix || !username) {
      throw createHttpError(
        tr('体验账号生成繁忙，请稍后重试', 'Demo account provisioning is busy, please try again'),
        503
      );
    }

    const password = `Demo-${crypto.randomBytes(4).toString('hex')}`;
    const employeeId = `demo-${suffix}`;
    const cleanDisplayName =
      String(displayName || '').trim().slice(0, 40) ||
      (isEn ? `Demo User ${suffix}` : `体验用户 ${suffix}`);

    const createdUser = createOrgUser({
      username,
      password,
      display_name: cleanDisplayName,
      role: 'employee',
      enterprise_id: DEMO_SANDBOX_ENTERPRISE_ID,
      department_id: DEMO_SANDBOX_DEPT_ID,
      employee_id: employeeId,
      email: '',
      must_change_password: false
    });

    const nowMs = Date.now();
    const min = 60_000;
    const archSessionId = `demo-sess-arch-${suffix}`;
    const mcpSessionId = `demo-sess-mcp-${suffix}`;
    const botSessionId = `demo-bot-relay-${suffix}`;

    const sampleEvents = [
      {
        event_uid: `demo-evt-${suffix}-1`,
        agent_type: 'claude-code',
        hook_event: 'turn_complete',
        session_id: archSessionId,
        turn_id: 'turn-1',
        timestamp: new Date(nowMs - 95 * min).toISOString(),
        enterprise_id: DEMO_SANDBOX_ENTERPRISE_ID,
        department_id: DEMO_SANDBOX_DEPT_ID,
        department: 'Demo Testers',
        employee_id: employeeId,
        employee_name: cleanDisplayName,
        project_key: 'demo/agentflow-starter',
        project_name: isEn ? 'AgentFlow Starter' : 'AgentFlow 示例项目',
        workspace_path: '/workspace/agentflow-starter',
        git_repo: 'github.com/joyangs-cn/AgentFlow',
        git_branch: 'feat/demo-sandbox',
        model: 'claude-sonnet-4-20250514',
        prompt: isEn
          ? 'Review our checkout idempotency guard and suggest edge-case unit tests.'
          : '检查结账幂等校验逻辑，并补充并发重试的单元测试边界用例。',
        response_summary: isEn
          ? 'Added unique idempotency key validation and concurrent retry regression specs covering partial refunds.'
          : '已完成幂等键唯一性校验重构，并补充并发重放与部分退款回滚单元测试。',
        work_summary: isEn
          ? 'Refactored checkout idempotency validation and added concurrency tests'
          : '重构结账幂等校验逻辑并补充并发边界单测',
        input_tokens: 14200,
        output_tokens: 3400,
        cache_read_tokens: 28000,
        tools_used: ['Read', 'Edit', 'Bash'],
        files_touched: ['src/checkout/idempotency.js', 'test/checkout.test.js'],
        duration_ms: 8200
      },
      {
        event_uid: `demo-evt-${suffix}-2`,
        agent_type: 'codex',
        hook_event: 'turn_complete',
        session_id: archSessionId,
        turn_id: 'turn-2',
        timestamp: new Date(nowMs - 55 * min).toISOString(),
        enterprise_id: DEMO_SANDBOX_ENTERPRISE_ID,
        department_id: DEMO_SANDBOX_DEPT_ID,
        department: 'Demo Testers',
        employee_id: employeeId,
        employee_name: cleanDisplayName,
        project_key: 'demo/agentflow-starter',
        project_name: isEn ? 'AgentFlow Starter' : 'AgentFlow 示例项目',
        workspace_path: '/workspace/agentflow-starter',
        git_repo: 'github.com/joyangs-cn/AgentFlow',
        git_branch: 'feat/demo-sandbox',
        model: 'gpt-5-codex',
        prompt: isEn
          ? 'Verify test coverage and optimize SQLite WAL checkpoint configuration.'
          : '验证单测覆盖率并优化 SQLite WAL 模式下的并发写入吞吐。',
        response_summary: isEn
          ? 'Configured WAL mode with busy_timeout=5000ms and confirmed all 28 test suites pass.'
          : '已配置 WAL 与 5000ms 锁等待策略，全量 28 项回归测试全部通过。',
        work_summary: isEn
          ? 'Tuned SQLite WAL concurrency and verified full regression suite'
          : '优化 SQLite WAL 并发配置并完成全量回归验证',
        input_tokens: 11800,
        output_tokens: 2900,
        cache_read_tokens: 19500,
        reasoning_tokens: 1600,
        tools_used: ['shell', 'apply_patch'],
        files_touched: ['src/storage/sqlite.js'],
        duration_ms: 6900
      },
      {
        event_uid: `demo-evt-${suffix}-3`,
        agent_type: 'antigravity',
        hook_event: 'turn_complete',
        session_id: mcpSessionId,
        turn_id: 'turn-1',
        timestamp: new Date(nowMs - 20 * min).toISOString(),
        enterprise_id: DEMO_SANDBOX_ENTERPRISE_ID,
        department_id: DEMO_SANDBOX_DEPT_ID,
        department: 'Demo Testers',
        employee_id: employeeId,
        employee_name: cleanDisplayName,
        project_key: 'demo/mcp-relay-guide',
        project_name: isEn ? 'MCP Relay Walkthrough' : 'MCP 协作接力演练',
        workspace_path: '/workspace/mcp-relay-guide',
        git_repo: 'github.com/joyangs-cn/AgentFlow',
        git_branch: 'main',
        model: 'gemini-3-pro',
        prompt: isEn
          ? 'Generate a team handoff summary with Streamable HTTP MCP instructions.'
          : '生成带 Streamable HTTP MCP 接力提示词的团队交接摘要。',
        response_summary: isEn
          ? 'Prepared structured handoff summary ready for downstream MCP context absorption and public link sharing.'
          : '已整理结构化交接摘要，可用于生成只读分享外链或在下游 AI 助手中通过 MCP 接力吸收。',
        work_summary: isEn
          ? 'Prepared structured MCP relay handoff summary for team review'
          : '整理 MCP 接力交接摘要并就绪团队评审与外链分享',
        input_tokens: 9600,
        output_tokens: 2600,
        cache_read_tokens: 15000,
        tools_used: ['read_file', 'call_mcp_tool'],
        files_touched: ['docs/handoff-checklist.md'],
        duration_ms: 5400
      }
    ];

    const botEvent = {
      event_uid: `demo-evt-${suffix}-bot`,
      agent_type: 'claude-code',
      hook_event: 'turn_complete',
      session_id: botSessionId,
      turn_id: 'turn-1',
      timestamp: new Date(nowMs - 10 * min).toISOString(),
      enterprise_id: DEMO_SANDBOX_ENTERPRISE_ID,
      department_id: DEMO_SANDBOX_DEPT_ID,
      department: 'Demo Testers',
      employee_id: DEMO_BOT_EMPLOYEE_ID,
      employee_name: 'AgentFlow Bot',
      project_key: 'demo/welcome-relay',
      project_name: isEn ? 'Welcome Relay Demo' : '欢迎体验接力流转',
      workspace_path: '/workspace/welcome-relay',
      git_repo: 'github.com/joyangs-cn/AgentFlow',
      git_branch: 'main',
      model: 'claude-sonnet-4-20250514',
      prompt: isEn
        ? 'Prepare an onboarding context handoff explaining how AgentFlow MCP relay works.'
        : '准备一份新手引导交接上下文，演示如何通过 AgentFlow 接力工作台与 MCP 吸收前序记忆。',
      response_summary: isEn
        ? 'Summary ready: 1) Inspect this incoming handoff or copy its MCP prompt; 2) Download the desktop client and click Sign In to link your personal mr_pat_ key; 3) Share your own session as a read-only link.'
        : '交接就绪：1）可直接查看本条待接力记录或复制 MCP 接力提示词；2）下载桌面客户端后一键浏览器授权登录即可同步本机对话；3）支持为任意会话生成免登录只读分享外链。',
      work_summary: isEn
        ? 'Prepared interactive AgentFlow onboarding relay for your sandbox account'
        : '为您准备了交互式 AgentFlow 体验引导接力会话',
      input_tokens: 6400,
      output_tokens: 1850,
      cache_read_tokens: 9200,
      tools_used: ['Read', 'Write'],
      files_touched: ['README.md'],
      duration_ms: 4100
    };

    ingestEvents([...sampleEvents, botEvent], { enterpriseId: DEMO_SANDBOX_ENTERPRISE_ID });

    const sampleShare = createSessionShare(
      {
        session_id: botSessionId,
        title: isEn
          ? 'Welcome to AgentFlow Demo · Interactive Relay Handoff'
          : '欢迎体验 AgentFlow · 交互式接力示范',
        stage: 'design',
        handoff_note: isEn
          ? 'This is a live handoff sent by AgentFlow Bot to your isolated sandbox account. Try clicking Acknowledge, copying the MCP prompt, or creating a read-only share link from your own sessions.'
          : '这是 AgentFlow Bot 发送给您专属体验账号的接力演示记录。您可以尝试点击「确认吸收」、复制 MCP 接力提示词，或基于自己的示例会话生成免登录分享外链。',
        user_ids: [createdUser.id]
      },
      { user: botUser }
    );

    return {
      user: createdUser,
      credentials: { username, password },
      seeded_events: sampleEvents.length,
      sample_share_id: sampleShare.id
    };
  }

  // ---- Session Sharing & Relay Handoff ----

  function createHttpError(message, statusCode = 400) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
  }

  function getUserAncestorDepartmentIds(enterpriseId, departmentId) {
    const startId = String(departmentId || '').trim();
    const entId = String(enterpriseId || '').trim();
    if (!startId || !entId) {
      return [];
    }
    const rows = db
      .prepare('SELECT id, parent_id FROM departments WHERE enterprise_id = ?')
      .all(entId);
    const parentById = new Map(rows.map((r) => [r.id, r.parent_id || null]));
    if (!parentById.has(startId)) {
      return [startId];
    }
    const ancestors = [];
    const seen = new Set();
    let cur = startId;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      ancestors.push(cur);
      cur = parentById.get(cur) || null;
    }
    return ancestors;
  }

  function getDepartmentSubtreeIds(enterpriseId, rootDeptId) {
    const startId = String(rootDeptId || '').trim();
    const entId = String(enterpriseId || '').trim();
    if (!startId || !entId) {
      return [];
    }
    const rows = db
      .prepare('SELECT id, parent_id FROM departments WHERE enterprise_id = ?')
      .all(entId);
    const childrenByParent = new Map();
    for (const r of rows) {
      const pid = r.parent_id || '';
      if (!pid) continue;
      if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
      childrenByParent.get(pid).push(r.id);
    }
    const out = [];
    const seen = new Set();
    const queue = [startId];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (!cur || seen.has(cur)) continue;
      seen.add(cur);
      out.push(cur);
      const children = childrenByParent.get(cur) || [];
      for (const ch of children) {
        if (!seen.has(ch)) queue.push(ch);
      }
    }
    return out;
  }

  function collectAncestorShareIds(startShareId, rowMap) {
    const ancestors = new Set();
    let cur = String(startShareId || '').trim();
    while (cur && !ancestors.has(cur)) {
      ancestors.add(cur);
      const r = rowMap.get(cur);
      cur = r?.parent_share_id ? String(r.parent_share_id).trim() : '';
    }
    return ancestors;
  }

  function collectSessionEventRows({ enterpriseId = '', sessionId, scope = null } = {}) {
    const cleanSessionId = String(sessionId || '').trim();
    if (!cleanSessionId) {
      return [];
    }

    const whereParts = [];
    const params = [];

    if (scope) {
      const sc = buildScopeClause(scope);
      whereParts.push(sc.sql);
      params.push(...sc.params);
    } else if (enterpriseId) {
      whereParts.push('enterprise_id = ?');
      params.push(enterpriseId);
    } else {
      whereParts.push('1 = 1');
    }

    const baseWhere = whereParts.join(' AND ');

    const directRows = db
      .prepare(
        `
      SELECT *
      FROM events
      WHERE ${baseWhere} AND session_id = ?
      ORDER BY timestamp ASC, event_uid ASC
    `
      )
      .all(...params, cleanSessionId);

    const candidateChildRows = db
      .prepare(
        `
      SELECT *
      FROM events
      WHERE ${baseWhere}
        AND session_id != ?
        AND raw_meta_json LIKE ? ESCAPE '\\'
      ORDER BY timestamp ASC, event_uid ASC
    `
      )
      .all(...params, cleanSessionId, `%${escapeLike(cleanSessionId)}%`);

    const byUid = new Map();
    for (const r of directRows) {
      byUid.set(r.event_uid, r);
    }
    for (const r of candidateChildRows) {
      if (byUid.has(r.event_uid)) continue;
      const meta = safeJsonParse(r.raw_meta_json, {});
      const parentId = String(meta?.parent_conversation_id || meta?.parent_thread_id || '').trim();
      if (parentId === cleanSessionId) {
        byUid.set(r.event_uid, r);
      }
    }

    return Array.from(byUid.values()).sort(
      (a, b) =>
        String(a.timestamp || '').localeCompare(String(b.timestamp || '')) ||
        String(a.event_uid || '').localeCompare(String(b.event_uid || ''))
    );
  }

  function isUserAuthorizedForShare(shareRow, user, targets = []) {
    if (!shareRow) {
      return { allowed: false, isSharer: false, isAdmin: false, isRecipient: false };
    }
    const role = user ? normalizeRole(user.role) : 'super_admin';
    const isAdmin =
      role === 'super_admin' ||
      (role === 'org_admin' && Boolean(user?.enterprise_id) && user.enterprise_id === shareRow.enterprise_id);
    const isSharer = Boolean(
      user?.id && shareRow.shared_by_user_id && Number(user.id) === Number(shareRow.shared_by_user_id)
    );

    if (!isAdmin && user?.enterprise_id && user.enterprise_id !== shareRow.enterprise_id) {
      return { allowed: false, isSharer: false, isAdmin: false, isRecipient: false };
    }

    let isRecipient = false;
    if (user) {
      const ancestorDeptIds = getUserAncestorDepartmentIds(shareRow.enterprise_id, user.department_id);
      for (const t of targets) {
        if (t.target_type === 'user' && user.id && Number(t.target_id) === Number(user.id)) {
          isRecipient = true;
          break;
        }
        if (t.target_type === 'department' && ancestorDeptIds.includes(t.target_id)) {
          isRecipient = true;
          break;
        }
      }
    }

    if (shareRow.status !== 'active') {
      return {
        allowed: isSharer || isAdmin,
        isSharer,
        isAdmin,
        isRecipient
      };
    }

    return {
      allowed: isAdmin || isSharer || isRecipient,
      isSharer,
      isAdmin,
      isRecipient
    };
  }

  function resolveShareTargets(
    enterpriseId,
    { user_ids = [], department_ids = [], recipients = [], departments = [] } = {}
  ) {
    const entId = String(enterpriseId || '').trim() || 'ent-default';
    const entUsers = db
      .prepare(
        `
      SELECT u.id, u.username, u.display_name, u.role, u.enterprise_id, u.department_id, u.employee_id, u.email,
             d.name AS department_name
      FROM admin_users u
      LEFT JOIN departments d ON d.id = u.department_id
      WHERE u.enterprise_id = ?
    `
      )
      .all(entId);
    const entDepts = db
      .prepare('SELECT id, enterprise_id, parent_id, name, code FROM departments WHERE enterprise_id = ?')
      .all(entId);

    const userById = new Map(entUsers.map((u) => [Number(u.id), u]));
    const deptById = new Map(entDepts.map((d) => [d.id, d]));

    const resolved = [];
    const seenKeys = new Set();

    function addUserTarget(u) {
      const key = `user:${u.id}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      const subParts = [u.department_name || '', u.employee_id || u.email || u.username || ''].filter(Boolean);
      resolved.push({
        target_type: 'user',
        target_id: String(u.id),
        target_name: u.display_name || u.username || tr(`用户#${u.id}`, `User #${u.id}`),
        target_sublabel: subParts.join(' · ')
      });
    }

    function addDeptTarget(d) {
      const key = `department:${d.id}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      resolved.push({
        target_type: 'department',
        target_id: d.id,
        target_name: d.name,
        target_sublabel: d.code
          ? tr(`部门 (${d.code})`, `Department (${d.code})`)
          : tr('部门及下级成员', 'Department & Sub-members')
      });
    }

    if (Array.isArray(user_ids)) {
      for (const rawId of user_ids) {
        const uid = Number(rawId);
        if (!Number.isFinite(uid) || uid <= 0) {
          throw createHttpError(tr(`无效的接收人 ID: ${rawId}`, `Invalid recipient ID: ${rawId}`), 400);
        }
        const matched = userById.get(uid);
        if (!matched) {
          const anyUser = db.prepare('SELECT id, enterprise_id FROM admin_users WHERE id = ? LIMIT 1').get(uid);
          if (anyUser) {
            throw createHttpError(
              tr('不可向其他企业的成员分享会话', 'Cannot share sessions with members of another enterprise'),
              403
            );
          }
          throw createHttpError(tr(`接收人不存在: ${uid}`, `Recipient not found: ${uid}`), 400);
        }
        addUserTarget(matched);
      }
    }

    if (Array.isArray(department_ids)) {
      for (const rawDeptId of department_ids) {
        const did = String(rawDeptId || '').trim();
        if (!did) continue;
        const matched = deptById.get(did);
        if (!matched) {
          const anyDept = db.prepare('SELECT id, enterprise_id FROM departments WHERE id = ? LIMIT 1').get(did);
          if (anyDept) {
            throw createHttpError(
              tr('不可向其他企业的部门分享会话', 'Cannot share sessions with departments of another enterprise'),
              403
            );
          }
          throw createHttpError(tr(`目标部门不存在: ${did}`, `Target department not found: ${did}`), 400);
        }
        addDeptTarget(matched);
      }
    }

    if (Array.isArray(recipients)) {
      for (const rawTerm of recipients) {
        const term = String(rawTerm ?? '').trim();
        if (!term) continue;
        const lower = term.toLowerCase();
        const numVal = Number(term);
        let matched = Number.isFinite(numVal) && numVal > 0 ? userById.get(numVal) : null;
        if (!matched) {
          matched = entUsers.find(
            (u) =>
              String(u.username || '').toLowerCase() === lower ||
              String(u.employee_id || '').toLowerCase() === lower ||
              String(u.email || '').toLowerCase() === lower ||
              String(u.display_name || '').toLowerCase() === lower
          );
        }
        if (!matched) {
          throw createHttpError(
            tr(`未在当前组织中找到匹配的同事: ${term}`, `No matching colleague found in the organization: ${term}`),
            400
          );
        }
        addUserTarget(matched);
      }
    }

    if (Array.isArray(departments)) {
      for (const rawTerm of departments) {
        const term = String(rawTerm ?? '').trim();
        if (!term) continue;
        const lower = term.toLowerCase();
        const matched =
          deptById.get(term) ||
          entDepts.find(
            (d) => String(d.code || '').toLowerCase() === lower || String(d.name || '').toLowerCase() === lower
          );
        if (!matched) {
          throw createHttpError(
            tr(`未在当前组织中找到匹配的部门: ${term}`, `No matching department found in the organization: ${term}`),
            400
          );
        }
        addDeptTarget(matched);
      }
    }

    if (resolved.length === 0) {
      throw createHttpError(
        tr('请至少选择一位同组织同事或一个部门', 'Please select at least one colleague or department in your organization'),
        400
      );
    }

    return resolved;
  }

  function resolveShareSessionIds(row) {
    const parsed = safeJsonParse(row?.session_ids_json, []);
    const list = Array.isArray(parsed)
      ? Array.from(new Set(parsed.map((id) => String(id || '').trim()).filter(Boolean)))
      : [];
    if (list.length > 0) {
      return list;
    }
    const fallback = String(row?.session_id || '').trim();
    return fallback ? [fallback] : [];
  }

  function resolveShareAgentTypes(row) {
    const parsed = safeJsonParse(row?.agent_types_json, []);
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(parsed.map((a) => String(a || '').trim()).filter(Boolean))
    ).sort();
  }

  function resolveTargetSessionBundle(
    {
      session_id = '',
      session_ids = [],
      share_scope = '',
      project_key = '',
      project_name = '',
      agent_types = []
    } = {},
    {
      effectiveScope = null,
      user = null,
      notFoundMsg = tr('未找到会话或无权分享此会话', 'Session not found or permission denied to share'),
      allowedParentSessionIds = null,
      allowedParentEnterpriseId = ''
    } = {}
  ) {
    const cleanSessionId = String(session_id || '').trim();
    const rawSessionIds = Array.isArray(session_ids)
      ? Array.from(new Set(session_ids.map((id) => String(id || '').trim()).filter(Boolean)))
      : [];
    const cleanProjectKey = String(project_key || '').trim();
    const reqScope = String(share_scope || '').trim().toLowerCase();
    const rawAgents = Array.isArray(agent_types)
      ? Array.from(new Set(agent_types.map((a) => String(a || '').trim().toLowerCase()).filter(Boolean)))
      : [];
    const agentFilterSet = new Set(rawAgents);

    let bundles = [];

    if (rawSessionIds.length > 0 || cleanSessionId) {
      const targetIds = rawSessionIds.length > 0 ? rawSessionIds : [cleanSessionId];
      if (targetIds.length > 200) {
        throw createHttpError(tr('单次最多组合分享 200 个会话', 'Cannot bundle more than 200 sessions at once'), 400);
      }
      for (const sid of targetIds) {
        let rows = collectSessionEventRows({ sessionId: sid, scope: effectiveScope });
        if (rows.length === 0 && allowedParentSessionIds?.has(sid) && allowedParentEnterpriseId) {
          rows = collectSessionEventRows({
            enterpriseId: allowedParentEnterpriseId,
            sessionId: sid,
            scope: null
          });
        }
        if (rows.length === 0) {
          throw createHttpError(notFoundMsg, 404);
        }
        if (agentFilterSet.size > 0) {
          const matchesAgent = rows.some(
            (r) => r.agent_type && agentFilterSet.has(String(r.agent_type).trim().toLowerCase())
          );
          if (!matchesAgent) {
            continue;
          }
        }
        bundles.push({ sessionId: sid, eventRows: rows });
      }
      if (bundles.length === 0) {
        throw createHttpError(notFoundMsg, 404);
      }
    } else if (reqScope === 'project' && cleanProjectKey) {
      const whereParts = ['project_key = ?'];
      const params = [cleanProjectKey];
      if (effectiveScope) {
        const sc = buildScopeClause(effectiveScope);
        whereParts.push(sc.sql);
        params.push(...sc.params);
      }
      const projRows = db
        .prepare(
          `
        SELECT session_id, enterprise_id, agent_type, timestamp, raw_meta_json
        FROM events
        WHERE ${whereParts.join(' AND ')}
        ORDER BY timestamp ASC, event_uid ASC
      `
        )
        .all(...params);

      if (projRows.length === 0) {
        throw createHttpError(notFoundMsg, 404);
      }

      const parentMap = buildParentSessionMap(projRows);
      const sessionMetaMap = new Map();
      for (const r of projRows) {
        const rawSid = String(r.session_id || '').trim();
        const effSid = resolveEffectiveSessionId(rawSid, parentMap);
        if (!effSid) continue;
        if (!sessionMetaMap.has(effSid)) {
          sessionMetaMap.set(effSid, {
            sessionId: effSid,
            enterpriseId: r.enterprise_id || 'ent-default',
            agents: new Set(),
            lastTs: r.timestamp || ''
          });
        }
        const m = sessionMetaMap.get(effSid);
        if (r.agent_type) m.agents.add(String(r.agent_type).trim().toLowerCase());
        if (r.timestamp && r.timestamp > m.lastTs) m.lastTs = r.timestamp;
      }

      const candidates = Array.from(sessionMetaMap.values())
        .filter((m) => {
          if (agentFilterSet.size === 0) return true;
          for (const a of m.agents) {
            if (agentFilterSet.has(a)) return true;
          }
          return false;
        })
        .sort((a, b) => String(b.lastTs).localeCompare(String(a.lastTs)))
        .slice(0, 200);

      for (const c of candidates) {
        const rows = collectSessionEventRows({
          enterpriseId: c.enterpriseId,
          sessionId: c.sessionId,
          scope: effectiveScope
        });
        if (rows.length > 0) {
          bundles.push({ sessionId: c.sessionId, eventRows: rows });
        }
      }

      if (bundles.length === 0) {
        throw createHttpError(notFoundMsg, 404);
      }
    } else {
      throw createHttpError(tr('session_id 不能为空', 'session_id cannot be empty'), 400);
    }

    const enterpriseIds = Array.from(
      new Set(bundles.map((b) => b.eventRows[0]?.enterprise_id || user?.enterprise_id || 'ent-default'))
    );
    if (enterpriseIds.length > 1) {
      throw createHttpError(
        tr('不可跨企业组合分享会话', 'Cannot bundle sessions across different enterprises'),
        403
      );
    }

    const enterpriseId = enterpriseIds[0] || user?.enterprise_id || 'ent-default';
    const role = user ? normalizeRole(user.role) : 'super_admin';
    if (role !== 'super_admin' && user?.enterprise_id && user.enterprise_id !== enterpriseId) {
      throw createHttpError(tr('无权跨企业分享会话', 'Cannot share sessions across enterprises'), 403);
    }

    const resolvedSessionIds = bundles.map((b) => b.sessionId);
    const primarySessionId = resolvedSessionIds[0];
    const primaryRows = bundles[0].eventRows;
    const allBundleRows = bundles.flatMap((b) => b.eventRows);

    const agentsSet = new Set();
    for (const b of bundles) {
      const rootRows = b.eventRows.filter((r) => String(r.session_id || '').trim() === b.sessionId);
      const ref = rootRows.length > 0 ? rootRows : b.eventRows;
      for (const r of ref) {
        if (r.agent_type) agentsSet.add(String(r.agent_type).trim());
      }
    }
    const resolvedAgentTypes = Array.from(agentsSet).sort();

    const finalScope = reqScope === 'project' || resolvedSessionIds.length > 1 ? 'project' : 'session';
    const resolveAlias = loadProjectAliasLookup({ enterpriseId });
    const rawProjectKey = cleanProjectKey || String(primaryRows[0]?.project_key || '').trim();
    const rawProjectName = primaryRows[0]?.project_name || rawProjectKey;
    const resolvedProjectName =
      String(project_name || '').trim() || resolveAlias(rawProjectKey, enterpriseId, rawProjectName);

    const derivedTitle =
      finalScope === 'project'
        ? tr(
            `${resolvedProjectName || rawProjectKey || '项目会话'}（${resolvedAgentTypes.join(' / ') || 'AI'} · ${resolvedSessionIds.length} 个会话）`,
            `${resolvedProjectName || rawProjectKey || 'Project Sessions'} (${resolvedAgentTypes.join(' / ') || 'AI'} · ${resolvedSessionIds.length} sessions)`
          )
        : deriveSessionTitle([...primaryRows].reverse(), primarySessionId);

    return {
      enterpriseId,
      bundles,
      primaryRows,
      allBundleRows,
      primarySessionId,
      resolvedSessionIds,
      resolvedAgentTypes,
      finalScope,
      rawProjectKey,
      resolvedProjectName,
      derivedTitle
    };
  }

  function buildBundledDetailData({ enterpriseId, row, limit = 300, resolveAlias }) {
    const safeLimit = clampInt(limit, 300, 1, 1000);
    const sids = resolveShareSessionIds(row);
    const sessions = [];
    const allRawRows = [];
    const allTurns = [];

    for (const sid of sids) {
      const evRows = collectSessionEventRows({ enterpriseId, sessionId: sid });
      if (evRows.length === 0) continue;
      allRawRows.push(...evRows);

      const summary = buildSessionDetailSummary(sid, evRows, resolveAlias);
      const allEvents = evRows.map((r) => {
        const ev = deserializeEventRow(r);
        ev.project_name = resolveAlias(ev.project_key, r.enterprise_id, ev.project_name);
        return ev;
      });
      const consolidated = consolidateSessionEvents(allEvents, sid);
      summary.turn_count = consolidated.turns.length;

      const filesTouched = buildFilesTouchedFromRows(evRows);
      sessions.push({
        session: summary,
        events: consolidated.turns.slice(-safeLimit),
        total_events: consolidated.turns.length,
        raw_event_count: consolidated.raw_event_count,
        subagent_summaries: consolidated.subagent_summaries,
        files_touched: filesTouched
      });
      allTurns.push(...consolidated.turns);
    }

    allTurns.sort(
      (a, b) =>
        String(a.timestamp || '').localeCompare(String(b.timestamp || '')) ||
        String(a.event_uid || '').localeCompare(String(b.event_uid || ''))
    );

    const files_touched = buildFilesTouchedFromRows(allRawRows);
    const subagent_summaries = sessions.flatMap((s) => s.subagent_summaries || []);
    const raw_event_count = sessions.reduce((sum, s) => sum + Number(s.raw_event_count || 0), 0);

    return {
      sessions,
      allRawRows,
      events: allTurns.slice(-safeLimit),
      total_events: allTurns.length,
      raw_event_count,
      subagent_summaries,
      files_touched
    };
  }

  function formatArtifactSizeBrief(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${Math.round(n)} B`;
  }

  function buildMcpHandoffPrompt(share, { mcpUrl = '', apiKey = '', artifacts = [], chainArtifacts = [] } = {}) {
    const lang = getCurrentLang();
    const stageLabel = getShareStageLabel(share.stage, lang);
    const sids = resolveShareSessionIds(share);
    const effectiveArtifacts =
      Array.isArray(chainArtifacts) && chainArtifacts.length > 0
        ? chainArtifacts
        : Array.isArray(artifacts)
        ? artifacts
        : [];

    if (lang === 'en') {
      const scopeHint =
        sids.length > 1 || share.share_scope === 'project'
          ? ` (Project scope, ${sids.length} sessions)`
          : '';
      const endpoint = String(mcpUrl || '').trim() || '<AgentFlow Server URL>/mcp';
      const baseUrl = endpoint.endsWith('/mcp') ? endpoint.slice(0, -4) : '<AgentFlow Server URL>';
      const token = String(apiKey || '').trim() || '<Your personal API Key (mr_pat_...)>';
      const header = [
        '[AgentFlow MCP Configuration]',
        `- MCP Endpoint (Streamable HTTP): ${endpoint}`,
        `- Auth Header: Authorization: Bearer ${token}`,
        `- Usage: Prefer your configured agent-flow MCP tool; if not configured, send POST requests (JSON-RPC 2.0 tools/call with Authorization: Bearer ${token} and Content-Type: application/json) or add the serverUrl and auth header in your MCP settings.`
      ].join('\n');

      if (effectiveArtifacts.length === 0) {
        const body = `Please call the AgentFlow MCP tool get_shared_session(share_id="${share.id}") to read the context and conversation history of "${share.title}"${scopeHint} (Stage: ${stageLabel}), summarize key decisions, constraints, and action items into working memory. Because session logs only store prompts and text outputs, if this share has attached deliverables (artifacts / chain_artifacts), also read them with get_shared_artifact(share_id="${share.id}", artifact_id="<artifact_id>") or the download URL. Once absorbed, call acknowledge_shared_session(share_id="${share.id}", memory_note="Your handoff summary") to send an acknowledgment.`;
        return `${header}\n\n${body}`;
      }

      const maxListed = 10;
      const artifactLines = effectiveArtifacts.slice(0, maxListed).map((art) => {
        const artStage = getShareStageLabel(art.stage, 'en');
        const dlPath = `/api/v1/shares/${encodeURIComponent(share.id)}/artifacts/${encodeURIComponent(art.id)}/download`;
        const notePart = art.note ? `, note: ${art.note}` : '';
        return `- ${art.file_name} (artifact_id="${art.id}", ${formatArtifactSizeBrief(art.file_size)}, stage: ${artStage}${notePart}) · Download: ${baseUrl}${dlPath}`;
      });
      if (effectiveArtifacts.length > maxListed) {
        artifactLines.push(
          `- ...${effectiveArtifacts.length - maxListed} more artifacts available in chain_artifacts after calling get_shared_session`
        );
      }

      const body = [
        `Please call the AgentFlow MCP tool get_shared_session(share_id="${share.id}") to read the context and conversation history of "${share.title}"${scopeHint} (Stage: ${stageLabel}).`,
        `Because session logs only record prompts and text replies, ${effectiveArtifacts.length} local deliverable artifact(s) are attached to this handoff — please inspect them before forming your working memory:`,
        '',
        `[Attached Session Deliverables (${effectiveArtifacts.length})]`,
        ...artifactLines,
        '',
        '[How to Read or Download Deliverables]',
        `- Text / Docs / Code: Call get_shared_artifact(share_id="${share.id}", artifact_id="<artifact_id>") to read the full text (supports offset pagination for large files).`,
        `- Images / PDFs / Archives: Call get_shared_artifact(share_id="${share.id}", artifact_id="<artifact_id>") (images return inline) or download with GET + Authorization: Bearer ${token}.`,
        '',
        `After absorbing the context and deliverables, call acknowledge_shared_session(share_id="${share.id}", memory_note="Your handoff summary covering key artifact findings") to confirm receipt.`
      ].join('\n');
      return `${header}\n\n${body}`;
    }

    const scopeHint =
      sids.length > 1 || share.share_scope === 'project' ? `（项目范围，共 ${sids.length} 个会话）` : '';
    const endpoint = String(mcpUrl || '').trim() || '<AgentFlow 服务地址>/mcp';
    const baseUrl = endpoint.endsWith('/mcp') ? endpoint.slice(0, -4) : '<AgentFlow 服务地址>';
    const token = String(apiKey || '').trim() || '<你的个人 API Key (mr_pat_...)>';
    const header = [
      '【AgentFlow MCP 调用配置】',
      `- MCP 地址（Streamable HTTP）：${endpoint}`,
      `- 认证请求头：Authorization: Bearer ${token}`,
      `- 调用方式：优先使用已配置的 agent-flow MCP 工具；若未配置，请直接向上述 MCP 地址发送 POST 请求（JSON-RPC 2.0 tools/call，携带 Authorization: Bearer ${token} 与 Content-Type: application/json），或在 MCP 配置中添加该 serverUrl 与认证头。`
    ].join('\n');

    if (effectiveArtifacts.length === 0) {
      const body = `请调用 AgentFlow MCP 工具 get_shared_session(share_id="${share.id}") 读取「${share.title}」${scopeHint}（阶段：${stageLabel}）的上下文与历史会话，梳理核心结论、约束与待办并形成工作记忆；由于会话记录仅保存提问（prompt）与模型文本输出，若该分享后续追加或包含交付产物（artifacts / chain_artifacts），请一并调用 get_shared_artifact(share_id="${share.id}", artifact_id="<artifact_id>") 或通过下载地址获取；吸收完成后请调用 acknowledge_shared_session(share_id="${share.id}", memory_note="你的接力理解摘要") 发送记忆回执。`;
      return `${header}\n\n${body}`;
    }

    const maxListed = 10;
    const artifactLines = effectiveArtifacts.slice(0, maxListed).map((art) => {
      const artStage = art.stage_label || SHARE_STAGES[art.stage]?.label || art.stage || '协作';
      const dlPath = `/api/v1/shares/${encodeURIComponent(share.id)}/artifacts/${encodeURIComponent(art.id)}/download`;
      const notePart = art.note ? `，说明：${art.note}` : '';
      return `- ${art.file_name} (artifact_id="${art.id}", ${formatArtifactSizeBrief(art.file_size)}, 阶段：${artStage}${notePart}) · 下载：${baseUrl}${dlPath}`;
    });
    if (effectiveArtifacts.length > maxListed) {
      artifactLines.push(
        `- ...其余 ${effectiveArtifacts.length - maxListed} 个产物请在调用 get_shared_session 后查看完整 chain_artifacts 清单`
      );
    }

    const body = [
      `请调用 AgentFlow MCP 工具 get_shared_session(share_id="${share.id}") 读取「${share.title}」${scopeHint}（阶段：${stageLabel}）的上下文与历史会话。`,
      `由于会话记录仅保存提问（prompt）与模型文本输出，本次流转额外随附了 ${effectiveArtifacts.length} 个本地交付产物，请务必一并读取核对后再形成工作记忆：`,
      '',
      `【随附会话交付产物（共 ${effectiveArtifacts.length} 个）】`,
      ...artifactLines,
      '',
      '【产物读取与下载方式】',
      `- 文本 / 文档 / 代码类产物：调用 get_shared_artifact(share_id="${share.id}", artifact_id="<artifact_id>") 直接读取完整内容（大文件支持通过 offset 分段读取）。`,
      `- 图片 / PDF / 压缩包等二进制产物：可调用 get_shared_artifact(share_id="${share.id}", artifact_id="<artifact_id>")（图片支持直接返回图像），或携带请求头 Authorization: Bearer ${token} 对上述下载地址发起 GET 请求下载到本地工作区。`,
      '',
      `吸收上下文与随附产物后，请调用 acknowledge_shared_session(share_id="${share.id}", memory_note="你的接力理解摘要（含已核对的关键产物要点）") 发送记忆回执。`
    ].join('\n');

    return `${header}\n\n${body}`;
  }

  function buildMemoryBrief({ share, session, events, filesTouched, relayChain, chainArtifacts = [] }) {
    const lang = getCurrentLang();
    const stageLabel = getShareStageLabel(share.stage, lang);
    const maxTurns = 60;
    const omitted = events.length > maxTurns ? events.length - maxTurns : 0;
    const slice = omitted > 0 ? events.slice(-maxTurns) : events;

    if (lang === 'en') {
      const lines = [
        `# Handoff Session Brief: ${share.title}`,
        '',
        `- **Share ID**: \`${share.id}\``,
        `- **Stage**: ${stageLabel} (\`${share.stage}\`)`,
        `- **Shared By**: ${share.shared_by_name || share.shared_by_username || 'Colleague'}${share.shared_by_department ? ` (${share.shared_by_department})` : ''}`,
        `- **Project**: ${share.project_name || share.project_key || 'Unspecified'}${session?.git_branch ? ` · Branch \`${session.git_branch}\`` : ''}`,
        `- **Source Session ID**: \`${share.session_id}\``,
        `- **Shared At**: ${share.created_at}`,
        ''
      ];

      if (share.handoff_note) {
        lines.push('## Handoff Notes', share.handoff_note, '');
      }

      if (Array.isArray(relayChain) && relayChain.length > 1) {
        lines.push('## Relay Chain');
        relayChain.forEach((step, idx) => {
          const stepLabel = getShareStageLabel(step.stage, 'en');
          const marker = step.is_current ? ' **[Current]**' : '';
          if (step.is_restricted) {
            lines.push(`${idx + 1}. **${stepLabel}** · Restricted branch`);
          } else {
            lines.push(
              `${idx + 1}. **${stepLabel}** · ${step.shared_by_name || 'Colleague'}: ${step.title}${marker}${step.handoff_note ? ` — ${step.handoff_note}` : ''}`
            );
          }
        });
        lines.push('');
      }

      if (Array.isArray(chainArtifacts) && chainArtifacts.length > 0) {
        lines.push(`## Deliverables & Attachments (${chainArtifacts.length})`);
        for (const art of chainArtifacts.slice(0, 30)) {
          const dlTarget = art.download_url || art.download_path || '';
          const artStage = getShareStageLabel(art.stage, 'en');
          lines.push(
            `- **Round ${art.round_number} · ${artStage}** \`${art.file_name}\` (artifact_id=\`${art.id}\`, ${art.file_size} bytes, ${art.mime_type}) — Uploaded by: ${art.uploaded_by_name || art.uploaded_by_username || 'Colleague'}${art.note ? `; Note: ${art.note}` : ''} · Download: \`${dlTarget}\``
          );
          if (art.text_preview) {
            const snippet = String(art.text_preview).slice(0, 1200).trim();
            lines.push('  ```', snippet, '  ```');
          }
          if (!art.text_preview || String(art.text_preview).includes('...(truncated)') || Number(art.file_size || 0) > 1200) {
            lines.push(`  - Read full content: \`get_shared_artifact(share_id="${share.id}", artifact_id="${art.id}")\``);
          }
        }
        lines.push('');
      }

      if (Array.isArray(filesTouched) && filesTouched.length > 0) {
        lines.push('## Files Touched');
        for (const f of filesTouched.slice(0, 30)) {
          lines.push(`- \`${f.path}\` (${f.touch_count} touches)`);
        }
        lines.push('');
      }

      lines.push(`## Conversation Turns (${events.length} total, chronological)`);
      if (omitted > 0) {
        lines.push(`> Note: ${omitted} earlier turn(s) omitted; showing the latest ${slice.length} turns in full.`, '');
      }

      slice.forEach((ev, idx) => {
        const turnNum = omitted + idx + 1;
        lines.push(`### Turn ${turnNum} · ${ev.timestamp} · ${ev.agent_type}${ev.model ? ` (${ev.model})` : ''}`);
        if (ev.prompt) {
          lines.push(`- **Prompt**: ${ev.prompt.replace(/\s+/g, ' ').trim().slice(0, 600)}`);
        }
        const answer = ev.response_summary || ev.work_summary;
        if (answer) {
          lines.push(`- **Outcome / Output**: ${answer.replace(/\s+/g, ' ').trim().slice(0, 800)}`);
        }
        if (Array.isArray(ev.files_touched) && ev.files_touched.length > 0) {
          lines.push(`- **Files Modified**: ${ev.files_touched.slice(0, 12).map((p) => `\`${p}\``).join(', ')}`);
        }
        lines.push('');
      });

      lines.push('## AI Handoff Memory Instructions');
      lines.push('1. Internalize the requirements, design decisions, API contracts, boundaries, and handoff notes above as context for this session.');
      let nextStep = 2;
      if (Array.isArray(chainArtifacts) && chainArtifacts.length > 0) {
        lines.push(
          `${nextStep}. Note: Session logs only include prompts and model text outputs; call \`get_shared_artifact(share_id="${share.id}", artifact_id="...")\` to inspect the ${chainArtifacts.length} attached deliverable(s) and include key findings in working memory.`
        );
        nextStep += 1;
      }
      lines.push(
        `${nextStep}. Proceed directly with the downstream task using this context without asking the sender to repeat details.`,
        `${nextStep + 1}. After absorbing the handoff, call \`acknowledge_shared_session(share_id="${share.id}", memory_note="...")\` to record your handoff summary.`
      );
      return lines.join('\n');
    }

    const lines = [
      `# 协作接力会话简报：${share.title}`,
      '',
      `- **分享 ID**: \`${share.id}\``,
      `- **接力阶段**: ${stageLabel} (\`${share.stage}\`)`,
      `- **分享人**: ${share.shared_by_name || share.shared_by_username || '同事'}${share.shared_by_department ? `（${share.shared_by_department}）` : ''}`,
      `- **关联项目**: ${share.project_name || share.project_key || '未指定'}${session?.git_branch ? ` · 分支 \`${session.git_branch}\`` : ''}`,
      `- **原始会话 ID**: \`${share.session_id}\``,
      `- **分享时间**: ${share.created_at}`,
      ''
    ];

    if (share.handoff_note) {
      lines.push('## 交接说明', share.handoff_note, '');
    }

    if (Array.isArray(relayChain) && relayChain.length > 1) {
      lines.push('## 协作接力链');
      relayChain.forEach((step, idx) => {
        const stepLabel = SHARE_STAGES[step.stage]?.label || step.stage;
        const marker = step.is_current ? ' **[当前]**' : '';
        if (step.is_restricted) {
          lines.push(`${idx + 1}. **${stepLabel}** · 受限分支节点`);
        } else {
          lines.push(
            `${idx + 1}. **${stepLabel}** · ${step.shared_by_name || '同事'}：${step.title}${marker}${step.handoff_note ? ` — ${step.handoff_note}` : ''}`
          );
        }
      });
      lines.push('');
    }

    if (Array.isArray(chainArtifacts) && chainArtifacts.length > 0) {
      lines.push(`## 协作交付物与附件（共 ${chainArtifacts.length} 个）`);
      for (const art of chainArtifacts.slice(0, 30)) {
        const dlTarget = art.download_url || art.download_path || '';
        lines.push(
          `- **Round ${art.round_number} · ${art.stage_label || art.stage}** \`${art.file_name}\` (artifact_id=\`${art.id}\`, ${art.file_size} bytes, ${art.mime_type}) — 上传人：${art.uploaded_by_name || art.uploaded_by_username || '同事'}${art.note ? `；说明：${art.note}` : ''} · 下载：\`${dlTarget}\``
        );
        if (art.text_preview) {
          const snippet = String(art.text_preview).slice(0, 1200).trim();
          lines.push('  ```', snippet, '  ```');
        }
        if (!art.text_preview || String(art.text_preview).includes('...(truncated)') || Number(art.file_size || 0) > 1200) {
          lines.push(`  - 读取完整内容：\`get_shared_artifact(share_id="${share.id}", artifact_id="${art.id}")\``);
        }
      }
      lines.push('');
    }

    if (Array.isArray(filesTouched) && filesTouched.length > 0) {
      lines.push('## 涉及文件');
      for (const f of filesTouched.slice(0, 30)) {
        lines.push(`- \`${f.path}\` (${f.touch_count} 次)`);
      }
      lines.push('');
    }

    lines.push(`## 会话对话脉络（共 ${events.length} 轮，按时间正序）`);
    if (omitted > 0) {
      lines.push(`> 注：较早的 ${omitted} 轮记录已省略，以下保留最近 ${slice.length} 轮完整上下文。`, '');
    }

    slice.forEach((ev, idx) => {
      const turnNum = omitted + idx + 1;
      lines.push(`### 第 ${turnNum} 轮 · ${ev.timestamp} · ${ev.agent_type}${ev.model ? ` (${ev.model})` : ''}`);
      if (ev.prompt) {
        lines.push(`- **提问/指令**: ${ev.prompt.replace(/\s+/g, ' ').trim().slice(0, 600)}`);
      }
      const answer = ev.response_summary || ev.work_summary;
      if (answer) {
        lines.push(`- **结论/产出**: ${answer.replace(/\s+/g, ' ').trim().slice(0, 800)}`);
      }
      if (Array.isArray(ev.files_touched) && ev.files_touched.length > 0) {
        lines.push(`- **变更文件**: ${ev.files_touched.slice(0, 12).map((p) => `\`${p}\``).join(', ')}`);
      }
      lines.push('');
    });

    lines.push('## AI 接力记忆指引');
    lines.push('1. 请将上述需求目标、设计决策、接口约定、已实现边界及交接说明内化为当前会话的上下文记忆。');
    let nextStep = 2;
    if (Array.isArray(chainArtifacts) && chainArtifacts.length > 0) {
      lines.push(
        `${nextStep}. 注意：会话记录仅包含提问（prompt）与模型文本输出；请务必调用 \`get_shared_artifact(share_id="${share.id}", artifact_id="...")\` 读取随附的 ${chainArtifacts.length} 个交付产物（文本支持分段读取，图片可直接查看；其他二进制文件可通过下载地址携带 API Key 下载），并将关键产物结论一并纳入工作记忆。`
      );
      nextStep += 1;
    }
    lines.push(
      `${nextStep}. 若用户需要继续推进下游工作，请直接承接该背景开展下一步任务，无需重复向同事口头对齐。`,
      `${nextStep + 1}. 完成吸收后，建议调用 \`acknowledge_shared_session(share_id="${share.id}", memory_note="...")\` 回传接力记忆摘要。`
    );

    return lines.join('\n');
  }

  function hydrateShares(shareRows, user) {
    if (!Array.isArray(shareRows) || shareRows.length === 0) {
      return [];
    }

    const shareIds = shareRows.map((r) => r.id);
    const idPlaceholders = shareIds.map(() => '?').join(', ');

    const targetRows = db
      .prepare(
        `
      SELECT share_id, target_type, target_id, target_name, target_sublabel, created_at
      FROM session_share_targets
      WHERE share_id IN (${idPlaceholders})
      ORDER BY id ASC
    `
      )
      .all(...shareIds);

    const receiptRows = db
      .prepare(
        `
      SELECT share_id, user_id, username, display_name, status, memory_note, linked_session_id,
             view_count, first_viewed_at, last_viewed_at, acknowledged_at
      FROM session_share_receipts
      WHERE share_id IN (${idPlaceholders})
      ORDER BY last_viewed_at DESC
    `
      )
      .all(...shareIds);

    const targetsByShare = new Map();
    for (const t of targetRows) {
      if (!targetsByShare.has(t.share_id)) targetsByShare.set(t.share_id, []);
      targetsByShare.get(t.share_id).push({
        target_type: t.target_type,
        target_id: t.target_id,
        target_name: t.target_name,
        target_sublabel: t.target_sublabel
      });
    }

    const receiptsByShare = new Map();
    for (const r of receiptRows) {
      if (!receiptsByShare.has(r.share_id)) receiptsByShare.set(r.share_id, []);
      receiptsByShare.get(r.share_id).push({
        user_id: Number(r.user_id),
        username: r.username,
        display_name: r.display_name,
        status: r.status,
        memory_note: r.memory_note,
        linked_session_id: r.linked_session_id,
        view_count: Number(r.view_count || 1),
        first_viewed_at: r.first_viewed_at,
        last_viewed_at: r.last_viewed_at,
        acknowledged_at: r.acknowledged_at || null
      });
    }

    const rootIds = Array.from(new Set(shareRows.map((r) => r.root_share_id || r.id).filter(Boolean)));
    const relayCountByRoot = new Map();
    if (rootIds.length > 0) {
      const rootPh = rootIds.map(() => '?').join(', ');
      const rootCounts = db
        .prepare(
          `
        SELECT root_share_id, COUNT(*) AS cnt
        FROM session_shares
        WHERE status = 'active' AND root_share_id IN (${rootPh})
        GROUP BY root_share_id
      `
        )
        .all(...rootIds);
      for (const rc of rootCounts) {
        relayCountByRoot.set(rc.root_share_id, Number(rc.cnt || 1));
      }
    }

    const getBundleStats = (entId, sids) => {
      if (!sids.length) return {};
      const ph = sids.map(() => '?').join(', ');
      return (
        db
          .prepare(
            `
          SELECT
            COUNT(*) AS total_events,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            MAX(agent_type) AS agent_type,
            MAX(model) AS model,
            MIN(timestamp) AS first_activity_at,
            MAX(timestamp) AS last_activity_at
          FROM events
          WHERE enterprise_id = ? AND session_id IN (${ph})
        `
          )
          .get(entId, ...sids) || {}
      );
    };

    const artifactsByShare = new Map();
    const chainArtifactListByRoot = new Map();
    const chainTreeById = new Map();
    const chainTargetsByShare = new Map();
    const chainRowAuthCache = new Map();
    if (rootIds.length > 0) {
      const rootPh = rootIds.map(() => '?').join(', ');
      const chainMetaRows = db
        .prepare(
          `
        SELECT id, parent_share_id, root_share_id, enterprise_id, shared_by_user_id, status
        FROM session_shares
        WHERE status = 'active' AND (root_share_id IN (${rootPh}) OR id IN (${idPlaceholders}))
      `
        )
        .all(...rootIds, ...shareIds);
      const chainIds = [];
      for (const cm of chainMetaRows) {
        chainTreeById.set(cm.id, cm);
        chainIds.push(cm.id);
      }
      if (chainIds.length > 0) {
        const chPh = chainIds.map(() => '?').join(', ');
        const chTargetRows = db
          .prepare(
            `SELECT share_id, target_type, target_id FROM session_share_targets WHERE share_id IN (${chPh})`
          )
          .all(...chainIds);
        for (const tr of chTargetRows) {
          if (!chainTargetsByShare.has(tr.share_id)) chainTargetsByShare.set(tr.share_id, []);
          chainTargetsByShare.get(tr.share_id).push(tr);
        }
      }

      const artRows = db
        .prepare(
          `
        SELECT *
        FROM session_share_artifacts
        WHERE status = 'active' AND (root_share_id IN (${rootPh}) OR share_id IN (${idPlaceholders}))
        ORDER BY round_number ASC, created_at ASC, id ASC
      `
        )
        .all(...rootIds, ...shareIds);
      const entByShareId = new Map(shareRows.map((sr) => [sr.id, { entId: sr.enterprise_id, owner: sr.shared_by_user_id }]));
      for (const ar of artRows) {
        const chainInfo = chainTreeById.get(ar.share_id);
        const ownerInfo = entByShareId.get(ar.share_id) || {
          entId: chainInfo?.enterprise_id || ar.enterprise_id,
          owner: chainInfo?.shared_by_user_id ?? null
        };
        const hydrated = hydrateArtifactRow(ar, {
          user,
          parentOwnerUserId: ownerInfo.owner,
          entId: ownerInfo.entId,
          includePreview: false,
          downloadPath: ar.share_id
            ? `/api/v1/shares/${encodeURIComponent(ar.share_id)}/artifacts/${encodeURIComponent(ar.id)}/download`
            : ''
        });
        if (ar.share_id) {
          if (!artifactsByShare.has(ar.share_id)) artifactsByShare.set(ar.share_id, []);
          artifactsByShare.get(ar.share_id).push(hydrated);
        }
        const rk = ar.root_share_id || ar.share_id;
        if (rk) {
          if (!chainArtifactListByRoot.has(rk)) chainArtifactListByRoot.set(rk, []);
          chainArtifactListByRoot.get(rk).push(hydrated);
        }
      }
    }

    const downstreamCountByShare = new Map();
    const myHandedOffParentIds = new Set();
    if (shareIds.length > 0) {
      const childRows = db
        .prepare(
          `
        SELECT parent_share_id, shared_by_user_id
        FROM session_shares
        WHERE status = 'active' AND parent_share_id IN (${idPlaceholders})
      `
        )
        .all(...shareIds);
      const vId = user?.id ? Number(user.id) : null;
      for (const cr of childRows) {
        if (!cr.parent_share_id) continue;
        downstreamCountByShare.set(
          cr.parent_share_id,
          (downstreamCountByShare.get(cr.parent_share_id) || 0) + 1
        );
        if (vId && cr.shared_by_user_id && Number(cr.shared_by_user_id) === vId) {
          myHandedOffParentIds.add(cr.parent_share_id);
        }
      }
    }

    const viewerId = user?.id ? Number(user.id) : null;
    const role = user ? normalizeRole(user.role) : 'super_admin';

    return shareRows.map((row) => {
      const targets = targetsByShare.get(row.id) || [];
      const receipts = receiptsByShare.get(row.id) || [];
      const authz = isUserAuthorizedForShare(row, user, targets);
      const myReceipt = viewerId ? receipts.find((r) => r.user_id === viewerId) || null : null;
      const sids = resolveShareSessionIds(row);
      const stat = getBundleStats(row.enterprise_id, sids);
      const storedAgents = resolveShareAgentTypes(row);
      const agentTypes =
        storedAgents.length > 0 ? storedAgents : stat.agent_type ? [stat.agent_type] : [];
      const shareScope = row.share_scope || (sids.length > 1 ? 'project' : 'session');
      const stageMeta = SHARE_STAGES[row.stage] || SHARE_STAGES.general;
      const rootId = row.root_share_id || row.id;
      const canManage =
        role === 'super_admin' ||
        (role === 'org_admin' && user?.enterprise_id === row.enterprise_id) ||
        authz.isSharer;
      const shareArts = artifactsByShare.get(row.id) || [];
      const ancestorIds = collectAncestorShareIds(row.id, chainTreeById);
      const rootArts = (chainArtifactListByRoot.get(rootId) || []).filter((ar) => {
        if (!ar.share_id || ar.share_id === row.id || ancestorIds.has(ar.share_id)) {
          return true;
        }
        if (chainRowAuthCache.has(ar.share_id)) {
          return chainRowAuthCache.get(ar.share_id);
        }
        const cm = chainTreeById.get(ar.share_id);
        const allowed = cm
          ? isUserAuthorizedForShare(cm, user, chainTargetsByShare.get(ar.share_id) || []).allowed
          : false;
        chainRowAuthCache.set(ar.share_id, allowed);
        return allowed;
      });
      const receiptStatus = myReceipt?.status || '';
      let myStatus = 'pending';
      if (receiptStatus === 'ignored') {
        myStatus = 'ignored';
      } else if (receiptStatus === 'handed_off' || myHandedOffParentIds.has(row.id)) {
        myStatus = 'handed_off';
      } else if (receiptStatus === 'acknowledged') {
        myStatus = 'acknowledged';
      }

      return {
        id: row.id,
        enterprise_id: row.enterprise_id,
        session_id: row.session_id,
        session_ids: sids,
        session_count: sids.length,
        share_scope: shareScope,
        agent_types: agentTypes,
        project_key: row.project_key,
        project_name: row.project_name || row.project_key,
        title: row.title,
        stage: stageMeta.key,
        stage_label: getShareStageLabel(stageMeta.key),
        next_stage: stageMeta.next,
        handoff_note: row.handoff_note || '',
        parent_share_id: row.parent_share_id || null,
        root_share_id: rootId,
        relay_depth: relayCountByRoot.get(rootId) || 1,
        shared_by_user_id: row.shared_by_user_id ? Number(row.shared_by_user_id) : null,
        shared_by_username: row.shared_by_username || '',
        shared_by_name: row.shared_by_name || '',
        shared_by_department: row.shared_by_department || '',
        status: row.status,
        created_at: row.created_at,
        updated_at: row.updated_at,
        targets,
        receipts,
        acknowledged_count: receipts.filter((r) => r.status === 'acknowledged').length,
        handed_off_count: receipts.filter((r) => r.status === 'handed_off').length,
        ignored_count: receipts.filter((r) => r.status === 'ignored').length,
        downstream_count: downstreamCountByShare.get(row.id) || 0,
        viewed_count: receipts.length,
        my_receipt: myReceipt,
        my_status: myStatus,
        is_sharer: authz.isSharer,
        is_recipient: authz.isRecipient,
        can_manage: canManage,
        artifact_count: shareArts.length,
        chain_artifact_count: rootArts.length,
        artifacts: shareArts,
        mcp_prompt: buildMcpHandoffPrompt(row, {
          artifacts: shareArts,
          chainArtifacts: rootArts
        }),
        session_stats: {
          total_events: Number(stat.total_events || 0),
          total_tokens: Number(stat.total_tokens || 0),
          agent_type: agentTypes[0] || stat.agent_type || '',
          model: stat.model || '',
          first_activity_at: stat.first_activity_at || null,
          last_activity_at: stat.last_activity_at || null
        }
      };
    });
  }

  function listShareColleagues({ enterpriseId = '', user = null } = {}) {
    const role = user ? normalizeRole(user.role) : 'super_admin';
    let targetEntId = '';
    if (role === 'super_admin') {
      const reqEnt = String(enterpriseId || '').trim();
      if (reqEnt) {
        const matched = db
          .prepare('SELECT id FROM enterprises WHERE id = ? OR slug = ? LIMIT 1')
          .get(reqEnt, reqEnt);
        targetEntId = matched?.id || reqEnt;
      } else {
        targetEntId = 'ent-default';
      }
    } else {
      targetEntId = String(user?.enterprise_id || '').trim() || 'ent-default';
    }

    const entRow = getEnterpriseById(targetEntId);
    if (!entRow) {
      return { enterprise: null, departments: [], users: [] };
    }

    const isSandboxEmployee =
      entRow.id === DEMO_SANDBOX_ENTERPRISE_ID && role === 'employee' && Boolean(user?.id);

    const departments = isSandboxEmployee
      ? []
      : db
          .prepare(
            `
      SELECT id, enterprise_id, parent_id, name, code, sort_order
      FROM departments
      WHERE enterprise_id = ?
      ORDER BY sort_order ASC, name ASC
    `
          )
          .all(entRow.id);

    const rawUserRows = db
      .prepare(
        `
      SELECT u.id, u.username, u.display_name, u.role, u.enterprise_id, u.department_id,
             u.employee_id, u.email, d.name AS department_name
      FROM admin_users u
      LEFT JOIN departments d ON d.id = u.department_id
      WHERE u.enterprise_id = ?
      ORDER BY u.id ASC
    `
      )
      .all(entRow.id);

    const userRows = isSandboxEmployee
      ? rawUserRows.filter(
          (u) => Number(u.id) === Number(user.id) || u.username === DEMO_BOT_USERNAME
        )
      : rawUserRows;

    return {
      enterprise: sanitizeEnterprise(entRow, { includeIngestKey: false }),
      departments: departments.map((d) => ({
        id: d.id,
        enterprise_id: d.enterprise_id,
        parent_id: d.parent_id || null,
        name: d.name,
        code: d.code || '',
        sort_order: Number(d.sort_order || 0)
      })),
      users: userRows.map((u) => ({
        id: Number(u.id),
        username: u.username,
        display_name: u.display_name || u.username,
        role: normalizeRole(u.role),
        department_id: u.department_id || null,
        department_name: u.department_name || '',
        employee_id: u.employee_id || '',
        email: u.email || ''
      }))
    };
  }

  function listShareableSessions({ days = 30, q = '', limit = 50, scope } = {}) {
    const win = resolveDateWindow({ days: clampInt(days, 30, 1, 365) });
    const tc = buildTimeClause(win);
    const sc = buildScopeClause(scope);
    const safeLimit = clampInt(limit, 50, 1, 200);
    const resolveAlias = loadProjectAliasLookup(scope);

    const rows = db
      .prepare(
        `
      SELECT event_uid, enterprise_id, session_id, agent_type, model,
             employee_id, employee_name, department,
             project_key, project_name, prompt, response_summary, work_summary,
             total_tokens, timestamp, raw_meta_json
      FROM events
      WHERE ${tc.sql} AND ${sc.sql} AND session_id != ''
      ORDER BY timestamp DESC, event_uid DESC
    `
      )
      .all(...tc.params, ...sc.params);

    const parentMap = new Map();
    for (const r of rows) {
      const sid = String(r.session_id || '').trim();
      if (!sid || parentMap.has(sid)) continue;
      const meta = safeJsonParse(r.raw_meta_json, {});
      const pid = String(meta?.parent_conversation_id || meta?.parent_thread_id || '').trim();
      if (pid && pid !== sid) {
        parentMap.set(sid, pid);
      }
    }

    const buckets = new Map();
    for (const r of rows) {
      const rawSid = String(r.session_id || '').trim();
      const sid = resolveEffectiveSessionId(rawSid, parentMap);
      if (!sid) continue;
      let b = buckets.get(sid);
      if (!b) {
        b = {
          session_id: sid,
          enterprise_id: r.enterprise_id || 'ent-default',
          project_key: r.project_key,
          project_name: resolveAlias(r.project_key, r.enterprise_id, r.project_name),
          agent_type: r.agent_type || 'unknown',
          agents_used: new Set(),
          employee_id: r.employee_id || '',
          employee_name: r.employee_name || r.employee_id || '',
          department: r.department || '',
          model: r.model || '',
          total_events: 0,
          total_tokens: 0,
          first_activity_at: r.timestamp,
          last_activity_at: r.timestamp,
          latest_summary: '',
          rows: [],
          rootRows: []
        };
        buckets.set(sid, b);
      }
      b.total_events += 1;
      b.total_tokens += Number(r.total_tokens || 0);
      if (r.agent_type) b.agents_used.add(r.agent_type);
      if (!b.model && r.model) b.model = r.model;
      if (r.timestamp && r.timestamp < b.first_activity_at) {
        b.first_activity_at = r.timestamp;
      }
      if (rawSid === sid || !b.latest_summary) {
        const s = deriveWorkSummary(r.work_summary, r.prompt, r.response_summary);
        if (s && (!b.latest_summary || rawSid === sid)) {
          b.latest_summary = s;
        }
      }
      b.rows.push(r);
      if (rawSid === sid) {
        b.rootRows.push(r);
      }
    }

    const needle = String(q || '').trim().toLowerCase();
    let list = Array.from(buckets.values()).map(({ rows: sbRows, rootRows, agents_used, ...rest }) => ({
      ...rest,
      agents_used: Array.from(agents_used).sort(),
      title: deriveSessionTitle(rootRows.length > 0 ? rootRows : sbRows, rest.session_id)
    }));

    if (needle) {
      list = list.filter((s) =>
        [s.title, s.project_name, s.project_key, s.session_id, s.latest_summary, s.employee_name]
          .join(' ')
          .toLowerCase()
          .includes(needle)
      );
    }

    list.sort(
      (a, b) =>
        String(b.last_activity_at || '').localeCompare(String(a.last_activity_at || '')) ||
        b.total_tokens - a.total_tokens
    );

    return {
      days: win.days,
      total: list.length,
      sessions: list.slice(0, safeLimit)
    };
  }

  function assertDemoSandboxShareTargetsAllowed(enterpriseId, user, targets) {
    const role = user ? normalizeRole(user.role) : 'super_admin';
    if (
      enterpriseId !== DEMO_SANDBOX_ENTERPRISE_ID ||
      role !== 'employee' ||
      user?.username === DEMO_BOT_USERNAME ||
      !Array.isArray(targets) ||
      targets.length === 0
    ) {
      return;
    }
    const botRow = db
      .prepare('SELECT id FROM admin_users WHERE enterprise_id = ? AND username = ? LIMIT 1')
      .get(DEMO_SANDBOX_ENTERPRISE_ID, DEMO_BOT_USERNAME);
    const allowedIds = new Set([String(user?.id || '')]);
    if (botRow?.id) {
      allowedIds.add(String(botRow.id));
    }
    const hasForbidden = targets.some(
      (t) => t.target_type !== 'user' || !allowedIds.has(String(t.target_id))
    );
    if (hasForbidden) {
      throw createHttpError(
        tr(
          '体验沙盒内账号相互隔离，不可向其他体验访客或整个体验部门分享会话',
          'Demo sandbox accounts are isolated from each other and cannot share sessions with other visitors or the whole demo department'
        ),
        403
      );
    }
  }

  function createSessionShare(
    {
      session_id = '',
      session_ids = [],
      share_scope = '',
      project_key = '',
      project_name = '',
      agent_types = [],
      title = '',
      stage = 'general',
      handoff_note = '',
      parent_share_id = null,
      user_ids = [],
      department_ids = [],
      recipients = [],
      departments = []
    } = {},
    { user = null, scope = null } = {}
  ) {
    const effectiveScope = scope || (user ? resolveUserScope(user) : null);
    const role = user ? normalizeRole(user.role) : 'super_admin';

    let parentRow = null;
    let allowedParentSessionIds = null;
    let allowedParentEnterpriseId = '';
    const cleanParentId = String(parent_share_id || '').trim();
    if (cleanParentId) {
      parentRow = db.prepare('SELECT * FROM session_shares WHERE id = ? LIMIT 1').get(cleanParentId);
      if (!parentRow || parentRow.status !== 'active') {
        throw createHttpError(
          tr('上级接力分享不存在或已撤销', 'Parent relay share does not exist or has been revoked'),
          404
        );
      }
      if (role !== 'super_admin' && user?.enterprise_id && user.enterprise_id !== parentRow.enterprise_id) {
        throw createHttpError(
          tr('不可跨企业建立接力分享', 'Cannot create relay shares across enterprises'),
          403
        );
      }
      const parentTargets = db
        .prepare('SELECT target_type, target_id FROM session_share_targets WHERE share_id = ?')
        .all(parentRow.id);
      const parentAuthz = isUserAuthorizedForShare(parentRow, user, parentTargets);
      if (!parentAuthz.allowed) {
        throw createHttpError(
          tr('无权基于该分享发起接力', 'Not allowed to continue a relay from this share'),
          403
        );
      }
      allowedParentEnterpriseId = parentRow.enterprise_id;
      allowedParentSessionIds = new Set(resolveShareSessionIds(parentRow));
    }

    const hasExplicitTarget = Boolean(
      String(session_id || '').trim() || (Array.isArray(session_ids) && session_ids.length > 0)
    );
    const parentFallbackSids =
      !hasExplicitTarget && allowedParentSessionIds && allowedParentSessionIds.size > 0
        ? Array.from(allowedParentSessionIds)
        : session_ids;

    const bundle = resolveTargetSessionBundle(
      {
        session_id,
        session_ids: parentFallbackSids,
        share_scope: share_scope || (!hasExplicitTarget ? parentRow?.share_scope || '' : ''),
        project_key: project_key || (!hasExplicitTarget ? parentRow?.project_key || '' : ''),
        project_name: project_name || (!hasExplicitTarget ? parentRow?.project_name || '' : ''),
        agent_types:
          Array.isArray(agent_types) && agent_types.length > 0
            ? agent_types
            : !hasExplicitTarget && parentRow
              ? resolveShareAgentTypes(parentRow)
              : []
      },
      {
        effectiveScope,
        user,
        notFoundMsg: tr('未找到该会话或无权分享此会话', 'Session not found or permission denied to share'),
        allowedParentSessionIds,
        allowedParentEnterpriseId
      }
    );
    const {
      enterpriseId,
      primaryRows,
      primarySessionId,
      resolvedSessionIds,
      resolvedAgentTypes,
      finalScope,
      rawProjectKey,
      resolvedProjectName,
      derivedTitle
    } = bundle;

    if (parentRow && parentRow.enterprise_id !== enterpriseId) {
      throw createHttpError(
        tr('不可跨企业建立接力分享', 'Cannot create relay shares across enterprises'),
        403
      );
    }

    const targets = resolveShareTargets(enterpriseId, {
      user_ids,
      department_ids,
      recipients,
      departments
    });
    assertDemoSandboxShareTargetsAllowed(enterpriseId, user, targets);

    const cleanTitle = String(title || '').trim().slice(0, 160) || derivedTitle;
    const cleanStage = normalizeShareStage(stage);
    const cleanNote = String(handoff_note ?? '').trim().slice(0, 4000);
    const shareId = `shr_${crypto.randomBytes(8).toString('hex')}`;
    const rootShareId = parentRow ? parentRow.root_share_id || parentRow.id : shareId;
    const now = new Date().toISOString();

    const sharedByUserId = user?.id ? Number(user.id) : null;
    const sharedByUsername = user?.username || '';
    const sharedByName = user?.display_name || user?.username || primaryRows[0].employee_name || tr('团队成员', 'Team Member');
    const sharedByDept = user?.department_name || primaryRows[0].department || '';

    const insertShareStmt = db.prepare(`
      INSERT INTO session_shares (
        id, enterprise_id, session_id, share_scope, session_ids_json, agent_types_json,
        project_key, project_name, title, stage, handoff_note,
        parent_share_id, root_share_id,
        shared_by_user_id, shared_by_username, shared_by_name, shared_by_department,
        status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
    `);

    const insertTargetStmt = db.prepare(`
      INSERT INTO session_share_targets (
        share_id, target_type, target_id, target_name, target_sublabel, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);

    db.exec('BEGIN IMMEDIATE;');
    try {
      insertShareStmt.run(
        shareId,
        enterpriseId,
        primarySessionId,
        finalScope,
        JSON.stringify(resolvedSessionIds),
        JSON.stringify(resolvedAgentTypes),
        rawProjectKey,
        resolvedProjectName,
        cleanTitle,
        cleanStage,
        cleanNote,
        parentRow ? parentRow.id : null,
        rootShareId,
        sharedByUserId,
        sharedByUsername,
        sharedByName,
        sharedByDept,
        now,
        now
      );
      for (const t of targets) {
        insertTargetStmt.run(shareId, t.target_type, t.target_id, t.target_name, t.target_sublabel, now);
      }
      if (parentRow && sharedByUserId && sharedByUserId > 0) {
        db.prepare(
          `
          INSERT INTO session_share_receipts (
            share_id, user_id, username, display_name, status, memory_note, linked_session_id,
            view_count, first_viewed_at, last_viewed_at, acknowledged_at
          ) VALUES (?, ?, ?, ?, 'handed_off', '', ?, 1, ?, ?, ?)
          ON CONFLICT(share_id, user_id) DO UPDATE SET
            username = excluded.username,
            display_name = excluded.display_name,
            status = 'handed_off',
            linked_session_id = CASE WHEN excluded.linked_session_id != '' THEN excluded.linked_session_id ELSE session_share_receipts.linked_session_id END,
            last_viewed_at = excluded.last_viewed_at,
            acknowledged_at = COALESCE(session_share_receipts.acknowledged_at, excluded.acknowledged_at)
        `
        ).run(
          parentRow.id,
          sharedByUserId,
          sharedByUsername,
          sharedByName,
          primarySessionId,
          now,
          now,
          now
        );
      }
      db.exec('COMMIT;');
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }

    const createdRow = db.prepare('SELECT * FROM session_shares WHERE id = ?').get(shareId);
    return hydrateShares([createdRow], user)[0];
  }

  function listSharedSessions(
    {
      box = 'received',
      stage = '',
      project = '',
      agent = '',
      q = '',
      unacknowledged_only = false,
      include_revoked = false,
      mineOnly = false,
      enterpriseId = '',
      limit = 50
    } = {},
    { user = null } = {}
  ) {
    const role = user ? normalizeRole(user.role) : 'super_admin';
    const safeLimit = clampInt(limit, 50, 1, 200);
    const cleanBox = ['received', 'sent', 'all'].includes(String(box || '').trim())
      ? String(box).trim()
      : 'received';

    let entFilter = '';
    if (role === 'super_admin') {
      const reqEnt = String(enterpriseId || '').trim();
      if (reqEnt) {
        const matched = db
          .prepare('SELECT id FROM enterprises WHERE id = ? OR slug = ? LIMIT 1')
          .get(reqEnt, reqEnt);
        entFilter = matched?.id || reqEnt;
      }
    } else {
      entFilter = String(user?.enterprise_id || '').trim() || 'ent-default';
    }

    const candidateRows = entFilter
      ? db.prepare('SELECT * FROM session_shares WHERE enterprise_id = ? ORDER BY created_at DESC').all(entFilter)
      : db.prepare('SELECT * FROM session_shares ORDER BY created_at DESC').all();

    const hydrated = hydrateShares(candidateRows, user);

    let receivedCount = 0;
    let unacknowledgedCount = 0;
    let sentCount = 0;

    for (const item of hydrated) {
      const isActive = item.status === 'active';
      const isRecv = isActive && item.is_recipient && !item.is_sharer;
      if (isRecv) {
        receivedCount += 1;
        if (item.my_status === 'pending') {
          unacknowledgedCount += 1;
        }
      }
      if (isActive && item.is_sharer) {
        sentCount += 1;
      }
    }

    let filtered = hydrated.filter((item) => {
      if (!include_revoked && item.status !== 'active') {
        return false;
      }
      if (cleanBox === 'received') {
        return item.status === 'active' && item.is_recipient && !item.is_sharer;
      }
      if (cleanBox === 'sent') {
        return item.is_sharer;
      }
      // box === 'all'
      if (mineOnly) {
        return item.is_recipient || item.is_sharer;
      }
      if (role === 'super_admin' || (role === 'org_admin' && user?.enterprise_id === item.enterprise_id)) {
        return true;
      }
      return item.is_recipient || item.is_sharer;
    });

    const stageFilter = String(stage || '').trim().toLowerCase();
    if (stageFilter && Object.prototype.hasOwnProperty.call(SHARE_STAGES, stageFilter)) {
      filtered = filtered.filter((item) => item.stage === stageFilter);
    }

    const projFilter = String(project || '').trim().toLowerCase();
    if (projFilter) {
      filtered = filtered.filter(
        (item) =>
          item.project_key.toLowerCase().includes(projFilter) ||
          item.project_name.toLowerCase().includes(projFilter)
      );
    }

    const agentFilter = String(agent || '').trim().toLowerCase();
    if (agentFilter) {
      filtered = filtered.filter((item) =>
        (item.agent_types || []).some((a) => String(a || '').toLowerCase() === agentFilter)
      );
    }

    if (unacknowledged_only) {
      filtered = filtered.filter((item) => item.my_status === 'pending');
    }

    const needle = String(q || '').trim().toLowerCase();
    if (needle) {
      filtered = filtered.filter((item) =>
        [
          item.title,
          item.handoff_note,
          item.project_name,
          item.project_key,
          item.shared_by_name,
          item.shared_by_department,
          item.session_id
        ]
          .join(' ')
          .toLowerCase()
          .includes(needle)
      );
    }

    return {
      box: cleanBox,
      total: filtered.length,
      received_count: receivedCount,
      unacknowledged_count: unacknowledgedCount,
      sent_count: sentCount,
      shares: filtered.slice(0, safeLimit)
    };
  }

  function firstNonEmptyLine(text) {
    for (const line of String(text || '').split(/\r?\n/)) {
      const t = line.trim();
      if (t) return t;
    }
    return '';
  }

  function isPlaceholderSummary(ws, prompt = '') {
    const s = String(ws || '').trim();
    if (!s) return true;
    if (
      s === 'Submitted prompt' ||
      s === 'Completed agent turn' ||
      s === 'Session ended' ||
      s.startsWith('Used tools:')
    ) {
      return true;
    }
    const p = String(prompt || '').trim();
    if (p && s === firstNonEmptyLine(p)) {
      return true;
    }
    return false;
  }

  function consolidateTurnEvents(evList) {
    const turns = [];
    let cur = null;

    const mergeTokensAndMeta = (target, ev) => {
      const isSync = String(ev.event_uid || '').startsWith('sync_');
      if (isSync) {
        target.input_tokens = Number(ev.input_tokens || 0);
        target.output_tokens = Number(ev.output_tokens || 0);
        target.cache_read_tokens = Number(ev.cache_read_tokens || 0);
        target.cache_creation_tokens = Number(ev.cache_creation_tokens || 0);
        target.reasoning_tokens = Number(ev.reasoning_tokens || 0);
        target.total_tokens = Number(ev.total_tokens || 0);
        target.estimated_cost_usd = roundUsd(ev.estimated_cost_usd || 0);
        target._hasSync = true;
      } else if (!target._hasSync) {
        target.input_tokens = Number(target.input_tokens || 0) + Number(ev.input_tokens || 0);
        target.output_tokens = Number(target.output_tokens || 0) + Number(ev.output_tokens || 0);
        target.cache_read_tokens = Number(target.cache_read_tokens || 0) + Number(ev.cache_read_tokens || 0);
        target.cache_creation_tokens =
          Number(target.cache_creation_tokens || 0) + Number(ev.cache_creation_tokens || 0);
        target.reasoning_tokens = Number(target.reasoning_tokens || 0) + Number(ev.reasoning_tokens || 0);
        target.total_tokens = Number(target.total_tokens || 0) + Number(ev.total_tokens || 0);
        target.estimated_cost_usd = roundUsd(
          Number(target.estimated_cost_usd || 0) + Number(ev.estimated_cost_usd || 0)
        );
      }
      target.tools_used = Array.from(
        new Set([...(Array.isArray(target.tools_used) ? target.tools_used : []), ...(ev.tools_used || [])])
      );
      target.files_touched = Array.from(
        new Set([
          ...(Array.isArray(target.files_touched) ? target.files_touched : []),
          ...(ev.files_touched || [])
        ])
      );
      if (ev.timestamp) target.timestamp = ev.timestamp;
      if (ev.model) target.model = ev.model;
    };

    for (const ev of evList) {
      const prompt = String(ev.prompt || '').trim();
      const resp = String(ev.response_summary || '').trim();
      const cleanWork = isPlaceholderSummary(ev.work_summary, prompt)
        ? ''
        : String(ev.work_summary || '').trim();
      const reply = resp || cleanWork;
      const isSync = String(ev.event_uid || '').startsWith('sync_');

      if (!prompt && !reply) {
        if (cur) {
          mergeTokensAndMeta(cur, ev);
        }
        continue;
      }

      if (cur && prompt && cur.prompt === prompt) {
        if (ev.hook_event && ev.hook_event !== 'prompt_submit') {
          cur.hook_event = ev.hook_event;
        }
        if (reply) {
          cur.response_summary = reply;
          cur.work_summary = firstNonEmptyLine(reply);
        }
        mergeTokensAndMeta(cur, ev);
      } else if (cur && !prompt && reply && !cur.response_summary) {
        cur.response_summary = reply;
        cur.work_summary = firstNonEmptyLine(reply);
        if (ev.hook_event && ev.hook_event !== 'prompt_submit') {
          cur.hook_event = ev.hook_event;
        }
        mergeTokensAndMeta(cur, ev);
      } else {
        cur = {
          ...ev,
          prompt,
          response_summary: reply,
          work_summary: reply ? firstNonEmptyLine(reply) : '',
          hook_event: reply ? 'turn_complete' : ev.hook_event || 'turn_complete',
          tools_used: Array.from(new Set(ev.tools_used || [])),
          files_touched: Array.from(new Set(ev.files_touched || [])),
          _hasSync: isSync
        };
        turns.push(cur);
      }
    }

    return turns.map(({ _hasSync, ...rest }) => rest);
  }

  function consolidateSessionEvents(allEvents, cleanSessionId = '') {
    const list = Array.isArray(allEvents) ? allEvents : [];
    const rootEvents = [];
    const subagentEvents = [];

    const isSubagent = (ev) => {
      const rm = ev?.raw_meta || {};
      return Boolean(
        (ev.session_id && cleanSessionId && ev.session_id !== cleanSessionId) ||
          rm.subagent_name ||
          rm.subagent_session_id ||
          rm.parent_conversation_id ||
          rm.parent_thread_id
      );
    };

    for (const ev of list) {
      if (isSubagent(ev)) {
        subagentEvents.push(ev);
      } else {
        rootEvents.push(ev);
      }
    }

    const subMap = new Map();
    for (const ev of subagentEvents) {
      const rm = ev?.raw_meta || {};
      const subKey = String(rm.subagent_session_id || rm.subagent_name || ev.session_id || 'subagent').trim();
      const subName = String(rm.subagent_name || rm.subagent_session_id || ev.session_id || tr('子代理', 'Subagent')).trim();
      if (!subMap.has(subKey)) {
        subMap.set(subKey, {
          subagent_key: subKey,
          subagent_name: subName,
          model: ev.model || '',
          event_count: 0,
          total_tokens: 0,
          tools_used: new Set(),
          latest_summary: '',
          last_activity_at: ev.timestamp || ''
        });
      }
      const entry = subMap.get(subKey);
      entry.event_count += 1;
      entry.total_tokens += Number(ev.total_tokens || 0);
      if (ev.model) entry.model = ev.model;
      for (const t of ev.tools_used || []) {
        if (t) entry.tools_used.add(t);
      }
      const resp = String(ev.response_summary || '').trim();
      const cleanWork = isPlaceholderSummary(ev.work_summary, ev.prompt)
        ? ''
        : String(ev.work_summary || '').trim();
      const candidateSummary = resp || cleanWork;
      if (candidateSummary) {
        entry.latest_summary = firstNonEmptyLine(candidateSummary);
      }
      if (ev.timestamp && (!entry.last_activity_at || ev.timestamp > entry.last_activity_at)) {
        entry.last_activity_at = ev.timestamp;
      }
    }

    const subagent_summaries = Array.from(subMap.values()).map((s) => ({
      ...s,
      tools_used: Array.from(s.tools_used)
    }));

    let turns = consolidateTurnEvents(rootEvents);
    if (turns.length === 0 && subagentEvents.length > 0) {
      const nonEmptySub = subagentEvents.filter((ev) => {
        const prompt = String(ev.prompt || '').trim();
        const resp = String(ev.response_summary || '').trim();
        const cleanWork = isPlaceholderSummary(ev.work_summary, prompt)
          ? ''
          : String(ev.work_summary || '').trim();
        return Boolean(prompt || resp || cleanWork);
      });
      turns = consolidateTurnEvents(nonEmptySub);
    }

    return {
      turns,
      raw_event_count: list.length,
      subagent_summaries
    };
  }

  function getSharedSession(
    shareId,
    { limit = 200, include_events = true, record_view = true } = {},
    { user = null } = {}
  ) {
    const cleanId = String(shareId || '').trim();
    if (!cleanId) {
      throw createHttpError(tr('share_id 不能为空', 'share_id cannot be empty'), 400);
    }

    const row = db.prepare('SELECT * FROM session_shares WHERE id = ? LIMIT 1').get(cleanId);
    if (!row) {
      throw createHttpError(tr(`未找到会话分享: ${cleanId}`, `Shared session not found: ${cleanId}`), 404);
    }

    const targets = db
      .prepare('SELECT target_type, target_id, target_name, target_sublabel FROM session_share_targets WHERE share_id = ?')
      .all(cleanId);
    const authz = isUserAuthorizedForShare(row, user, targets);

    if (row.status !== 'active' && !authz.isSharer && !authz.isAdmin) {
      throw createHttpError(
        tr(`该会话分享已被撤销: ${cleanId}`, `This shared session has been revoked: ${cleanId}`),
        404
      );
    }
    if (!authz.allowed) {
      throw createHttpError(tr('无权查看该会话分享', 'Not allowed to view this shared session'), 403);
    }

    if (record_view && row.status === 'active' && user?.id && Number(user.id) > 0) {
      const now = new Date().toISOString();
      db.prepare(
        `
        INSERT INTO session_share_receipts (
          share_id, user_id, username, display_name, status, memory_note, linked_session_id,
          view_count, first_viewed_at, last_viewed_at, acknowledged_at
        ) VALUES (?, ?, ?, ?, 'viewed', '', '', 1, ?, ?, NULL)
        ON CONFLICT(share_id, user_id) DO UPDATE SET
          username = excluded.username,
          display_name = excluded.display_name,
          view_count = session_share_receipts.view_count + 1,
          last_viewed_at = excluded.last_viewed_at
      `
      ).run(
        cleanId,
        Number(user.id),
        user.username || '',
        user.display_name || user.username || '',
        now,
        now
      );
    }

    const share = hydrateShares([row], user)[0];
    const resolveAlias = loadProjectAliasLookup({ enterpriseId: row.enterprise_id });
    const safeLimit = clampInt(limit, 200, 1, 500);
    const bundled = buildBundledDetailData({
      enterpriseId: row.enterprise_id,
      row,
      limit: safeLimit,
      resolveAlias
    });
    const eventRows = bundled.allRawRows;

    const contributorMap = new Map();
    let totalTokens = 0;
    let totalCost = 0;
    let primaryModel = '';
    const agentsUsed = new Set();

    for (const evRow of eventRows) {
      totalTokens += Number(evRow.total_tokens || 0);
      totalCost = roundUsd(totalCost + Number(evRow.estimated_cost_usd || 0));
      if (!primaryModel && evRow.model) primaryModel = evRow.model;
      if (evRow.agent_type) agentsUsed.add(evRow.agent_type);

      const empKey = evRow.employee_id || evRow.employee_name || 'unknown';
      if (!contributorMap.has(empKey)) {
        contributorMap.set(empKey, {
          employee_id: evRow.employee_id,
          employee_name: evRow.employee_name,
          email: evRow.employee_email,
          department: evRow.department,
          total_events: 0,
          total_tokens: 0,
          estimated_cost_usd: 0,
          agents_used: new Set()
        });
      }
      const c = contributorMap.get(empKey);
      c.total_events += 1;
      c.total_tokens += Number(evRow.total_tokens || 0);
      c.estimated_cost_usd = roundUsd(c.estimated_cost_usd + Number(evRow.estimated_cost_usd || 0));
      if (evRow.agent_type) c.agents_used.add(evRow.agent_type);
    }

    const contributors = Array.from(contributorMap.values()).map((c) => ({
      ...c,
      agents_used: Array.from(c.agents_used).sort()
    }));
    const files_touched = bundled.files_touched;

    const rootId = row.root_share_id || row.id;
    const chainRows = db
      .prepare(
        `
      SELECT *
      FROM session_shares
      WHERE root_share_id = ? AND status = 'active'
      ORDER BY created_at ASC, id ASC
    `
      )
      .all(rootId);

    const hydratedChain = hydrateShares(chainRows, user);
    const hydratedById = new Map(hydratedChain.map((item) => [item.id, item]));
    const chainRowById = new Map(chainRows.map((cr) => [cr.id, cr]));
    const childrenByParent = new Map();
    for (const cr of chainRows) {
      if (cr.parent_share_id && chainRowById.has(cr.parent_share_id)) {
        if (!childrenByParent.has(cr.parent_share_id)) {
          childrenByParent.set(cr.parent_share_id, []);
        }
        childrenByParent.get(cr.parent_share_id).push(cr.id);
      }
    }
    const roundMemo = new Map();
    const resolveRound = (id, seen = new Set()) => {
      if (roundMemo.has(id)) return roundMemo.get(id);
      if (seen.has(id)) return 1;
      const cur = chainRowById.get(id);
      if (!cur || !cur.parent_share_id || !chainRowById.has(cur.parent_share_id)) {
        roundMemo.set(id, 1);
        return 1;
      }
      seen.add(id);
      const val = resolveRound(cur.parent_share_id, seen) + 1;
      seen.delete(id);
      roundMemo.set(id, val);
      return val;
    };

    const ancestorIds = collectAncestorShareIds(row.id, chainRowById);
    const readableChainShareIds = new Set();
    const chainMetaById = new Map();
    const relayChain = chainRows.map((cr) => {
      const h = hydratedById.get(cr.id) || {};
      const cTargets = Array.isArray(h.targets)
        ? h.targets
        : db
            .prepare('SELECT target_type, target_id, target_name, target_sublabel FROM session_share_targets WHERE share_id = ?')
            .all(cr.id);
      const cAuthz = isUserAuthorizedForShare(cr, user, cTargets);
      const canReadNode = Boolean(cAuthz.allowed || ancestorIds.has(cr.id));
      const stageMeta = SHARE_STAGES[cr.stage] || SHARE_STAGES.general;
      const parentRow = cr.parent_share_id ? chainRowById.get(cr.parent_share_id) : null;
      let elapsedSinceParentMs = null;
      if (parentRow) {
        const curMs = Date.parse(cr.created_at);
        const parMs = Date.parse(parentRow.created_at);
        if (Number.isFinite(curMs) && Number.isFinite(parMs) && curMs >= parMs) {
          elapsedSinceParentMs = curMs - parMs;
        }
      }
      const roundNumber = resolveRound(cr.id);
      if (!canReadNode) {
        return {
          id: cr.id,
          parent_share_id: cr.parent_share_id || null,
          children_ids: childrenByParent.get(cr.id) || [],
          round_number: roundNumber,
          depth: roundNumber,
          stage: stageMeta.key,
          stage_label: h.stage_label || stageMeta.label,
          title: tr('受限分支节点', 'Restricted Branch'),
          handoff_note: '',
          shared_by_name: '',
          shared_by_department: '',
          project_key: row.project_key,
          project_name: row.project_name || row.project_key,
          session_id: '',
          session_count: 0,
          agent_types: [],
          targets: [],
          receipt_summary: {
            viewed_count: 0,
            acknowledged_count: 0,
            handed_off_count: 0,
            ignored_count: 0,
            downstream_count: (childrenByParent.get(cr.id) || []).length
          },
          absorption_notes: [],
          latest_memory_note: '',
          elapsed_since_parent_ms: elapsedSinceParentMs,
          created_at: cr.created_at,
          is_current: false,
          can_view_detail: false,
          is_restricted: true,
          artifact_count: 0,
          artifacts: []
        };
      }
      readableChainShareIds.add(cr.id);
      const rawReceipts = Array.isArray(h.receipts) ? h.receipts : [];
      const absorptionNotes = rawReceipts
        .filter((r) => String(r.memory_note || '').trim() !== '')
        .sort((a, b) => {
          const ta = Date.parse(a.acknowledged_at || a.last_viewed_at || '') || 0;
          const tb = Date.parse(b.acknowledged_at || b.last_viewed_at || '') || 0;
          return tb - ta;
        })
        .slice(0, 5)
        .map((r) => ({
          display_name: r.display_name || r.username || '',
          username: r.username || '',
          status: r.status || 'viewed',
          memory_note: String(r.memory_note || '').trim(),
          acknowledged_at: r.acknowledged_at || null,
          last_viewed_at: r.last_viewed_at || null
        }));
      chainMetaById.set(cr.id, {
        title: cr.title,
        stage_label: stageMeta.label,
        shared_by_user_id: cr.shared_by_user_id
      });
      return {
        id: cr.id,
        parent_share_id: cr.parent_share_id || null,
        children_ids: childrenByParent.get(cr.id) || [],
        round_number: roundNumber,
        depth: roundNumber,
        stage: stageMeta.key,
        stage_label: h.stage_label || stageMeta.label,
        title: cr.title,
        handoff_note: cr.handoff_note || '',
        shared_by_name: cr.shared_by_name || cr.shared_by_username || '',
        shared_by_department: cr.shared_by_department || '',
        project_key: cr.project_key,
        project_name: cr.project_name || cr.project_key,
        session_id: cr.session_id,
        session_count: Number(h.session_count || 1),
        agent_types: Array.isArray(h.agent_types) ? h.agent_types : [],
        targets: cTargets.map((t) => ({
          target_type: t.target_type,
          target_id: t.target_id,
          target_name: t.target_name || ''
        })),
        receipt_summary: {
          viewed_count: Number(h.viewed_count || 0),
          acknowledged_count: Number(h.acknowledged_count || 0),
          handed_off_count: Number(h.handed_off_count || 0),
          ignored_count: Number(h.ignored_count || 0),
          downstream_count: Number(h.downstream_count || (childrenByParent.get(cr.id) || []).length)
        },
        absorption_notes: absorptionNotes,
        latest_memory_note: absorptionNotes[0]?.memory_note || '',
        elapsed_since_parent_ms: elapsedSinceParentMs,
        created_at: cr.created_at,
        is_current: cr.id === row.id,
        can_view_detail: cAuthz.allowed,
        is_restricted: false,
        artifact_count: 0,
        artifacts: []
      };
    });

    const rawChainArtRows = db
      .prepare(
        `
      SELECT *
      FROM session_share_artifacts
      WHERE status = 'active' AND (root_share_id = ? OR share_id = ?)
      ORDER BY round_number ASC, created_at ASC, id ASC
    `
      )
      .all(rootId, row.id)
      .filter((ar) => ar.share_id === row.id || readableChainShareIds.has(ar.share_id));

    const chain_artifacts = rawChainArtRows.map((ar) => {
      const stepInfo = chainMetaById.get(ar.share_id) || {};
      return hydrateArtifactRow(ar, {
        user,
        parentOwnerUserId: stepInfo.shared_by_user_id ?? row.shared_by_user_id,
        entId: row.enterprise_id,
        shareTitle: stepInfo.title || row.title || '',
        includePreview: true,
        downloadPath: `/api/v1/shares/${encodeURIComponent(row.id)}/artifacts/${encodeURIComponent(ar.id)}/download`
      });
    });

    share.chain_artifact_count = chain_artifacts.length;

    const chainArtsByShareId = new Map();
    for (const art of chain_artifacts) {
      if (!art.share_id) continue;
      if (!chainArtsByShareId.has(art.share_id)) chainArtsByShareId.set(art.share_id, []);
      chainArtsByShareId.get(art.share_id).push(art);
    }
    for (const step of relayChain) {
      step.artifacts = chainArtsByShareId.get(step.id) || [];
      step.artifact_count = step.artifacts.length;
    }
    const artifacts = chain_artifacts.filter((a) => a.share_id === row.id);

    const sessionMeta = {
      session_id: row.session_id,
      session_ids: share.session_ids,
      session_count: share.session_count,
      share_scope: share.share_scope,
      project_key: row.project_key,
      project_name: share.project_name,
      git_repo: eventRows[0]?.git_repo || '',
      git_branch: eventRows[0]?.git_branch || '',
      workspace_path: eventRows[0]?.workspace_path || '',
      agent_type: share.agent_types?.[0] || eventRows[0]?.agent_type || '',
      agents_used:
        share.agent_types?.length > 0 ? share.agent_types : Array.from(agentsUsed).sort(),
      model: primaryModel,
      total_events: bundled.raw_event_count,
      turn_count: bundled.total_events,
      total_tokens: totalTokens,
      estimated_cost_usd: totalCost,
      first_activity_at: eventRows[0]?.timestamp || null,
      last_activity_at: eventRows[eventRows.length - 1]?.timestamp || null
    };

    const memory_brief = buildMemoryBrief({
      share,
      session: sessionMeta,
      events: bundled.events,
      filesTouched: files_touched,
      relayChain,
      chainArtifacts: chain_artifacts
    });

    const mcp_prompt = buildMcpHandoffPrompt(row, {
      artifacts,
      chainArtifacts: chain_artifacts
    });
    share.mcp_prompt = mcp_prompt;

    return {
      share,
      session: sessionMeta,
      sessions: include_events
        ? bundled.sessions
        : bundled.sessions.map((s) => ({ ...s, events: [] })),
      events: include_events ? bundled.events : [],
      total_events_in_session: bundled.total_events,
      raw_event_count: bundled.raw_event_count,
      subagent_summaries: bundled.subagent_summaries,
      files_touched,
      contributors,
      relay_chain: relayChain,
      artifacts,
      chain_artifacts,
      receipts: share.receipts,
      memory_brief,
      mcp_prompt
    };
  }

  function updateSessionShare(shareId, patch = {}, { user = null } = {}) {
    const cleanId = String(shareId || '').trim();
    const row = db.prepare('SELECT * FROM session_shares WHERE id = ? LIMIT 1').get(cleanId);
    if (!row) {
      throw createHttpError(tr(`未找到会话分享: ${cleanId}`, `Shared session not found: ${cleanId}`), 404);
    }

    const role = user ? normalizeRole(user.role) : 'super_admin';
    const isSharer = Boolean(user?.id && row.shared_by_user_id && Number(user.id) === Number(row.shared_by_user_id));
    const isAdmin =
      role === 'super_admin' ||
      (role === 'org_admin' && Boolean(user?.enterprise_id) && user.enterprise_id === row.enterprise_id);
    if (!isSharer && !isAdmin) {
      throw createHttpError(
        tr('Forbidden: 仅分享发起人或管理员可修改该分享', 'Forbidden: Only the share creator or an admin can edit this share'),
        403
      );
    }

    const nextTitle =
      patch.title !== undefined ? String(patch.title || '').trim().slice(0, 160) || row.title : row.title;
    const nextStage = patch.stage !== undefined ? normalizeShareStage(patch.stage) : row.stage;
    const nextNote =
      patch.handoff_note !== undefined ? String(patch.handoff_note ?? '').trim().slice(0, 4000) : row.handoff_note;

    const hasTargetsPatch =
      patch.user_ids !== undefined ||
      patch.department_ids !== undefined ||
      patch.recipients !== undefined ||
      patch.departments !== undefined;
    const nextTargets = hasTargetsPatch
      ? resolveShareTargets(row.enterprise_id, {
          user_ids: patch.user_ids || [],
          department_ids: patch.department_ids || [],
          recipients: patch.recipients || [],
          departments: patch.departments || []
        })
      : null;
    if (nextTargets) {
      assertDemoSandboxShareTargetsAllowed(row.enterprise_id, user, nextTargets);
    }

    const now = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.prepare(
        `
        UPDATE session_shares
        SET title = ?, stage = ?, handoff_note = ?, updated_at = ?
        WHERE id = ?
      `
      ).run(nextTitle, nextStage, nextNote, now, cleanId);

      if (nextTargets) {
        db.prepare('DELETE FROM session_share_targets WHERE share_id = ?').run(cleanId);
        const insertTargetStmt = db.prepare(`
          INSERT INTO session_share_targets (
            share_id, target_type, target_id, target_name, target_sublabel, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const t of nextTargets) {
          insertTargetStmt.run(cleanId, t.target_type, t.target_id, t.target_name, t.target_sublabel, now);
        }
      }
      db.exec('COMMIT;');
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }

    const updated = db.prepare('SELECT * FROM session_shares WHERE id = ?').get(cleanId);
    return hydrateShares([updated], user)[0];
  }

  function revokeSessionShare(shareId, { user = null } = {}) {
    const cleanId = String(shareId || '').trim();
    const row = db.prepare('SELECT * FROM session_shares WHERE id = ? LIMIT 1').get(cleanId);
    if (!row) {
      throw createHttpError(tr(`未找到会话分享: ${cleanId}`, `Shared session not found: ${cleanId}`), 404);
    }

    const role = user ? normalizeRole(user.role) : 'super_admin';
    const isSharer = Boolean(user?.id && row.shared_by_user_id && Number(user.id) === Number(row.shared_by_user_id));
    const isAdmin =
      role === 'super_admin' ||
      (role === 'org_admin' && Boolean(user?.enterprise_id) && user.enterprise_id === row.enterprise_id);
    if (!isSharer && !isAdmin) {
      throw createHttpError(
        tr('Forbidden: 仅分享发起人或管理员可撤销该分享', 'Forbidden: Only the share creator or an admin can revoke this share'),
        403
      );
    }

    const now = new Date().toISOString();
    db.prepare("UPDATE session_shares SET status = 'revoked', updated_at = ? WHERE id = ?").run(now, cleanId);
    return { ok: true, id: cleanId, status: 'revoked', updated_at: now };
  }

  function acknowledgeSharedSession(
    shareId,
    { memory_note = '', linked_session_id = '', status = 'acknowledged' } = {},
    { user = null } = {}
  ) {
    const cleanId = String(shareId || '').trim();
    if (!cleanId) {
      throw createHttpError(tr('share_id 不能为空', 'share_id cannot be empty'), 400);
    }
    const rawStatus = String(status ?? 'acknowledged').trim().toLowerCase() || 'acknowledged';
    if (!['acknowledged', 'handed_off', 'ignored', 'pending'].includes(rawStatus)) {
      throw createHttpError(tr(`无效的接力状态: ${status}`, `Invalid relay status: ${status}`), 400);
    }

    const row = db.prepare('SELECT * FROM session_shares WHERE id = ? LIMIT 1').get(cleanId);
    if (!row || row.status !== 'active') {
      throw createHttpError(
        tr(`会话分享不存在或已撤销: ${cleanId}`, `Shared session not found or revoked: ${cleanId}`),
        404
      );
    }

    const targets = db
      .prepare('SELECT target_type, target_id FROM session_share_targets WHERE share_id = ?')
      .all(cleanId);
    const authz = isUserAuthorizedForShare(row, user, targets);
    if (!authz.allowed) {
      throw createHttpError(tr('无权确认该会话分享', 'Not allowed to acknowledge this shared session'), 403);
    }

    const uid = Number(user?.id || 0);
    const uname = user?.username || 'system';
    const dname = user?.display_name || uname;
    const cleanMemoryNote = String(memory_note ?? '').trim().slice(0, 2000);
    const cleanLinkedSid = String(linked_session_id ?? '').trim().slice(0, 160);
    const now = new Date().toISOString();
    const ackAt = rawStatus === 'acknowledged' || rawStatus === 'handed_off' ? now : null;

    db.prepare(
      `
      INSERT INTO session_share_receipts (
        share_id, user_id, username, display_name, status, memory_note, linked_session_id,
        view_count, first_viewed_at, last_viewed_at, acknowledged_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
      ON CONFLICT(share_id, user_id) DO UPDATE SET
        username = excluded.username,
        display_name = excluded.display_name,
        status = excluded.status,
        memory_note = CASE WHEN excluded.memory_note != '' THEN excluded.memory_note ELSE session_share_receipts.memory_note END,
        linked_session_id = CASE WHEN excluded.linked_session_id != '' THEN excluded.linked_session_id ELSE session_share_receipts.linked_session_id END,
        last_viewed_at = excluded.last_viewed_at,
        acknowledged_at = CASE
          WHEN excluded.status IN ('acknowledged', 'handed_off') THEN COALESCE(session_share_receipts.acknowledged_at, excluded.acknowledged_at)
          WHEN excluded.status = 'pending' THEN NULL
          ELSE session_share_receipts.acknowledged_at
        END
    `
    ).run(cleanId, uid, uname, dname, rawStatus, cleanMemoryNote, cleanLinkedSid, now, now, ackAt);

    const receiptRow = db
      .prepare(
        `
      SELECT share_id, user_id, username, display_name, status, memory_note, linked_session_id,
             view_count, first_viewed_at, last_viewed_at, acknowledged_at
      FROM session_share_receipts
      WHERE share_id = ? AND user_id = ?
      LIMIT 1
    `
      )
      .get(cleanId, uid);

    return {
      ok: true,
      share_id: cleanId,
      receipt: receiptRow
        ? {
            user_id: Number(receiptRow.user_id),
            username: receiptRow.username,
            display_name: receiptRow.display_name,
            status: receiptRow.status,
            memory_note: receiptRow.memory_note,
            linked_session_id: receiptRow.linked_session_id,
            view_count: Number(receiptRow.view_count || 1),
            first_viewed_at: receiptRow.first_viewed_at,
            last_viewed_at: receiptRow.last_viewed_at,
            acknowledged_at: receiptRow.acknowledged_at
          }
        : null
    };
  }

  // ---- Remote Session Management & Public Share Links ----

  function buildParentSessionMap(rows) {
    const parentMap = new Map();
    for (const r of rows) {
      const sid = String(r.session_id || '').trim();
      if (!sid || parentMap.has(sid)) continue;
      const meta = safeJsonParse(r.raw_meta_json, {});
      const pid = String(meta?.parent_conversation_id || meta?.parent_thread_id || '').trim();
      if (pid && pid !== sid) {
        parentMap.set(sid, pid);
      }
    }
    return parentMap;
  }

  function buildFilesTouchedFromRows(eventRows) {
    const fileMap = new Map();
    for (const evRow of eventRows) {
      const files = safeJsonParse(evRow.files_touched_json, []);
      for (const filePath of files) {
        if (!fileMap.has(filePath)) {
          fileMap.set(filePath, {
            path: filePath,
            touch_count: 0,
            last_touched_at: evRow.timestamp,
            contributors: new Set()
          });
        }
        const f = fileMap.get(filePath);
        f.touch_count += 1;
        if (evRow.timestamp > f.last_touched_at) f.last_touched_at = evRow.timestamp;
        if (evRow.employee_name) f.contributors.add(evRow.employee_name);
      }
    }
    return Array.from(fileMap.values())
      .map((f) => ({
        path: f.path,
        touch_count: f.touch_count,
        last_touched_at: f.last_touched_at,
        contributors: Array.from(f.contributors)
      }))
      .sort((a, b) => b.touch_count - a.touch_count || b.last_touched_at.localeCompare(a.last_touched_at));
  }

  function loadSessionActiveShareCounts() {
    const now = new Date().toISOString();
    const shareCounts = new Map();
    const linkCounts = new Map();

    const sRows = db
      .prepare(
        `
      SELECT enterprise_id, session_id, session_ids_json
      FROM session_shares
      WHERE status = 'active'
    `
      )
      .all();
    for (const r of sRows) {
      for (const sid of resolveShareSessionIds(r)) {
        const key = `${r.enterprise_id}\0${sid}`;
        shareCounts.set(key, (shareCounts.get(key) || 0) + 1);
      }
    }

    const lRows = db
      .prepare(
        `
      SELECT enterprise_id, session_id, session_ids_json
      FROM session_share_links
      WHERE status = 'active' AND (expires_at IS NULL OR expires_at = '' OR expires_at > ?)
    `
      )
      .all(now);
    for (const r of lRows) {
      for (const sid of resolveShareSessionIds(r)) {
        const key = `${r.enterprise_id}\0${sid}`;
        linkCounts.set(key, (linkCounts.get(key) || 0) + 1);
      }
    }

    return { shareCounts, linkCounts };
  }

  function hydrateShareLink(
    row,
    { user = null, baseUrl = '', includeToken = true, includeArtifacts = true } = {}
  ) {
    if (!row) return null;
    const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
    const now = new Date().toISOString();
    const isExpired = Boolean(row.expires_at && row.expires_at <= now);
    const role = user ? normalizeRole(user.role) : 'super_admin';
    const isCreator = Boolean(
      user?.id && row.created_by_user_id && Number(user.id) === Number(row.created_by_user_id)
    );
    const isAdmin =
      role === 'super_admin' ||
      (role === 'org_admin' && Boolean(user?.enterprise_id) && user.enterprise_id === row.enterprise_id);
    const sids = resolveShareSessionIds(row);
    const agentTypes = resolveShareAgentTypes(row);
    const shareScope = row.share_scope || (sids.length > 1 ? 'project' : 'session');

    let linkArtifacts = [];
    if (includeArtifacts) {
      const artRows = db
        .prepare(
          `
        SELECT *
        FROM session_share_artifacts
        WHERE link_id = ? AND status = 'active'
        ORDER BY round_number ASC, created_at ASC, id ASC
      `
        )
        .all(row.id);
      linkArtifacts = artRows.map((ar) =>
        hydrateArtifactRow(ar, {
          user,
          parentOwnerUserId: row.created_by_user_id,
          entId: row.enterprise_id,
          includePreview: false,
          downloadUrl: `/api/public/shares/${encodeURIComponent(row.token)}/artifacts/${encodeURIComponent(ar.id)}/download`
        })
      );
    }

    const out = {
      id: row.id,
      enterprise_id: row.enterprise_id,
      session_id: row.session_id,
      session_ids: sids,
      session_count: sids.length,
      share_scope: shareScope,
      agent_types: agentTypes,
      project_key: row.project_key,
      project_name: row.project_name || row.project_key,
      title: row.title,
      note: row.note || '',
      created_by_user_id: row.created_by_user_id ? Number(row.created_by_user_id) : null,
      created_by_username: row.created_by_username || '',
      created_by_name: row.created_by_name || '',
      expires_at: row.expires_at || null,
      is_expired: isExpired,
      view_count: Number(row.view_count || 0),
      last_viewed_at: row.last_viewed_at || null,
      status: row.status,
      created_at: row.created_at,
      updated_at: row.updated_at,
      can_manage: isCreator || isAdmin,
      artifact_count: linkArtifacts.length,
      artifacts: linkArtifacts
    };
    if (includeToken) {
      out.token = row.token;
      out.share_url = `${cleanBase}/?public_share=${encodeURIComponent(row.token)}`;
    }
    return out;
  }

  function isSessionOwnedByUser(session, user) {
    if (!user || !session) return false;
    const uEmpId = String(user.employee_id || '').trim();
    const sEmpId = String(session.employee_id || '').trim();
    if (uEmpId && sEmpId && uEmpId === sEmpId) {
      return true;
    }

    const uEmail = String(user.email || '').trim().toLowerCase();
    const sEmail = String(session.employee_email || '').trim().toLowerCase();
    if (uEmail && sEmail && uEmail === sEmail) {
      return true;
    }

    const uUsername = String(user.username || '').trim().toLowerCase();
    if (uUsername && sEmpId && uUsername === sEmpId.toLowerCase()) {
      return true;
    }

    if (!sEmpId) {
      const uDisplay = String(user.display_name || '').trim();
      const sDisplay = String(session.employee_name || '').trim();
      if (uDisplay && sDisplay && uDisplay === sDisplay) {
        return true;
      }
    }
    return false;
  }

  function listRemoteSessions(
    {
      days = 30,
      startDate = '',
      endDate = '',
      tzOffsetMin = 0,
      agent = '',
      project = '',
      q = '',
      limit = 200,
      mineOnly = false,
      employeeId = '',
      scope,
      user = null
    } = {}
  ) {
    const win = resolveLocalDayAwareWindow({
      days,
      defaultDays: 30,
      startDate,
      endDate,
      tzOffsetMin
    });
    const tc = buildTimeClause(win);
    const sc = buildScopeClause(scope);
    const safeLimit = clampInt(limit, 200, 1, 1000);
    const resolveAlias = loadProjectAliasLookup(scope);

    const rows = db
      .prepare(
        `
      SELECT event_uid, enterprise_id, session_id, agent_type, model,
             employee_id, employee_name, employee_email, department,
             project_key, project_name, workspace_path, git_repo, git_branch,
             prompt, response_summary, work_summary,
             input_tokens, output_tokens, total_tokens, estimated_cost_usd,
             timestamp, raw_meta_json
      FROM events
      WHERE ${tc.sql} AND ${sc.sql} AND session_id != ''
      ORDER BY timestamp DESC, event_uid DESC
    `
      )
      .all(...tc.params, ...sc.params);

    const parentMap = buildParentSessionMap(rows);
    const { shareCounts, linkCounts } = loadSessionActiveShareCounts();

    const buckets = new Map();
    for (const r of rows) {
      const rawSid = String(r.session_id || '').trim();
      const sid = resolveEffectiveSessionId(rawSid, parentMap);
      if (!sid) continue;
      let b = buckets.get(sid);
      if (!b) {
        const entId = r.enterprise_id || 'ent-default';
        b = {
          session_id: sid,
          enterprise_id: entId,
          project_key: r.project_key,
          project_name: resolveAlias(r.project_key, entId, r.project_name),
          workspace_path: r.workspace_path || '',
          git_repo: r.git_repo || '',
          git_branch: r.git_branch || '',
          agent_type: r.agent_type || 'unknown',
          agents_used: new Set(),
          model: r.model || '',
          employee_id: r.employee_id || '',
          employee_name: r.employee_name || r.employee_id || '',
          employee_email: r.employee_email || '',
          department: r.department || '',
          total_events: 0,
          input_tokens: 0,
          output_tokens: 0,
          total_tokens: 0,
          estimated_cost_usd: 0,
          first_activity_at: r.timestamp,
          last_activity_at: r.timestamp,
          latest_summary: '',
          rows: [],
          rootRows: []
        };
        buckets.set(sid, b);
      }

      if (rawSid === sid && b.rootRows.length === 0) {
        const entId = r.enterprise_id || b.enterprise_id;
        b.enterprise_id = entId;
        if (r.project_key) {
          b.project_key = r.project_key;
          b.project_name = resolveAlias(r.project_key, entId, r.project_name);
        }
        if (r.agent_type) b.agent_type = r.agent_type;
        if (r.workspace_path) b.workspace_path = r.workspace_path;
        if (r.git_repo) b.git_repo = r.git_repo;
        if (r.git_branch) b.git_branch = r.git_branch;
        if (r.employee_id) b.employee_id = r.employee_id;
        if (r.employee_name) b.employee_name = r.employee_name;
        if (r.employee_email) b.employee_email = r.employee_email;
        if (r.department) b.department = r.department;
      }

      b.total_events += 1;
      b.input_tokens += Number(r.input_tokens || 0);
      b.output_tokens += Number(r.output_tokens || 0);
      b.total_tokens += Number(r.total_tokens || 0);
      b.estimated_cost_usd = roundUsd(b.estimated_cost_usd + Number(r.estimated_cost_usd || 0));
      if (r.agent_type) b.agents_used.add(r.agent_type);
      if (!b.model && r.model) b.model = r.model;
      if (!b.workspace_path && r.workspace_path) b.workspace_path = r.workspace_path;
      if (!b.git_repo && r.git_repo) b.git_repo = r.git_repo;
      if (!b.git_branch && r.git_branch) b.git_branch = r.git_branch;
      if (!b.employee_email && r.employee_email) b.employee_email = r.employee_email;
      if (r.timestamp && r.timestamp < b.first_activity_at) {
        b.first_activity_at = r.timestamp;
      }
      if (rawSid === sid || !b.latest_summary) {
        const s = deriveWorkSummary(r.work_summary, r.prompt, r.response_summary);
        if (s && (!b.latest_summary || rawSid === sid)) {
          b.latest_summary = s;
        }
      }
      b.rows.push(r);
      if (rawSid === sid) {
        b.rootRows.push(r);
      }
    }

    let list = Array.from(buckets.values()).map(({ rows: sbRows, rootRows, agents_used, ...rest }) => {
      const countKey = `${rest.enterprise_id}\0${rest.session_id}`;
      const sessionObj = {
        ...rest,
        agents_used: Array.from(agents_used).sort(),
        title: deriveSessionTitle(rootRows.length > 0 ? rootRows : sbRows, rest.session_id),
        active_share_count: shareCounts.get(countKey) || 0,
        active_link_count: linkCounts.get(countKey) || 0
      };
      sessionObj.is_mine = isSessionOwnedByUser(sessionObj, user);
      return sessionObj;
    });

    if (mineOnly && user) {
      list = list.filter((s) => s.is_mine);
    }

    const cleanEmployeeId = String(employeeId || '').trim().toLowerCase();
    if (cleanEmployeeId) {
      list = list.filter((s) => String(s.employee_id || '').trim().toLowerCase() === cleanEmployeeId);
    }

    const agentFilter = String(agent || '').trim().toLowerCase();
    if (agentFilter) {
      list = list.filter(
        (s) =>
          s.agent_type.toLowerCase() === agentFilter ||
          s.agents_used.some((a) => a.toLowerCase() === agentFilter)
      );
    }

    const projFilter = String(project || '').trim().toLowerCase();
    if (projFilter) {
      list = list.filter(
        (s) =>
          String(s.project_key || '').toLowerCase().includes(projFilter) ||
          String(s.project_name || '').toLowerCase().includes(projFilter)
      );
    }

    const needle = String(q || '').trim().toLowerCase();
    if (needle) {
      list = list.filter((s) =>
        [
          s.title,
          s.project_name,
          s.project_key,
          s.session_id,
          s.latest_summary,
          s.employee_name,
          s.workspace_path,
          s.git_repo,
          s.model
        ]
          .join(' ')
          .toLowerCase()
          .includes(needle)
      );
    }

    list.sort(
      (a, b) =>
        String(b.last_activity_at || '').localeCompare(String(a.last_activity_at || '')) ||
        b.total_tokens - a.total_tokens
    );

    return {
      days: win.days,
      start_date: win.startDate,
      end_date: win.endDate,
      total: list.length,
      viewer: buildViewerInfo(scope, user),
      sessions: list.slice(0, safeLimit)
    };
  }

  function buildSessionDetailSummary(cleanSessionId, eventRows, resolveAlias) {
    const newestFirst = [...eventRows].reverse();
    const rootNewestFirst = newestFirst.filter((r) => String(r.session_id || '').trim() === cleanSessionId);
    const refRows = rootNewestFirst.length > 0 ? rootNewestFirst : newestFirst;
    const primaryRow = refRows[0] || newestFirst[0];
    const enterpriseId = primaryRow.enterprise_id || 'ent-default';
    const projectKey = primaryRow.project_key || '';
    const projectName = resolveAlias(projectKey, enterpriseId, primaryRow.project_name || projectKey);

    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    let totalCost = 0;
    let primaryModel = '';
    let workspacePath = primaryRow.workspace_path || '';
    let gitRepo = primaryRow.git_repo || '';
    let gitBranch = primaryRow.git_branch || '';
    let latestSummary = '';
    const agentsUsed = new Set();

    for (const r of newestFirst) {
      inputTokens += Number(r.input_tokens || 0);
      outputTokens += Number(r.output_tokens || 0);
      totalTokens += Number(r.total_tokens || 0);
      totalCost = roundUsd(totalCost + Number(r.estimated_cost_usd || 0));
      if (r.agent_type) agentsUsed.add(r.agent_type);
      if (!primaryModel && r.model) primaryModel = r.model;
      if (!workspacePath && r.workspace_path) workspacePath = r.workspace_path;
      if (!gitRepo && r.git_repo) gitRepo = r.git_repo;
      if (!gitBranch && r.git_branch) gitBranch = r.git_branch;
      if (String(r.session_id || '').trim() === cleanSessionId || !latestSummary) {
        const s = deriveWorkSummary(r.work_summary, r.prompt, r.response_summary);
        if (s && (!latestSummary || String(r.session_id || '').trim() === cleanSessionId)) {
          latestSummary = s;
        }
      }
    }

    const { shareCounts, linkCounts } = loadSessionActiveShareCounts();
    const countKey = `${enterpriseId}\0${cleanSessionId}`;

    return {
      session_id: cleanSessionId,
      enterprise_id: enterpriseId,
      project_key: projectKey,
      project_name: projectName,
      workspace_path: workspacePath,
      git_repo: gitRepo,
      git_branch: gitBranch,
      agent_type: primaryRow.agent_type || 'unknown',
      agents_used: Array.from(agentsUsed).sort(),
      model: primaryModel,
      employee_id: primaryRow.employee_id || '',
      employee_name: primaryRow.employee_name || primaryRow.employee_id || '',
      department: primaryRow.department || '',
      title: deriveSessionTitle(refRows, cleanSessionId),
      latest_summary: latestSummary,
      total_events: eventRows.length,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: totalTokens,
      estimated_cost_usd: totalCost,
      first_activity_at: eventRows[0]?.timestamp || null,
      last_activity_at: eventRows[eventRows.length - 1]?.timestamp || null,
      active_share_count: shareCounts.get(countKey) || 0,
      active_link_count: linkCounts.get(countKey) || 0
    };
  }

  function getRemoteSessionDetail(
    sessionId,
    { limit = 300, scope = null, user = null, baseUrl = '' } = {}
  ) {
    const cleanSessionId = String(sessionId || '').trim();
    if (!cleanSessionId) {
      throw createHttpError(tr('session_id 不能为空', 'session_id cannot be empty'), 400);
    }

    const effectiveScope = scope || (user ? resolveUserScope(user) : null);
    const eventRows = collectSessionEventRows({ sessionId: cleanSessionId, scope: effectiveScope });
    if (eventRows.length === 0) {
      throw createHttpError(tr(`未找到会话: ${cleanSessionId}`, `Session not found: ${cleanSessionId}`), 404);
    }

    const enterpriseId = eventRows[0].enterprise_id || user?.enterprise_id || 'ent-default';
    const resolveAlias = loadProjectAliasLookup({ enterpriseId });
    const session = buildSessionDetailSummary(cleanSessionId, eventRows, resolveAlias);
    const files_touched = buildFilesTouchedFromRows(eventRows);
    const safeLimit = clampInt(limit, 300, 1, 1000);

    const allEvents = eventRows.map((r) => {
      const ev = deserializeEventRow(r);
      ev.project_name = resolveAlias(ev.project_key, r.enterprise_id, ev.project_name);
      return ev;
    });

    const shareRows = db
      .prepare(
        `
      SELECT *
      FROM session_shares
      WHERE enterprise_id = ? AND status = 'active'
      ORDER BY created_at DESC
    `
      )
      .all(enterpriseId)
      .filter((row) => resolveShareSessionIds(row).includes(cleanSessionId));

    const hydratedShares = hydrateShares(shareRows, user).filter((sh) => {
      if (!user) return true;
      const role = normalizeRole(user.role);
      if (role === 'super_admin' || (role === 'org_admin' && user.enterprise_id === enterpriseId)) {
        return true;
      }
      return sh.is_sharer || sh.is_recipient;
    });

    const linksResult = listSessionShareLinks(
      { session_id: cleanSessionId, enterpriseId },
      { user, baseUrl }
    );

    const consolidated = consolidateSessionEvents(allEvents, cleanSessionId);
    session.turn_count = consolidated.turns.length;

    return {
      session,
      events: consolidated.turns.slice(-safeLimit),
      total_events: consolidated.turns.length,
      raw_event_count: consolidated.raw_event_count,
      subagent_summaries: consolidated.subagent_summaries,
      files_touched,
      shares: hydratedShares,
      share_links: linksResult.links
    };
  }

  function deleteRemoteSession(sessionId, { scope = null, user = null } = {}) {
    const cleanSessionId = String(sessionId || '').trim();
    if (!cleanSessionId) {
      throw createHttpError(tr('session_id 不能为空', 'session_id cannot be empty'), 400);
    }

    const effectiveScope = scope || (user ? resolveUserScope(user) : null);
    const eventRows = collectSessionEventRows({ sessionId: cleanSessionId, scope: effectiveScope });
    if (eventRows.length === 0) {
      throw createHttpError(
        tr(`未找到会话或无权删除: ${cleanSessionId}`, `Session not found or permission denied to delete: ${cleanSessionId}`),
        404
      );
    }

    const uids = Array.from(new Set(eventRows.map((r) => r.event_uid).filter(Boolean)));
    const sessionsByEnt = new Map();
    for (const r of eventRows) {
      const entId = r.enterprise_id || 'ent-default';
      if (!sessionsByEnt.has(entId)) {
        sessionsByEnt.set(entId, new Set([cleanSessionId]));
      }
      const sid = String(r.session_id || '').trim();
      if (sid) {
        sessionsByEnt.get(entId).add(sid);
      }
    }

    const now = new Date().toISOString();
    let deleted_events = 0;
    let revoked_shares = 0;
    let revoked_links = 0;

    db.exec('BEGIN IMMEDIATE;');
    try {
      const CHUNK_SIZE = 400;
      for (let i = 0; i < uids.length; i += CHUNK_SIZE) {
        const chunk = uids.slice(i, i + CHUNK_SIZE);
        const ph = chunk.map(() => '?').join(', ');
        const delRes = db.prepare(`DELETE FROM events WHERE event_uid IN (${ph})`).run(...chunk);
        deleted_events += Number(delRes.changes || 0);
      }

      const pruneOrRevokeTable = (tableName) => {
        let revokedCount = 0;
        const findAgentsForSids = (entId, sids) => {
          if (!sids.length) return [];
          const ph = sids.map(() => '?').join(', ');
          return db
            .prepare(
              `SELECT DISTINCT agent_type FROM events WHERE enterprise_id = ? AND session_id IN (${ph}) AND agent_type != ''`
            )
            .all(entId, ...sids)
            .map((r) => String(r.agent_type || '').trim())
            .filter(Boolean)
            .sort();
        };

        for (const [entId, sidSet] of sessionsByEnt.entries()) {
          const activeRows = db
            .prepare(`SELECT id, session_id, session_ids_json FROM ${tableName} WHERE status = 'active' AND enterprise_id = ?`)
            .all(entId);
          for (const r of activeRows) {
            const currentSids = resolveShareSessionIds(r);
            if (!currentSids.some((s) => sidSet.has(s))) {
              continue;
            }
            const remaining = currentSids.filter((s) => !sidSet.has(s));
            if (remaining.length === 0) {
              const res = db
                .prepare(`UPDATE ${tableName} SET status = 'revoked', updated_at = ? WHERE id = ?`)
                .run(now, r.id);
              revokedCount += Number(res.changes || 0);
            } else {
              const nextAgents = findAgentsForSids(entId, remaining);
              db.prepare(
                `UPDATE ${tableName}
                 SET session_id = ?, session_ids_json = ?, agent_types_json = ?, updated_at = ?
                 WHERE id = ?`
              ).run(
                remaining[0],
                JSON.stringify(remaining),
                JSON.stringify(nextAgents),
                now,
                r.id
              );
            }
          }
        }
        return revokedCount;
      };

      revoked_shares += pruneOrRevokeTable('session_shares');
      revoked_links += pruneOrRevokeTable('session_share_links');

      db.exec('COMMIT;');
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }

    return {
      ok: true,
      session_id: cleanSessionId,
      deleted_events,
      revoked_shares,
      revoked_links
    };
  }

  function batchDeleteRemoteSessions(sessionIds = [], { scope = null, user = null } = {}) {
    if (!Array.isArray(sessionIds) || sessionIds.length === 0) {
      throw createHttpError(tr('session_ids 必须为非空数组', 'session_ids must be a non-empty array'), 400);
    }
    if (sessionIds.length > 200) {
      throw createHttpError(tr('单次最多批量删除 200 个会话', 'Cannot batch-delete more than 200 sessions at once'), 400);
    }

    const uniqueIds = Array.from(
      new Set(sessionIds.map((id) => String(id || '').trim()).filter(Boolean))
    );
    if (uniqueIds.length === 0) {
      throw createHttpError(tr('请至少提供一个有效的 session_id', 'Please provide at least one valid session_id'), 400);
    }
    if (uniqueIds.length > 200) {
      throw createHttpError(tr('单次最多批量删除 200 个会话', 'Cannot batch-delete more than 200 sessions at once'), 400);
    }

    let deleted_sessions = 0;
    let deleted_events = 0;
    const results = [];

    for (const sid of uniqueIds) {
      try {
        const res = deleteRemoteSession(sid, { scope, user });
        deleted_sessions += 1;
        deleted_events += res.deleted_events;
        results.push(res);
      } catch (err) {
        results.push({
          ok: false,
          session_id: sid,
          error: err?.message || tr('删除失败', 'Delete failed'),
          status: err?.statusCode || 400
        });
      }
    }

    return {
      ok: true,
      deleted_sessions,
      deleted_events,
      results
    };
  }

  function createSessionShareLink(
    {
      session_id = '',
      session_ids = [],
      share_scope = '',
      project_key = '',
      project_name = '',
      agent_types = [],
      title = '',
      note = '',
      expires_in_hours = 168
    } = {},
    { user = null, scope = null, baseUrl = '' } = {}
  ) {
    const effectiveScope = scope || (user ? resolveUserScope(user) : null);
    const bundle = resolveTargetSessionBundle(
      { session_id, session_ids, share_scope, project_key, project_name, agent_types },
      {
        effectiveScope,
        user,
        notFoundMsg: tr(
          '未找到该会话或无权为此会话生成只读外链',
          'Session not found or permission denied to create a public share link'
        )
      }
    );
    const {
      enterpriseId,
      primaryRows,
      primarySessionId,
      resolvedSessionIds,
      resolvedAgentTypes,
      finalScope,
      rawProjectKey,
      resolvedProjectName,
      derivedTitle
    } = bundle;

    let expiresAt = null;
    if (expires_in_hours !== null && expires_in_hours !== '') {
      const hoursNum = Number(expires_in_hours);
      if (!Number.isFinite(hoursNum)) {
        throw createHttpError(tr('expires_in_hours 必须为有效数字', 'expires_in_hours must be a valid number'), 400);
      }
      if (hoursNum > 0) {
        const clampedHours = Math.min(hoursNum, 24 * 365 * 10);
        expiresAt = new Date(Date.now() + clampedHours * 3_600_000).toISOString();
      }
    }

    const cleanTitle = String(title || '').trim().slice(0, 160) || derivedTitle;
    const cleanNote = String(note ?? '').trim().slice(0, 4000);

    const linkId = `slk_${crypto.randomBytes(8).toString('hex')}`;
    const token = crypto.randomBytes(24).toString('base64url');
    const now = new Date().toISOString();

    const createdByUserId = user?.id ? Number(user.id) : null;
    const createdByUsername = user?.username || '';
    const createdByName =
      user?.display_name || user?.username || primaryRows[0].employee_name || tr('团队成员', 'Team Member');

    db.prepare(
      `
      INSERT INTO session_share_links (
        id, token, enterprise_id, session_id, share_scope, session_ids_json, agent_types_json,
        project_key, project_name, title, note,
        created_by_user_id, created_by_username, created_by_name,
        expires_at, view_count, last_viewed_at, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 'active', ?, ?)
    `
    ).run(
      linkId,
      token,
      enterpriseId,
      primarySessionId,
      finalScope,
      JSON.stringify(resolvedSessionIds),
      JSON.stringify(resolvedAgentTypes),
      rawProjectKey,
      resolvedProjectName,
      cleanTitle,
      cleanNote,
      createdByUserId,
      createdByUsername,
      createdByName,
      expiresAt,
      now,
      now
    );

    const createdRow = db.prepare('SELECT * FROM session_share_links WHERE id = ?').get(linkId);
    return hydrateShareLink(createdRow, { user, baseUrl });
  }

  function listSessionShareLinks(
    { session_id = '', include_revoked = false, enterpriseId = '' } = {},
    { user = null, baseUrl = '' } = {}
  ) {
    const role = user ? normalizeRole(user.role) : 'super_admin';
    let entFilter = '';
    if (role === 'super_admin') {
      const reqEnt = String(enterpriseId || '').trim();
      if (reqEnt) {
        const matched = db
          .prepare('SELECT id FROM enterprises WHERE id = ? OR slug = ? LIMIT 1')
          .get(reqEnt, reqEnt);
        entFilter = matched?.id || reqEnt;
      }
    } else {
      entFilter = String(user?.enterprise_id || '').trim() || 'ent-default';
    }

    const whereParts = [];
    const params = [];
    if (entFilter) {
      whereParts.push('enterprise_id = ?');
      params.push(entFilter);
    }
    const cleanSessionId = String(session_id || '').trim();
    if (!include_revoked) {
      whereParts.push("status = 'active'");
    }

    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
    let candidateRows = db
      .prepare(
        `
      SELECT *
      FROM session_share_links
      ${whereSql}
      ORDER BY created_at DESC
    `
      )
      .all(...params);

    if (cleanSessionId) {
      candidateRows = candidateRows.filter((row) => resolveShareSessionIds(row).includes(cleanSessionId));
    }

    const userScope = user && (role === 'dept_admin' || role === 'employee') ? resolveUserScope(user) : null;
    const sessionInScopeCache = new Map();

    const visibleRows = candidateRows.filter((row) => {
      if (role === 'super_admin') return true;
      if (role === 'org_admin') return Boolean(user?.enterprise_id && user.enterprise_id === row.enterprise_id);
      if (user?.id && row.created_by_user_id && Number(user.id) === Number(row.created_by_user_id)) {
        return true;
      }
      if (role === 'dept_admin' && userScope) {
        for (const sid of resolveShareSessionIds(row)) {
          if (!sessionInScopeCache.has(sid)) {
            const matched = collectSessionEventRows({ sessionId: sid, scope: userScope });
            sessionInScopeCache.set(sid, matched.length > 0);
          }
          if (sessionInScopeCache.get(sid)) return true;
        }
        return false;
      }
      return false;
    });

    const links = visibleRows.map((row) => hydrateShareLink(row, { user, baseUrl }));
    return {
      total: links.length,
      links
    };
  }

  function revokeSessionShareLink(linkId, { user = null } = {}) {
    const cleanId = String(linkId || '').trim();
    if (!cleanId) {
      throw createHttpError(tr('link_id 不能为空', 'link_id cannot be empty'), 400);
    }

    const row = db.prepare('SELECT * FROM session_share_links WHERE id = ? LIMIT 1').get(cleanId);
    if (!row) {
      throw createHttpError(tr(`未找到会话外链: ${cleanId}`, `Share link not found: ${cleanId}`), 404);
    }

    const role = user ? normalizeRole(user.role) : 'super_admin';
    const isCreator = Boolean(
      user?.id && row.created_by_user_id && Number(user.id) === Number(row.created_by_user_id)
    );
    const isAdmin =
      role === 'super_admin' ||
      (role === 'org_admin' && Boolean(user?.enterprise_id) && user.enterprise_id === row.enterprise_id);

    if (!isCreator && !isAdmin) {
      throw createHttpError(
        tr(
          'Forbidden: 仅外链创建人或企业管理员可撤销该外链',
          'Forbidden: Only the link creator or an org admin can revoke this share link'
        ),
        403
      );
    }

    const now = new Date().toISOString();
    db.prepare("UPDATE session_share_links SET status = 'revoked', updated_at = ? WHERE id = ?").run(
      now,
      cleanId
    );
    return { ok: true, id: cleanId, status: 'revoked', updated_at: now };
  }

  function getPublicSharedSessionByToken(token, { limit = 300, record_view = true, baseUrl = '' } = {}) {
    const cleanToken = String(token || '').trim();
    if (!cleanToken) {
      throw createHttpError(tr('分享外链不存在', 'Share link does not exist'), 404);
    }

    const row = db.prepare('SELECT * FROM session_share_links WHERE token = ? LIMIT 1').get(cleanToken);
    if (!row || row.status !== 'active') {
      throw createHttpError(
        tr('该分享外链不存在或已被撤销', 'This share link does not exist or has been revoked'),
        404
      );
    }

    const now = new Date().toISOString();
    if (row.expires_at && row.expires_at <= now) {
      throw createHttpError(tr('该分享外链已过期', 'This share link has expired'), 410);
    }

    const resolveAlias = loadProjectAliasLookup({ enterpriseId: row.enterprise_id });
    const safeLimit = clampInt(limit, 300, 1, 1000);
    const bundled = buildBundledDetailData({
      enterpriseId: row.enterprise_id,
      row,
      limit: safeLimit,
      resolveAlias
    });
    if (bundled.sessions.length === 0) {
      throw createHttpError(
        tr('该会话记录已被删除或不存在', 'The underlying session record was deleted or no longer exists'),
        404
      );
    }

    let finalRow = row;
    if (record_view) {
      db.prepare(
        `
        UPDATE session_share_links
        SET view_count = view_count + 1, last_viewed_at = ?, updated_at = ?
        WHERE id = ?
      `
      ).run(now, now, row.id);
      finalRow = db.prepare('SELECT * FROM session_share_links WHERE id = ?').get(row.id) || row;
    }

    const hydratedLink = hydrateShareLink(finalRow, {
      user: null,
      baseUrl,
      includeToken: false,
      includeArtifacts: false
    });
    const publicArtRows = db
      .prepare(
        `
      SELECT *
      FROM session_share_artifacts
      WHERE link_id = ? AND status = 'active'
      ORDER BY round_number ASC, created_at ASC, id ASC
    `
      )
      .all(finalRow.id);
    const publicArtifacts = publicArtRows.map((ar) =>
      hydrateArtifactRow(ar, {
        user: null,
        parentOwnerUserId: finalRow.created_by_user_id,
        entId: finalRow.enterprise_id,
        includePreview: true,
        downloadUrl: `/api/public/shares/${encodeURIComponent(finalRow.token)}/artifacts/${encodeURIComponent(ar.id)}/download`
      })
    );
    hydratedLink.artifact_count = publicArtifacts.length;
    hydratedLink.artifacts = publicArtifacts;

    let session;
    if (bundled.sessions.length === 1 && hydratedLink.share_scope !== 'project') {
      session = bundled.sessions[0].session;
    } else {
      const aggregated = buildSessionDetailSummary(row.session_id, bundled.allRawRows, resolveAlias);
      aggregated.title = finalRow.title || aggregated.title;
      aggregated.turn_count = bundled.total_events;
      aggregated.session_count = bundled.sessions.length;
      aggregated.session_ids = hydratedLink.session_ids;
      aggregated.share_scope = hydratedLink.share_scope;
      aggregated.agents_used =
        hydratedLink.agent_types?.length > 0 ? hydratedLink.agent_types : aggregated.agents_used;
      session = aggregated;
    }

    return {
      link: hydratedLink,
      session,
      sessions: bundled.sessions,
      events: bundled.events,
      total_events: bundled.total_events,
      raw_event_count: bundled.raw_event_count,
      subagent_summaries: bundled.subagent_summaries,
      files_touched: bundled.files_touched,
      artifact_count: publicArtifacts.length,
      artifacts: publicArtifacts
    };
  }

  // ---- Share & Public Link Deliverable Artifacts ----

  const PREVIEWABLE_TEXT_EXTS = new Set([
    '.txt', '.md', '.markdown', '.mdx', '.rst', '.tex',
    '.json', '.jsonc', '.yaml', '.yml', '.toml', '.ini', '.conf', '.env',
    '.csv', '.tsv', '.sql', '.log', '.xml', '.svg',
    '.html', '.htm', '.css', '.scss', '.less',
    '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte',
    '.py', '.go', '.rs', '.java', '.kt', '.swift',
    '.c', '.cpp', '.cc', '.h', '.hpp', '.cs', '.php', '.rb', '.scala',
    '.sh', '.zsh', '.bash', '.ps1', '.bat', '.dockerfile',
    '.proto', '.graphql', '.gql', '.diff', '.patch'
  ]);
  const MAX_TEXT_PREVIEW_BYTES = 32 * 1024;
  const MAX_TEXT_PREVIEW_CHARS = 8000;
  const MAX_TEXT_CONTENT_BYTES = 10 * 1024 * 1024;
  const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;

  function sanitizeArtifactFileName(rawName) {
    const base = path.basename(String(rawName || '').replace(/\\/g, '/').trim());
    const cleaned = base
      .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '_')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned || cleaned === '.' || cleaned === '..') {
      return 'artifact.bin';
    }
    if (cleaned.length <= 180) {
      return cleaned;
    }
    const ext = path.extname(cleaned).slice(0, 24);
    const stem = cleaned.slice(0, Math.max(1, 180 - ext.length));
    return `${stem}${ext}`;
  }

  function resolveArtifactDiskPath(storageRelPath) {
    const rel = String(storageRelPath || '').replace(/^\/+/, '');
    if (!rel) {
      throw createHttpError(tr('无效的附件存储路径', 'Invalid artifact storage path'), 404);
    }
    const baseResolved = path.resolve(artifactsDir);
    const full = path.resolve(baseResolved, rel);
    if (full !== baseResolved && !full.startsWith(baseResolved + path.sep)) {
      throw createHttpError('Forbidden', 403);
    }
    return full;
  }

  function isTextLikeArtifactMeta(row) {
    const mime = String(row?.mime_type || '').split(';')[0].trim().toLowerCase();
    const ext = path.extname(String(row?.file_name || '')).toLowerCase();
    return (
      PREVIEWABLE_TEXT_EXTS.has(ext) ||
      mime.startsWith('text/') ||
      mime === 'application/json' ||
      mime === 'application/yaml' ||
      mime === 'application/x-yaml' ||
      mime === 'application/xml' ||
      mime === 'application/javascript' ||
      mime === 'application/typescript' ||
      mime === 'application/sql' ||
      mime === 'image/svg+xml'
    );
  }

  function hasNullByteInSample(diskPath, sampleSize = 8192) {
    let fd = null;
    try {
      fd = fs.openSync(diskPath, 'r');
      const buf = Buffer.alloc(sampleSize);
      const bytesRead = fs.readSync(fd, buf, 0, sampleSize, 0);
      return buf.subarray(0, bytesRead).includes(0);
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error
        }
      }
    }
  }

  function readArtifactTextPreview(row) {
    const fileSize = Number(row?.file_size || 0);
    if (fileSize <= 0 || fileSize > MAX_TEXT_PREVIEW_BYTES) {
      return null;
    }
    if (!isTextLikeArtifactMeta(row)) {
      return null;
    }
    try {
      const diskPath = resolveArtifactDiskPath(row.storage_rel_path);
      const buf = fs.readFileSync(diskPath);
      if (buf.includes(0)) {
        return null;
      }
      const text = buf.toString('utf8');
      return text.length > MAX_TEXT_PREVIEW_CHARS ? `${text.slice(0, MAX_TEXT_PREVIEW_CHARS)}\n...(truncated)` : text;
    } catch {
      return null;
    }
  }

  function canDeleteArtifact(artRow, parentOwnerUserId, entId, user) {
    if (!user) return true;
    const role = normalizeRole(user.role);
    if (role === 'super_admin') return true;
    if (role === 'org_admin' && user.enterprise_id && user.enterprise_id === entId) return true;
    if (user.id && artRow?.uploaded_by_user_id && Number(user.id) === Number(artRow.uploaded_by_user_id)) {
      return true;
    }
    if (user.id && parentOwnerUserId && Number(user.id) === Number(parentOwnerUserId)) {
      return true;
    }
    return false;
  }

  function hydrateArtifactRow(
    row,
    {
      user = null,
      parentOwnerUserId = null,
      entId = '',
      shareTitle = '',
      includePreview = false,
      downloadPath = '',
      downloadUrl = ''
    } = {}
  ) {
    if (!row) return null;
    const stageMeta = SHARE_STAGES[row.stage] || SHARE_STAGES.general;
    const out = {
      id: row.id,
      enterprise_id: row.enterprise_id,
      share_id: row.share_id || null,
      root_share_id: row.root_share_id || null,
      link_id: row.link_id || null,
      session_id: row.session_id || '',
      stage: stageMeta.key,
      stage_label: getShareStageLabel(stageMeta.key),
      round_number: Number(row.round_number || 1),
      file_name: row.file_name,
      mime_type: row.mime_type || 'application/octet-stream',
      file_size: Number(row.file_size || 0),
      sha256: row.sha256 || '',
      note: row.note || '',
      uploaded_by_user_id: row.uploaded_by_user_id ? Number(row.uploaded_by_user_id) : null,
      uploaded_by_username: row.uploaded_by_username || '',
      uploaded_by_name: row.uploaded_by_name || '',
      uploaded_by_department: row.uploaded_by_department || '',
      status: row.status,
      created_at: row.created_at,
      can_delete: canDeleteArtifact(row, parentOwnerUserId, entId || row.enterprise_id, user)
    };
    if (shareTitle) {
      out.share_title = shareTitle;
    }
    if (downloadPath) {
      out.download_path = downloadPath;
    }
    if (downloadUrl) {
      out.download_url = downloadUrl;
    }
    if (includePreview) {
      const preview = readArtifactTextPreview(row);
      if (preview !== null) {
        out.text_preview = preview;
      }
    }
    return out;
  }

  function storeArtifactPayload({ subDir, artId, safeFileName, temp_file_path = '', data_buffer = null, file_size = 0, sha256 = '' }) {
    const relPath = path.posix.join(subDir, `${artId}-${safeFileName}`);
    const destPath = resolveArtifactDiskPath(relPath);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });

    let finalSize = Number(file_size || 0);
    let finalSha = String(sha256 || '').trim().toLowerCase();

    if (temp_file_path) {
      const srcStat = fs.statSync(temp_file_path);
      finalSize = srcStat.size;
      if (!finalSha) {
        finalSha = crypto.createHash('sha256').update(fs.readFileSync(temp_file_path)).digest('hex');
      }
      try {
        fs.renameSync(temp_file_path, destPath);
      } catch (err) {
        if (err?.code === 'EXDEV') {
          fs.copyFileSync(temp_file_path, destPath);
          fs.unlinkSync(temp_file_path);
        } else {
          throw err;
        }
      }
    } else if (Buffer.isBuffer(data_buffer)) {
      finalSize = data_buffer.length;
      if (!finalSha) {
        finalSha = crypto.createHash('sha256').update(data_buffer).digest('hex');
      }
      fs.writeFileSync(destPath, data_buffer);
    } else {
      throw createHttpError(tr('缺少附件文件内容', 'Missing artifact file content'), 400);
    }

    if (finalSize <= 0) {
      try {
        fs.unlinkSync(destPath);
      } catch {
        // Ignore cleanup failure
      }
      throw createHttpError(tr('附件内容不能为空', 'Artifact content cannot be empty'), 400);
    }

    return { relPath, destPath, finalSize, finalSha };
  }

  function createShareArtifact(
    shareId,
    {
      file_name = '',
      mime_type = 'application/octet-stream',
      file_size = 0,
      sha256 = '',
      temp_file_path = '',
      data_buffer = null,
      stage = '',
      note = '',
      round_number = null
    } = {},
    { user = null } = {}
  ) {
    const cleanId = String(shareId || '').trim();
    if (!cleanId) {
      throw createHttpError(tr('share_id 不能为空', 'share_id cannot be empty'), 400);
    }
    const shareRow = db.prepare('SELECT * FROM session_shares WHERE id = ? LIMIT 1').get(cleanId);
    if (!shareRow || shareRow.status !== 'active') {
      throw createHttpError(
        tr(`未找到会话分享或已撤销: ${cleanId}`, `Shared session not found or revoked: ${cleanId}`),
        404
      );
    }
    const targets = db
      .prepare('SELECT target_type, target_id FROM session_share_targets WHERE share_id = ?')
      .all(cleanId);
    const authz = isUserAuthorizedForShare(shareRow, user, targets);
    if (!authz.allowed) {
      throw createHttpError(
        tr('无权向该会话分享上传交付物附件', 'Not allowed to upload deliverables to this shared session'),
        403
      );
    }

    const rootShareId = shareRow.root_share_id || shareRow.id;
    let resolvedRound = Number(round_number);
    if (!Number.isFinite(resolvedRound) || resolvedRound < 1) {
      const chainSteps = db
        .prepare(
          `SELECT id FROM session_shares WHERE root_share_id = ? AND status = 'active' ORDER BY created_at ASC, id ASC`
        )
        .all(rootShareId);
      const idx = chainSteps.findIndex((s) => s.id === shareRow.id);
      resolvedRound = idx >= 0 ? idx + 1 : 1;
    } else {
      resolvedRound = Math.floor(resolvedRound);
    }

    const artId = `art_${crypto.randomBytes(8).toString('hex')}`;
    const safeName = sanitizeArtifactFileName(file_name);
    const cleanMime = String(mime_type || 'application/octet-stream').trim().slice(0, 128) || 'application/octet-stream';
    const cleanStage = normalizeShareStage(stage || shareRow.stage);
    const cleanNote = String(note ?? '').trim().slice(0, 2000);
    const now = new Date().toISOString();

    const stored = storeArtifactPayload({
      subDir: path.posix.join('shares', shareRow.id),
      artId,
      safeFileName: safeName,
      temp_file_path,
      data_buffer,
      file_size,
      sha256
    });

    try {
      db.prepare(
        `
        INSERT INTO session_share_artifacts (
          id, enterprise_id, share_id, root_share_id, link_id, session_id,
          stage, round_number, file_name, mime_type, file_size, sha256,
          storage_rel_path, note, uploaded_by_user_id, uploaded_by_username,
          uploaded_by_name, uploaded_by_department, status, created_at
        ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
      `
      ).run(
        artId,
        shareRow.enterprise_id,
        shareRow.id,
        rootShareId,
        shareRow.session_id || '',
        cleanStage,
        resolvedRound,
        safeName,
        cleanMime,
        stored.finalSize,
        stored.finalSha,
        stored.relPath,
        cleanNote,
        user?.id ? Number(user.id) : null,
        user?.username || '',
        user?.display_name || user?.username || tr('团队成员', 'Team Member'),
        user?.department_name || '',
        now
      );
    } catch (err) {
      try {
        fs.unlinkSync(stored.destPath);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }

    const created = db.prepare('SELECT * FROM session_share_artifacts WHERE id = ?').get(artId);
    return hydrateArtifactRow(created, {
      user,
      parentOwnerUserId: shareRow.shared_by_user_id,
      entId: shareRow.enterprise_id,
      shareTitle: shareRow.title || '',
      includePreview: true,
      downloadPath: `/api/v1/shares/${encodeURIComponent(shareRow.id)}/artifacts/${encodeURIComponent(artId)}/download`
    });
  }

  function getShareArtifactForDownload(shareId, artifactId, { user = null } = {}) {
    const cleanShareId = String(shareId || '').trim();
    const cleanArtId = String(artifactId || '').trim();
    const shareRow = db.prepare('SELECT * FROM session_shares WHERE id = ? LIMIT 1').get(cleanShareId);
    if (!shareRow) {
      throw createHttpError(tr(`未找到会话分享: ${cleanShareId}`, `Shared session not found: ${cleanShareId}`), 404);
    }
    const targets = db
      .prepare('SELECT target_type, target_id FROM session_share_targets WHERE share_id = ?')
      .all(cleanShareId);
    const authz = isUserAuthorizedForShare(shareRow, user, targets);
    if (shareRow.status !== 'active' && !authz.isSharer && !authz.isAdmin) {
      throw createHttpError(
        tr(`该会话分享已被撤销: ${cleanShareId}`, `This shared session has been revoked: ${cleanShareId}`),
        404
      );
    }
    if (!authz.allowed) {
      throw createHttpError(tr('无权下载该分享附件', 'Not allowed to download this shared artifact'), 403);
    }

    const artRow = db
      .prepare("SELECT * FROM session_share_artifacts WHERE id = ? AND status = 'active' LIMIT 1")
      .get(cleanArtId);
    const rootId = shareRow.root_share_id || shareRow.id;
    const belongsToChain =
      artRow &&
      (artRow.share_id === shareRow.id || (artRow.root_share_id && artRow.root_share_id === rootId));
    if (!belongsToChain) {
      throw createHttpError(tr(`未找到附件: ${cleanArtId}`, `Artifact not found: ${cleanArtId}`), 404);
    }

    if (artRow.share_id && artRow.share_id !== shareRow.id) {
      const chainRows = db
        .prepare("SELECT * FROM session_shares WHERE status = 'active' AND (root_share_id = ? OR id = ?)")
        .all(rootId, shareRow.id);
      const byId = new Map(chainRows.map((r) => [r.id, r]));
      const ancestorIds = collectAncestorShareIds(shareRow.id, byId);
      let artAllowed = ancestorIds.has(artRow.share_id);
      if (!artAllowed) {
        const artShareRow = byId.get(artRow.share_id);
        if (artShareRow) {
          const artTargets = db
            .prepare('SELECT target_type, target_id FROM session_share_targets WHERE share_id = ?')
            .all(artShareRow.id);
          artAllowed = isUserAuthorizedForShare(artShareRow, user, artTargets).allowed;
        }
      }
      if (!artAllowed) {
        throw createHttpError(
          tr('无权访问其他接力分支的附件', 'Not allowed to access artifact from an unauthorized relay branch'),
          403
        );
      }
    }

    const diskPath = resolveArtifactDiskPath(artRow.storage_rel_path);
    if (!fs.existsSync(diskPath)) {
      throw createHttpError(
        tr('附件文件不存在或已被清理', 'Artifact file does not exist or has been removed'),
        404
      );
    }

    return {
      artifact: hydrateArtifactRow(artRow, {
        user,
        parentOwnerUserId: shareRow.shared_by_user_id,
        entId: shareRow.enterprise_id,
        includePreview: false,
        downloadPath: `/api/v1/shares/${encodeURIComponent(shareRow.id)}/artifacts/${encodeURIComponent(artRow.id)}/download`
      }),
      file_path: diskPath
    };
  }

  function getShareArtifactContent(
    shareId,
    artifactId,
    { offset = 0, max_chars = 65536, include_image = true } = {},
    { user = null } = {}
  ) {
    const { artifact, file_path: diskPath } = getShareArtifactForDownload(shareId, artifactId, { user });
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const safeMaxChars = Math.min(200000, Math.max(1000, Math.floor(Number(max_chars) || 65536)));
    const fileSize = Number(artifact.file_size || 0);
    const mime = String(artifact.mime_type || '').split(';')[0].trim().toLowerCase();

    if (fileSize > 0 && fileSize <= MAX_TEXT_CONTENT_BYTES && isTextLikeArtifactMeta(artifact)) {
      if (!hasNullByteInSample(diskPath)) {
        const text = fs.readFileSync(diskPath, 'utf8');
        const content = text.slice(safeOffset, safeOffset + safeMaxChars);
        const hasMore = safeOffset + content.length < text.length;
        return {
          artifact,
          is_text: true,
          is_image: false,
          content,
          offset: safeOffset,
          length: content.length,
          total_chars: text.length,
          has_more: hasMore,
          next_offset: hasMore ? safeOffset + content.length : null
        };
      }
    }

    const isImage = /^image\/(png|jpeg|jpg|webp|gif)$/i.test(mime);
    const out = {
      artifact,
      is_text: false,
      is_image: isImage,
      content: null,
      hint: tr(
        '该产物为二进制或大文件，请使用 download_url（携带 Authorization: Bearer <API_KEY>）下载到本地工作区查看。',
        'This artifact is binary or large; use download_url (with Authorization: Bearer <API_KEY>) to download it locally.'
      )
    };
    if (include_image && isImage && fileSize > 0 && fileSize <= MAX_INLINE_IMAGE_BYTES) {
      out.image_base64 = fs.readFileSync(diskPath).toString('base64');
      out.image_mime_type = mime === 'image/jpg' ? 'image/jpeg' : mime;
    }
    return out;
  }

  function getShareMcpPrompt(shareId, { user = null } = {}) {
    const cleanId = String(shareId || '').trim();
    if (!cleanId) {
      return '';
    }
    const shareRow = db.prepare('SELECT * FROM session_shares WHERE id = ? LIMIT 1').get(cleanId);
    if (!shareRow || shareRow.status !== 'active') {
      return '';
    }
    const rootId = shareRow.root_share_id || shareRow.id;
    const chainRows = db
      .prepare("SELECT * FROM session_shares WHERE status = 'active' AND (root_share_id = ? OR id = ?)")
      .all(rootId, shareRow.id);
    const byId = new Map(chainRows.map((r) => [r.id, r]));
    const ancestorIds = collectAncestorShareIds(shareRow.id, byId);
    const authCache = new Map();
    const rawArtRows = db
      .prepare(
        `
      SELECT *
      FROM session_share_artifacts
      WHERE status = 'active' AND (root_share_id = ? OR share_id = ?)
      ORDER BY round_number ASC, created_at ASC, id ASC
    `
      )
      .all(rootId, shareRow.id)
      .filter((ar) => {
        if (!ar.share_id || ar.share_id === shareRow.id || ancestorIds.has(ar.share_id)) {
          return true;
        }
        if (authCache.has(ar.share_id)) return authCache.get(ar.share_id);
        const artShareRow = byId.get(ar.share_id);
        let allowed = false;
        if (artShareRow) {
          const artTargets = db
            .prepare('SELECT target_type, target_id FROM session_share_targets WHERE share_id = ?')
            .all(artShareRow.id);
          allowed = isUserAuthorizedForShare(artShareRow, user, artTargets).allowed;
        }
        authCache.set(ar.share_id, allowed);
        return allowed;
      });
    const chainArtifacts = rawArtRows.map((ar) =>
      hydrateArtifactRow(ar, {
        user,
        parentOwnerUserId: shareRow.shared_by_user_id,
        entId: shareRow.enterprise_id,
        includePreview: false,
        downloadPath: `/api/v1/shares/${encodeURIComponent(shareRow.id)}/artifacts/${encodeURIComponent(ar.id)}/download`
      })
    );
    const ownArtifacts = chainArtifacts.filter((a) => a.share_id === shareRow.id);
    return buildMcpHandoffPrompt(shareRow, {
      artifacts: ownArtifacts,
      chainArtifacts
    });
  }

  function deleteShareArtifact(shareId, artifactId, { user = null } = {}) {
    const cleanShareId = String(shareId || '').trim();
    const cleanArtId = String(artifactId || '').trim();
    const shareRow = db.prepare('SELECT * FROM session_shares WHERE id = ? LIMIT 1').get(cleanShareId);
    if (!shareRow) {
      throw createHttpError(tr(`未找到会话分享: ${cleanShareId}`, `Shared session not found: ${cleanShareId}`), 404);
    }
    const artRow = db
      .prepare("SELECT * FROM session_share_artifacts WHERE id = ? AND status = 'active' LIMIT 1")
      .get(cleanArtId);
    const rootId = shareRow.root_share_id || shareRow.id;
    const belongsToChain =
      artRow &&
      (artRow.share_id === shareRow.id || (artRow.root_share_id && artRow.root_share_id === rootId));
    if (!belongsToChain) {
      throw createHttpError(tr(`未找到附件: ${cleanArtId}`, `Artifact not found: ${cleanArtId}`), 404);
    }

    if (artRow.share_id && artRow.share_id !== shareRow.id) {
      const chainRows = db
        .prepare("SELECT * FROM session_shares WHERE status = 'active' AND (root_share_id = ? OR id = ?)")
        .all(rootId, shareRow.id);
      const byId = new Map(chainRows.map((r) => [r.id, r]));
      const ancestorIds = collectAncestorShareIds(shareRow.id, byId);
      let artAllowed = ancestorIds.has(artRow.share_id);
      if (!artAllowed) {
        const artShareRow = byId.get(artRow.share_id);
        if (artShareRow) {
          const artTargets = db
            .prepare('SELECT target_type, target_id FROM session_share_targets WHERE share_id = ?')
            .all(artShareRow.id);
          artAllowed = isUserAuthorizedForShare(artShareRow, user, artTargets).allowed;
        }
      }
      if (!artAllowed) {
        throw createHttpError(
          tr('无权访问其他接力分支的附件', 'Not allowed to access artifact from an unauthorized relay branch'),
          403
        );
      }
    }

    if (!canDeleteArtifact(artRow, shareRow.shared_by_user_id, shareRow.enterprise_id, user)) {
      throw createHttpError(
        tr(
          'Forbidden: 仅上传人、分享发起人或管理员可删除该附件',
          'Forbidden: Only the uploader, share creator, or an admin can delete this artifact'
        ),
        403
      );
    }

    db.prepare("UPDATE session_share_artifacts SET status = 'deleted' WHERE id = ?").run(cleanArtId);
    try {
      const diskPath = resolveArtifactDiskPath(artRow.storage_rel_path);
      if (fs.existsSync(diskPath)) {
        fs.unlinkSync(diskPath);
      }
    } catch {
      // Best-effort file unlink
    }

    return { ok: true, id: cleanArtId, status: 'deleted' };
  }

  function createShareLinkArtifact(
    linkId,
    {
      file_name = '',
      mime_type = 'application/octet-stream',
      file_size = 0,
      sha256 = '',
      temp_file_path = '',
      data_buffer = null,
      stage = 'general',
      note = '',
      round_number = 1
    } = {},
    { user = null } = {}
  ) {
    const cleanLinkId = String(linkId || '').trim();
    const linkRow = db.prepare('SELECT * FROM session_share_links WHERE id = ? LIMIT 1').get(cleanLinkId);
    if (!linkRow || linkRow.status !== 'active') {
      throw createHttpError(tr(`未找到外链或已撤销: ${cleanLinkId}`, `Share link not found or revoked: ${cleanLinkId}`), 404);
    }
    const role = user ? normalizeRole(user.role) : 'super_admin';
    const isCreator = Boolean(
      user?.id && linkRow.created_by_user_id && Number(user.id) === Number(linkRow.created_by_user_id)
    );
    const isAdmin =
      role === 'super_admin' ||
      (role === 'org_admin' && Boolean(user?.enterprise_id) && user.enterprise_id === linkRow.enterprise_id);
    if (!isCreator && !isAdmin) {
      throw createHttpError(
        tr(
          'Forbidden: 仅外链创建人或企业管理员可上传外链附件',
          'Forbidden: Only the link creator or an org admin can upload link artifacts'
        ),
        403
      );
    }

    const artId = `art_${crypto.randomBytes(8).toString('hex')}`;
    const safeName = sanitizeArtifactFileName(file_name);
    const cleanMime = String(mime_type || 'application/octet-stream').trim().slice(0, 128) || 'application/octet-stream';
    const cleanStage = normalizeShareStage(stage || 'general');
    const cleanNote = String(note ?? '').trim().slice(0, 2000);
    const resolvedRound = Number.isFinite(Number(round_number)) && Number(round_number) >= 1
      ? Math.floor(Number(round_number))
      : 1;
    const now = new Date().toISOString();

    const stored = storeArtifactPayload({
      subDir: path.posix.join('links', linkRow.id),
      artId,
      safeFileName: safeName,
      temp_file_path,
      data_buffer,
      file_size,
      sha256
    });

    try {
      db.prepare(
        `
        INSERT INTO session_share_artifacts (
          id, enterprise_id, share_id, root_share_id, link_id, session_id,
          stage, round_number, file_name, mime_type, file_size, sha256,
          storage_rel_path, note, uploaded_by_user_id, uploaded_by_username,
          uploaded_by_name, uploaded_by_department, status, created_at
        ) VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
      `
      ).run(
        artId,
        linkRow.enterprise_id,
        linkRow.id,
        linkRow.session_id || '',
        cleanStage,
        resolvedRound,
        safeName,
        cleanMime,
        stored.finalSize,
        stored.finalSha,
        stored.relPath,
        cleanNote,
        user?.id ? Number(user.id) : null,
        user?.username || '',
        user?.display_name || user?.username || tr('团队成员', 'Team Member'),
        user?.department_name || '',
        now
      );
    } catch (err) {
      try {
        fs.unlinkSync(stored.destPath);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }

    const created = db.prepare('SELECT * FROM session_share_artifacts WHERE id = ?').get(artId);
    return hydrateArtifactRow(created, {
      user,
      parentOwnerUserId: linkRow.created_by_user_id,
      entId: linkRow.enterprise_id,
      includePreview: true,
      downloadUrl: `/api/public/shares/${encodeURIComponent(linkRow.token)}/artifacts/${encodeURIComponent(artId)}/download`
    });
  }

  function getPublicShareLinkArtifactForDownload(token, artifactId) {
    const cleanToken = String(token || '').trim();
    const cleanArtId = String(artifactId || '').trim();
    if (!cleanToken || !cleanArtId) {
      throw createHttpError(tr('分享外链或附件不存在', 'Share link or artifact does not exist'), 404);
    }

    const linkRow = db.prepare('SELECT * FROM session_share_links WHERE token = ? LIMIT 1').get(cleanToken);
    if (!linkRow || linkRow.status !== 'active') {
      throw createHttpError(
        tr('该分享外链不存在或已被撤销', 'This share link does not exist or has been revoked'),
        404
      );
    }
    const now = new Date().toISOString();
    if (linkRow.expires_at && linkRow.expires_at <= now) {
      throw createHttpError(tr('该分享外链已过期', 'This share link has expired'), 410);
    }

    const artRow = db
      .prepare("SELECT * FROM session_share_artifacts WHERE id = ? AND link_id = ? AND status = 'active' LIMIT 1")
      .get(cleanArtId, linkRow.id);
    if (!artRow) {
      throw createHttpError(tr(`未找到外链附件: ${cleanArtId}`, `Link artifact not found: ${cleanArtId}`), 404);
    }

    const diskPath = resolveArtifactDiskPath(artRow.storage_rel_path);
    if (!fs.existsSync(diskPath)) {
      throw createHttpError(
        tr('附件文件不存在或已被清理', 'Artifact file does not exist or has been removed'),
        404
      );
    }

    return {
      artifact: hydrateArtifactRow(artRow, {
        user: null,
        parentOwnerUserId: linkRow.created_by_user_id,
        entId: linkRow.enterprise_id,
        includePreview: false
      }),
      file_path: diskPath
    };
  }

  function deleteShareLinkArtifact(linkId, artifactId, { user = null } = {}) {
    const cleanLinkId = String(linkId || '').trim();
    const cleanArtId = String(artifactId || '').trim();
    const linkRow = db.prepare('SELECT * FROM session_share_links WHERE id = ? LIMIT 1').get(cleanLinkId);
    if (!linkRow) {
      throw createHttpError(tr(`未找到外链: ${cleanLinkId}`, `Share link not found: ${cleanLinkId}`), 404);
    }
    const artRow = db
      .prepare("SELECT * FROM session_share_artifacts WHERE id = ? AND link_id = ? AND status = 'active' LIMIT 1")
      .get(cleanArtId, linkRow.id);
    if (!artRow) {
      throw createHttpError(tr(`未找到外链附件: ${cleanArtId}`, `Link artifact not found: ${cleanArtId}`), 404);
    }

    if (!canDeleteArtifact(artRow, linkRow.created_by_user_id, linkRow.enterprise_id, user)) {
      throw createHttpError(
        tr(
          'Forbidden: 仅上传人、外链创建人或企业管理员可删除该附件',
          'Forbidden: Only the uploader, link creator, or an org admin can delete this artifact'
        ),
        403
      );
    }

    db.prepare("UPDATE session_share_artifacts SET status = 'deleted' WHERE id = ?").run(cleanArtId);
    try {
      const diskPath = resolveArtifactDiskPath(artRow.storage_rel_path);
      if (fs.existsSync(diskPath)) {
        fs.unlinkSync(diskPath);
      }
    } catch {
      // Best-effort unlink
    }
    return { ok: true, id: cleanArtId, status: 'deleted' };
  }

  /**
   * Create a consistent hot SQLite backup at destPath using VACUUM INTO.
   */
  function backupTo(destPath) {
    const cleanDest = String(destPath ?? '').trim();
    if (!cleanDest) {
      throw new Error('destPath is required for database backup');
    }
    const resolved = path.resolve(cleanDest);
    if (dbPath !== ':memory:' && !String(dbPath).startsWith('file:')) {
      const liveDb = path.resolve(dbPath);
      if (resolved === liveDb || resolved === `${liveDb}-wal` || resolved === `${liveDb}-shm`) {
        throw new Error('Cannot backup database onto live database file');
      }
    }
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    if (fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
    const escaped = resolved.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
    const stat = fs.statSync(resolved);
    return {
      path: resolved,
      size: stat.size
    };
  }

  function close() {
    db.close();
    if (autoCreatedArtifactsDir) {
      try {
        fs.rmSync(autoCreatedArtifactsDir, { recursive: true, force: true });
      } catch {
        // Ignore temp artifacts cleanup error
      }
    }
  }

  return {
    db,
    close,
    backupTo,
    ingestEvents,
    getEventCount,
    resolveUserScope,
    buildScopeClause,
    getDashboardOverview,
    listProjects,
    setProjectAlias,
    getProjectTimeline,
    listEmployees,
    getEmployeeActivity,
    searchEvents,
    getTokenUsage,
    ensureDefaultAdmin,
    authenticateAdmin,
    createSession,
    getSessionByToken,
    deleteSessionByToken,
    deleteAllUserSessions,
    updateAdminPassword,
    getUserById,
    getUserByApiToken,
    issueUserApiKey,
    rotateUserApiToken,
    createCliAuthRequest,
    getCliAuthRequestMeta,
    approveCliAuthRequest,
    consumeCliAuthRequest,
    exchangeCliAuthCode,
    listEnterprisesForUser,
    getEnterpriseById,
    getEnterpriseBySlug,
    getEnterpriseByIngestKey,
    createEnterprise,
    rotateEnterpriseIngestKey,
    getOrgTree,
    getDepartmentById,
    createDepartment,
    updateDepartment,
    deleteDepartment,
    listOrgUsers,
    createOrgUser,
    updateOrgUser,
    deleteOrgUser,
    ensureDemoSandboxTenant,
    pruneExpiredDemoUsers,
    createDemoSandboxAccount,
    listShareColleagues,
    listShareableSessions,
    createSessionShare,
    listSharedSessions,
    getSharedSession,
    updateSessionShare,
    revokeSessionShare,
    acknowledgeSharedSession,
    listRemoteSessions,
    getRemoteSessionDetail,
    deleteRemoteSession,
    batchDeleteRemoteSessions,
    createSessionShareLink,
    listSessionShareLinks,
    revokeSessionShareLink,
    getPublicSharedSessionByToken,
    createShareArtifact,
    getShareArtifactForDownload,
    getShareArtifactContent,
    getShareMcpPrompt,
    deleteShareArtifact,
    createShareLinkArtifact,
    getPublicShareLinkArtifactForDownload,
    deleteShareLinkArtifact,
    listKnowledgeNotes,
    getKnowledgeNote,
    createKnowledgeNote,
    updateKnowledgeNote,
    deleteKnowledgeNote,
    globalSearch
  };
}
