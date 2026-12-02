import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { generateSessionToken, hashPassword, hashSessionToken, verifyPassword } from './auth.js';
import { estimateCostUsd } from './config.js';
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
  product: { key: 'product', label: '产品规划', next: 'design' },
  design: { key: 'design', label: '设计出图', next: 'dev' },
  dev: { key: 'dev', label: '开发实现', next: 'qa' },
  qa: { key: 'qa', label: '测试验收', next: 'ops' },
  ops: { key: 'ops', label: '发布运维', next: 'general' },
  general: { key: 'general', label: '通用协作', next: 'general' }
};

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
  return sid ? `会话 ${sid.slice(0, 8)}` : '未命名会话';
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
  const rawProjectName = String(project.name ?? raw.project_name ?? rawProjectKey).trim() || rawProjectKey;
  const workspacePath = String(project.workspace_path ?? raw.workspace_path ?? '').trim();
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
    _hasExplicitDeptName: Boolean(rawDeptName)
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

  db.exec("UPDATE admin_users SET role = 'super_admin' WHERE role = 'admin';");
  db.exec("UPDATE admin_sessions SET role = 'super_admin' WHERE role = 'admin';");

  db.exec(POST_MIGRATION_INDEX_SQL);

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
export function openDatabase(dbPath) {
  if (dbPath !== ':memory:' && !dbPath.startsWith('file:')) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(BASE_SCHEMA_SQL);
  runMigrations(db);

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

  function buildAnalyticsFilterClause({
    scope,
    department = '',
    departmentId = '',
    employeeId = '',
    model = '',
    agent = ''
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

    db.exec('BEGIN IMMEDIATE;');
    try {
      for (const row of normalized) {
        resolveEventAttribution(row, enterpriseId, authenticatedUser);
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
        const { _enterpriseHint, _orgSlugHint, _hasExplicitDeptName, ...dbRow } = row;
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
    scope
  } = {}) {
    const win = resolveDateWindow({ days, startDate, endDate, tzOffsetMin });
    const tc = buildTimeClause(win);
    const fc = buildAnalyticsFilterClause({ scope, department, departmentId, employeeId, model, agent });
    const deptFc = buildAnalyticsFilterClause({ scope, department, departmentId, employeeId, model: '', agent });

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
      const dept = r.department || '未分配部门';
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
          employee_name: r.employee_name || empId || '未知成员',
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
          employee_name: r.employee_name || empId || '未知成员',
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
          `会话 ${String(rest.session_id || '').slice(0, 8)}`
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
          employee_name: row.employee_name || row.employee_id || '未知成员',
          department: row.department || '未分配部门',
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
        department: recent[0]?.department || row.department || '未分组',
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
        department: latestRow.department || agg.department || '未分组',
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

  function searchEvents({ q = '', project = '', employee = '', agent = '', department = '', model = '', days = 7, limit = 50, scope } = {}) {
    const { days: safeDays, cutoffIso } = getWindowCutoff(days);
    const safeLimit = clampInt(limit, 50, 1, 500);
    const fc = buildAnalyticsFilterClause({ scope, department, model });
    const resolveAlias = loadProjectAliasLookup(scope);

    const conditions = ['timestamp >= ?', fc.sql];
    const params = [cutoffIso, ...fc.params];

    const qTrim = String(q || '').trim().toLowerCase();
    if (qTrim) {
      const pat = `%${escapeLike(qTrim)}%`;
      conditions.push(
        `(lower(prompt) LIKE ? ESCAPE '\\' OR lower(response_summary) LIKE ? ESCAPE '\\' OR lower(work_summary) LIKE ? ESCAPE '\\' OR lower(project_name) LIKE ? ESCAPE '\\' OR lower(employee_name) LIKE ? ESCAPE '\\' OR lower(files_touched_json) LIKE ? ESCAPE '\\' OR lower(model) LIKE ? ESCAPE '\\')`
      );
      params.push(pat, pat, pat, pat, pat, pat, pat);
    }

    const projectTrim = String(project || '').trim().toLowerCase();
    if (projectTrim) {
      const pat = `%${escapeLike(projectTrim)}%`;
      conditions.push(
        `(lower(project_key) LIKE ? ESCAPE '\\' OR lower(project_name) LIKE ? ESCAPE '\\')`
      );
      params.push(pat, pat);
    }

    const employeeTrim = String(employee || '').trim().toLowerCase();
    if (employeeTrim) {
      const pat = `%${escapeLike(employeeTrim)}%`;
      conditions.push(
        `(lower(employee_id) LIKE ? ESCAPE '\\' OR lower(employee_name) LIKE ? ESCAPE '\\' OR lower(employee_email) LIKE ? ESCAPE '\\')`
      );
      params.push(pat, pat, pat);
    }

    const agentTrim = String(agent || '').trim();
    if (agentTrim) {
      conditions.push('agent_type = ?');
      params.push(agentTrim);
    }

    const whereSql = conditions.join(' AND ');
    const countRow = db
      .prepare(`SELECT COUNT(*) AS total FROM events WHERE ${whereSql}`)
      .get(...params);

    const rows = db
      .prepare(`SELECT * FROM events WHERE ${whereSql} ORDER BY timestamp DESC LIMIT ?`)
      .all(...params, safeLimit);

    return {
      days: safeDays,
      total: Number(countRow?.total || 0),
      events: rows.map((r) => {
        const ev = deserializeEventRow(r);
        ev.project_name = resolveAlias(ev.project_key, r.enterprise_id, ev.project_name);
        return ev;
      })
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
      return { ok: false, status: 'invalid', error: '缺少 request_id 或确认码' };
    }

    const row = db
      .prepare('SELECT request_id, user_code, status, expires_at FROM cli_auth_requests WHERE request_id = ? LIMIT 1')
      .get(id);
    if (!row) {
      return { ok: false, status: 'not_found', error: '授权请求不存在或已失效' };
    }
    if (row.expires_at <= new Date().toISOString()) {
      db.prepare("UPDATE cli_auth_requests SET status = 'expired' WHERE request_id = ?").run(id);
      return { ok: false, status: 'expired', error: '授权请求已过期，请在终端重新运行 agent-reporter login' };
    }
    if (row.status !== 'pending') {
      return { ok: false, status: row.status, error: '该授权请求已被处理或消费' };
    }
    if (!safeEqualString(row.user_code.toUpperCase(), code)) {
      return { ok: false, status: 'code_mismatch', error: '确认码不匹配，请核对终端显示的确认码' };
    }

    const res = db
      .prepare(
        "UPDATE cli_auth_requests SET status = 'approved', approved_payload_json = ? WHERE request_id = ? AND status = 'pending'"
      )
      .run(JSON.stringify(payload), id);
    if (Number(res.changes) === 0) {
      return { ok: false, status: 'conflict', error: '授权状态已变更，请重试' };
    }
    return { ok: true, status: 'approved', user_code: row.user_code };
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
      const err = new Error('企业名称不能为空');
      err.statusCode = 400;
      throw err;
    }
    if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(cleanSlug)) {
      const err = new Error('企业 slug 必须为 2-49 位小写字母、数字或连字符，且以字母或数字开头');
      err.statusCode = 400;
      throw err;
    }

    const dup = db.prepare('SELECT id FROM enterprises WHERE slug = ? LIMIT 1').get(cleanSlug);
    if (dup) {
      const err = new Error(`企业 slug 已存在: ${cleanSlug}`);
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
      const err = new Error('所属企业不存在');
      err.statusCode = 400;
      throw err;
    }

    const cleanName = String(name || '').trim();
    if (!cleanName) {
      const err = new Error('部门名称不能为空');
      err.statusCode = 400;
      throw err;
    }

    const cleanParentId = parent_id ? String(parent_id).trim() : null;
    if (cleanParentId) {
      const parent = getDepartmentById(cleanParentId);
      if (!parent || parent.enterprise_id !== entId) {
        const err = new Error('上级部门不存在或不属于同一企业');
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
        const err = new Error('部门名称不能为空');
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
        const err = new Error('不能将部门的上级设置为自己');
        err.statusCode = 400;
        throw err;
      }
      if (candidate) {
        const parent = getDepartmentById(candidate);
        if (!parent || parent.enterprise_id !== existing.enterprise_id) {
          const err = new Error('目标上级部门不存在或不属于同一企业');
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
            const err = new Error('不能将部门移动到自身或其子部门下');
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
      const err = new Error('该部门下仍存在子部门，请先删除或迁移子部门');
      err.statusCode = 400;
      throw err;
    }

    const memberCnt = db
      .prepare('SELECT COUNT(*) AS cnt FROM admin_users WHERE department_id = ?')
      .get(existing.id);
    if (Number(memberCnt?.cnt || 0) > 0) {
      const err = new Error('该部门下仍有成员，请先调整成员归属后再删除');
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

  function createOrgUser({
    username,
    password,
    display_name,
    role = 'employee',
    enterprise_id = null,
    department_id = null,
    employee_id = '',
    email = '',
    must_change_password = false
  } = {}) {
    const cleanUsername = String(username || '').trim();
    const pwd = String(password || '');
    const normalizedRole = String(role || 'employee').trim();

    if (!cleanUsername) {
      const err = new Error('用户名不能为空');
      err.statusCode = 400;
      throw err;
    }
    if (pwd.length < 6) {
      const err = new Error('密码长度不能少于 6 位');
      err.statusCode = 400;
      throw err;
    }
    if (!VALID_ROLES.includes(normalizedRole)) {
      const err = new Error(`无效角色: ${normalizedRole}`);
      err.statusCode = 400;
      throw err;
    }

    const dup = db.prepare('SELECT id FROM admin_users WHERE username = ? LIMIT 1').get(cleanUsername);
    if (dup) {
      const err = new Error(`用户名已存在: ${cleanUsername}`);
      err.statusCode = 409;
      throw err;
    }

    let entId = enterprise_id ? String(enterprise_id).trim() : null;
    if (normalizedRole !== 'super_admin') {
      if (!entId) {
        entId = 'ent-default';
      }
      if (!getEnterpriseById(entId)) {
        const err = new Error('所属企业不存在');
        err.statusCode = 400;
        throw err;
      }
    } else if (entId && !getEnterpriseById(entId)) {
      const err = new Error('所属企业不存在');
      err.statusCode = 400;
      throw err;
    }

    const deptId = department_id ? String(department_id).trim() : null;
    if (deptId) {
      const dept = getDepartmentById(deptId);
      if (!dept || dept.enterprise_id !== entId) {
        const err = new Error('所属部门不存在或不属于该企业');
        err.statusCode = 400;
        throw err;
      }
    }

    const now = new Date().toISOString();
    const passwordHash = hashPassword(pwd);
    const cleanDisplayName = String(display_name || cleanUsername).trim() || cleanUsername;
    const cleanEmpId = String(employee_id || '').trim();
    const cleanEmail = String(email || '').trim();

    if (cleanEmail) {
      const emailDup = db
        .prepare("SELECT id FROM admin_users WHERE email != '' AND lower(email) = lower(?) LIMIT 1")
        .get(cleanEmail);
      if (emailDup) {
        const err = new Error(`邮箱已被使用: ${cleanEmail}`);
        err.statusCode = 409;
        throw err;
      }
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
        const err = new Error(`无效角色: ${candidateRole}`);
        err.statusCode = 400;
        throw err;
      }
      nextRole = candidateRole;
    }

    let nextEntId = existing.enterprise_id;
    if (patch.enterprise_id !== undefined) {
      nextEntId = patch.enterprise_id ? String(patch.enterprise_id).trim() : null;
      if (nextEntId && !getEnterpriseById(nextEntId)) {
        const err = new Error('所属企业不存在');
        err.statusCode = 400;
        throw err;
      }
    }
    if (nextRole !== 'super_admin' && !nextEntId) {
      const err = new Error('非超管用户必须归属于一个企业');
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
        const err = new Error('所属部门不存在或不属于该企业');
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
        const err = new Error(`邮箱已被使用: ${nextEmail}`);
        err.statusCode = 409;
        throw err;
      }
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
        const err = new Error('密码长度不能少于 6 位');
        err.statusCode = 400;
        throw err;
      }
      const passwordHash = hashPassword(pwd);
      db.prepare(
        `
        UPDATE admin_users
        SET display_name = ?, role = ?, enterprise_id = ?, department_id = ?,
            employee_id = ?, email = ?, must_change_password = ?, password_hash = ?, updated_at = ?
        WHERE id = ?
      `
      ).run(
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
        SET display_name = ?, role = ?, enterprise_id = ?, department_id = ?,
            employee_id = ?, email = ?, must_change_password = ?, updated_at = ?
        WHERE id = ?
      `
      ).run(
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

    return getUserById(existing.id);
  }

  function deleteOrgUser(id) {
    const numId = Number(id);
    const existing = getUserById(numId);
    if (!existing) {
      return false;
    }
    db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').run(numId);
    const res = db.prepare('DELETE FROM admin_users WHERE id = ?').run(numId);
    return Number(res.changes) > 0;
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
        target_name: u.display_name || u.username || `用户#${u.id}`,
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
        target_sublabel: d.code ? `部门 (${d.code})` : '部门及下级成员'
      });
    }

    if (Array.isArray(user_ids)) {
      for (const rawId of user_ids) {
        const uid = Number(rawId);
        if (!Number.isFinite(uid) || uid <= 0) {
          throw createHttpError(`无效的接收人 ID: ${rawId}`, 400);
        }
        const matched = userById.get(uid);
        if (!matched) {
          const anyUser = db.prepare('SELECT id, enterprise_id FROM admin_users WHERE id = ? LIMIT 1').get(uid);
          if (anyUser) {
            throw createHttpError('不可向其他企业的成员分享会话', 403);
          }
          throw createHttpError(`接收人不存在: ${uid}`, 400);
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
            throw createHttpError('不可向其他企业的部门分享会话', 403);
          }
          throw createHttpError(`目标部门不存在: ${did}`, 400);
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
          throw createHttpError(`未在当前组织中找到匹配的同事: ${term}`, 400);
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
          throw createHttpError(`未在当前组织中找到匹配的部门: ${term}`, 400);
        }
        addDeptTarget(matched);
      }
    }

    if (resolved.length === 0) {
      throw createHttpError('请至少选择一位同组织同事或一个部门', 400);
    }

    return resolved;
  }

  function buildMcpHandoffPrompt(share) {
    const stageLabel = SHARE_STAGES[share.stage]?.label || '通用协作';
    return `请调用 ModelReporter MCP 工具 get_shared_session(share_id="${share.id}") 读取「${share.title}」（阶段：${stageLabel}）的上下文与历史会话，梳理核心结论、约束与待办并形成工作记忆；吸收完成后请调用 acknowledge_shared_session(share_id="${share.id}", memory_note="你的接力理解摘要") 发送记忆回执。`;
  }

  function buildMemoryBrief({ share, session, events, filesTouched, relayChain }) {
    const stageLabel = SHARE_STAGES[share.stage]?.label || '通用协作';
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
        lines.push(
          `${idx + 1}. **${stepLabel}** · ${step.shared_by_name || '同事'}：${step.title}${marker}${step.handoff_note ? ` — ${step.handoff_note}` : ''}`
        );
      });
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
    const maxTurns = 60;
    const omitted = events.length > maxTurns ? events.length - maxTurns : 0;
    const slice = omitted > 0 ? events.slice(-maxTurns) : events;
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

    lines.push(
      '## AI 接力记忆指引',
      '1. 请将上述需求目标、设计决策、接口约定、已实现边界及交接说明内化为当前会话的上下文记忆。',
      '2. 若用户需要继续推进下游工作，请直接承接该背景开展下一步任务，无需重复向同事口头对齐。',
      `3. 完成吸收后，建议调用 \`acknowledge_shared_session(share_id="${share.id}", memory_note="...")\` 回传接力记忆摘要。`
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

    const sessionStatStmt = db.prepare(`
      SELECT
        COUNT(*) AS total_events,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        MAX(agent_type) AS agent_type,
        MAX(model) AS model,
        MIN(timestamp) AS first_activity_at,
        MAX(timestamp) AS last_activity_at
      FROM events
      WHERE enterprise_id = ? AND session_id = ?
    `);

    const viewerId = user?.id ? Number(user.id) : null;
    const role = user ? normalizeRole(user.role) : 'super_admin';

    return shareRows.map((row) => {
      const targets = targetsByShare.get(row.id) || [];
      const receipts = receiptsByShare.get(row.id) || [];
      const authz = isUserAuthorizedForShare(row, user, targets);
      const myReceipt = viewerId ? receipts.find((r) => r.user_id === viewerId) || null : null;
      const stat = sessionStatStmt.get(row.enterprise_id, row.session_id) || {};
      const stageMeta = SHARE_STAGES[row.stage] || SHARE_STAGES.general;
      const rootId = row.root_share_id || row.id;
      const canManage =
        role === 'super_admin' ||
        (role === 'org_admin' && user?.enterprise_id === row.enterprise_id) ||
        authz.isSharer;

      return {
        id: row.id,
        enterprise_id: row.enterprise_id,
        session_id: row.session_id,
        project_key: row.project_key,
        project_name: row.project_name || row.project_key,
        title: row.title,
        stage: stageMeta.key,
        stage_label: stageMeta.label,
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
        viewed_count: receipts.length,
        my_receipt: myReceipt,
        my_status: myReceipt?.status || 'pending',
        is_sharer: authz.isSharer,
        is_recipient: authz.isRecipient,
        can_manage: canManage,
        mcp_prompt: buildMcpHandoffPrompt(row),
        session_stats: {
          total_events: Number(stat.total_events || 0),
          total_tokens: Number(stat.total_tokens || 0),
          agent_type: stat.agent_type || '',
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

    const departments = db
      .prepare(
        `
      SELECT id, enterprise_id, parent_id, name, code, sort_order
      FROM departments
      WHERE enterprise_id = ?
      ORDER BY sort_order ASC, name ASC
    `
      )
      .all(entRow.id);

    const userRows = db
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

  function createSessionShare(
    {
      session_id,
      project_key = '',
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
    const cleanSessionId = String(session_id || '').trim();
    if (!cleanSessionId) {
      throw createHttpError('session_id 不能为空', 400);
    }

    const effectiveScope = scope || (user ? resolveUserScope(user) : null);
    const eventRows = collectSessionEventRows({ sessionId: cleanSessionId, scope: effectiveScope });
    if (eventRows.length === 0) {
      throw createHttpError('未找到该会话或无权分享此会话', 404);
    }

    const enterpriseId = eventRows[0].enterprise_id || user?.enterprise_id || 'ent-default';
    const role = user ? normalizeRole(user.role) : 'super_admin';
    if (role !== 'super_admin' && user?.enterprise_id && user.enterprise_id !== enterpriseId) {
      throw createHttpError('无权跨企业分享会话', 403);
    }

    let parentRow = null;
    const cleanParentId = String(parent_share_id || '').trim();
    if (cleanParentId) {
      parentRow = db.prepare('SELECT * FROM session_shares WHERE id = ? LIMIT 1').get(cleanParentId);
      if (!parentRow || parentRow.status !== 'active') {
        throw createHttpError('上级接力分享不存在或已撤销', 404);
      }
      if (parentRow.enterprise_id !== enterpriseId) {
        throw createHttpError('不可跨企业建立接力分享', 403);
      }
      const parentTargets = db
        .prepare('SELECT target_type, target_id FROM session_share_targets WHERE share_id = ?')
        .all(parentRow.id);
      const parentAuthz = isUserAuthorizedForShare(parentRow, user, parentTargets);
      if (!parentAuthz.allowed) {
        throw createHttpError('无权基于该分享发起接力', 403);
      }
    }

    const targets = resolveShareTargets(enterpriseId, {
      user_ids,
      department_ids,
      recipients,
      departments
    });

    const resolveAlias = loadProjectAliasLookup({ enterpriseId });
    const rawProjectKey = String(project_key || eventRows[0].project_key || '').trim();
    const rawProjectName = eventRows[0].project_name || rawProjectKey;
    const resolvedProjectName = resolveAlias(rawProjectKey, enterpriseId, rawProjectName);
    const derivedTitle = deriveSessionTitle([...eventRows].reverse(), cleanSessionId);
    const cleanTitle = String(title || '').trim().slice(0, 160) || derivedTitle;
    const cleanStage = normalizeShareStage(stage);
    const cleanNote = String(handoff_note ?? '').trim().slice(0, 4000);
    const shareId = `shr_${crypto.randomBytes(8).toString('hex')}`;
    const rootShareId = parentRow ? parentRow.root_share_id || parentRow.id : shareId;
    const now = new Date().toISOString();

    const sharedByUserId = user?.id ? Number(user.id) : null;
    const sharedByUsername = user?.username || '';
    const sharedByName = user?.display_name || user?.username || eventRows[0].employee_name || '团队成员';
    const sharedByDept = user?.department_name || eventRows[0].department || '';

    const insertShareStmt = db.prepare(`
      INSERT INTO session_shares (
        id, enterprise_id, session_id, project_key, project_name, title, stage, handoff_note,
        parent_share_id, root_share_id,
        shared_by_user_id, shared_by_username, shared_by_name, shared_by_department,
        status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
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
        cleanSessionId,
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
      q = '',
      unacknowledged_only = false,
      include_revoked = false,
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
        if (item.my_status !== 'acknowledged') {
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

    if (unacknowledged_only) {
      filtered = filtered.filter((item) => item.my_status !== 'acknowledged');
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

  function getSharedSession(
    shareId,
    { limit = 200, include_events = true, record_view = true } = {},
    { user = null } = {}
  ) {
    const cleanId = String(shareId || '').trim();
    if (!cleanId) {
      throw createHttpError('share_id 不能为空', 400);
    }

    const row = db.prepare('SELECT * FROM session_shares WHERE id = ? LIMIT 1').get(cleanId);
    if (!row) {
      throw createHttpError(`未找到会话分享: ${cleanId}`, 404);
    }

    const targets = db
      .prepare('SELECT target_type, target_id, target_name, target_sublabel FROM session_share_targets WHERE share_id = ?')
      .all(cleanId);
    const authz = isUserAuthorizedForShare(row, user, targets);

    if (row.status !== 'active' && !authz.isSharer && !authz.isAdmin) {
      throw createHttpError(`该会话分享已被撤销: ${cleanId}`, 404);
    }
    if (!authz.allowed) {
      throw createHttpError('无权查看该会话分享', 403);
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
    const eventRows = collectSessionEventRows({
      enterpriseId: row.enterprise_id,
      sessionId: row.session_id
    });
    const resolveAlias = loadProjectAliasLookup({ enterpriseId: row.enterprise_id });

    const safeLimit = clampInt(limit, 200, 1, 500);
    const contributorMap = new Map();
    const fileMap = new Map();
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

    const contributors = Array.from(contributorMap.values()).map((c) => ({
      ...c,
      agents_used: Array.from(c.agents_used).sort()
    }));
    const files_touched = Array.from(fileMap.values())
      .map((f) => ({
        path: f.path,
        touch_count: f.touch_count,
        last_touched_at: f.last_touched_at,
        contributors: Array.from(f.contributors)
      }))
      .sort((a, b) => b.touch_count - a.touch_count || b.last_touched_at.localeCompare(a.last_touched_at));

    const allEvents = eventRows.map((r) => {
      const ev = deserializeEventRow(r);
      ev.project_name = resolveAlias(ev.project_key, r.enterprise_id, ev.project_name);
      return ev;
    });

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

    const relayChain = chainRows.map((cr) => {
      const cTargets = db
        .prepare('SELECT target_type, target_id FROM session_share_targets WHERE share_id = ?')
        .all(cr.id);
      const cAuthz = isUserAuthorizedForShare(cr, user, cTargets);
      const stageMeta = SHARE_STAGES[cr.stage] || SHARE_STAGES.general;
      return {
        id: cr.id,
        parent_share_id: cr.parent_share_id || null,
        stage: stageMeta.key,
        stage_label: stageMeta.label,
        title: cr.title,
        handoff_note: cr.handoff_note || '',
        shared_by_name: cr.shared_by_name || cr.shared_by_username || '',
        shared_by_department: cr.shared_by_department || '',
        project_key: cr.project_key,
        project_name: cr.project_name || cr.project_key,
        session_id: cr.session_id,
        created_at: cr.created_at,
        is_current: cr.id === row.id,
        can_view_detail: cAuthz.allowed
      };
    });

    const sessionMeta = {
      session_id: row.session_id,
      project_key: row.project_key,
      project_name: share.project_name,
      git_repo: eventRows[0]?.git_repo || '',
      git_branch: eventRows[0]?.git_branch || '',
      workspace_path: eventRows[0]?.workspace_path || '',
      agent_type: eventRows[0]?.agent_type || '',
      agents_used: Array.from(agentsUsed).sort(),
      model: primaryModel,
      total_events: allEvents.length,
      total_tokens: totalTokens,
      estimated_cost_usd: totalCost,
      first_activity_at: eventRows[0]?.timestamp || null,
      last_activity_at: eventRows[eventRows.length - 1]?.timestamp || null
    };

    const memory_brief = buildMemoryBrief({
      share,
      session: sessionMeta,
      events: allEvents,
      filesTouched: files_touched,
      relayChain
    });

    return {
      share,
      session: sessionMeta,
      events: include_events ? allEvents.slice(-safeLimit) : [],
      total_events_in_session: allEvents.length,
      files_touched,
      contributors,
      relay_chain: relayChain,
      receipts: share.receipts,
      memory_brief,
      mcp_prompt: share.mcp_prompt
    };
  }

  function updateSessionShare(shareId, patch = {}, { user = null } = {}) {
    const cleanId = String(shareId || '').trim();
    const row = db.prepare('SELECT * FROM session_shares WHERE id = ? LIMIT 1').get(cleanId);
    if (!row) {
      throw createHttpError(`未找到会话分享: ${cleanId}`, 404);
    }

    const role = user ? normalizeRole(user.role) : 'super_admin';
    const isSharer = Boolean(user?.id && row.shared_by_user_id && Number(user.id) === Number(row.shared_by_user_id));
    const isAdmin =
      role === 'super_admin' ||
      (role === 'org_admin' && Boolean(user?.enterprise_id) && user.enterprise_id === row.enterprise_id);
    if (!isSharer && !isAdmin) {
      throw createHttpError('Forbidden: 仅分享发起人或管理员可修改该分享', 403);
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
      throw createHttpError(`未找到会话分享: ${cleanId}`, 404);
    }

    const role = user ? normalizeRole(user.role) : 'super_admin';
    const isSharer = Boolean(user?.id && row.shared_by_user_id && Number(user.id) === Number(row.shared_by_user_id));
    const isAdmin =
      role === 'super_admin' ||
      (role === 'org_admin' && Boolean(user?.enterprise_id) && user.enterprise_id === row.enterprise_id);
    if (!isSharer && !isAdmin) {
      throw createHttpError('Forbidden: 仅分享发起人或管理员可撤销该分享', 403);
    }

    const now = new Date().toISOString();
    db.prepare("UPDATE session_shares SET status = 'revoked', updated_at = ? WHERE id = ?").run(now, cleanId);
    return { ok: true, id: cleanId, status: 'revoked', updated_at: now };
  }

  function acknowledgeSharedSession(
    shareId,
    { memory_note = '', linked_session_id = '' } = {},
    { user = null } = {}
  ) {
    const cleanId = String(shareId || '').trim();
    if (!cleanId) {
      throw createHttpError('share_id 不能为空', 400);
    }

    const row = db.prepare('SELECT * FROM session_shares WHERE id = ? LIMIT 1').get(cleanId);
    if (!row || row.status !== 'active') {
      throw createHttpError(`会话分享不存在或已撤销: ${cleanId}`, 404);
    }

    const targets = db
      .prepare('SELECT target_type, target_id FROM session_share_targets WHERE share_id = ?')
      .all(cleanId);
    const authz = isUserAuthorizedForShare(row, user, targets);
    if (!authz.allowed) {
      throw createHttpError('无权确认该会话分享', 403);
    }

    const uid = Number(user?.id || 0);
    const uname = user?.username || 'system';
    const dname = user?.display_name || uname;
    const cleanMemoryNote = String(memory_note ?? '').trim().slice(0, 2000);
    const cleanLinkedSid = String(linked_session_id ?? '').trim().slice(0, 160);
    const now = new Date().toISOString();

    db.prepare(
      `
      INSERT INTO session_share_receipts (
        share_id, user_id, username, display_name, status, memory_note, linked_session_id,
        view_count, first_viewed_at, last_viewed_at, acknowledged_at
      ) VALUES (?, ?, ?, ?, 'acknowledged', ?, ?, 1, ?, ?, ?)
      ON CONFLICT(share_id, user_id) DO UPDATE SET
        username = excluded.username,
        display_name = excluded.display_name,
        status = 'acknowledged',
        memory_note = CASE WHEN excluded.memory_note != '' THEN excluded.memory_note ELSE session_share_receipts.memory_note END,
        linked_session_id = CASE WHEN excluded.linked_session_id != '' THEN excluded.linked_session_id ELSE session_share_receipts.linked_session_id END,
        last_viewed_at = excluded.last_viewed_at,
        acknowledged_at = excluded.acknowledged_at
    `
    ).run(cleanId, uid, uname, dname, cleanMemoryNote, cleanLinkedSid, now, now, now);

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

  function close() {
    db.close();
  }

  return {
    db,
    close,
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
    listShareColleagues,
    listShareableSessions,
    createSessionShare,
    listSharedSessions,
    getSharedSession,
    updateSessionShare,
    revokeSessionShare,
    acknowledgeSharedSession
  };
}
