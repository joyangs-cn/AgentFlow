import readline from 'node:readline';
import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { createMcpHandler } from './mcp.js';

function logStderr(message) {
  process.stderr.write(`[agent-flow-mcp] ${message}\n`);
}

function createRemoteService(serverUrl, adminApiKey) {
  const baseUrl = serverUrl.replace(/\/+$/, '');

  async function requestJson(pathWithQuery, { allowNotFound = false, method = 'GET', body = undefined } = {}) {
    const headers = { Accept: 'application/json' };
    if (adminApiKey) {
      headers.Authorization = `Bearer ${adminApiKey}`;
    }
    const fetchOpts = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      fetchOpts.body = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${pathWithQuery}`, fetchOpts);
    if (allowNotFound && res.status === 404) {
      return null;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let errMsg = text || res.statusText;
      if (text) {
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed.error === 'string' && parsed.error) {
            errMsg = parsed.error;
          }
        } catch {
          // Keep raw error text
        }
      }
      const err = new Error(errMsg);
      err.statusCode = res.status;
      throw err;
    }
    return res.json();
  }

  function qs(params) {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') {
        sp.set(k, String(v));
      }
    }
    const s = sp.toString();
    return s ? `?${s}` : '';
  }

  return {
    getDashboardOverview({ days } = {}) {
      return requestJson(`/api/v1/dashboard/overview${qs({ days })}`);
    },
    listProjects({ days } = {}) {
      return requestJson(`/api/v1/projects${qs({ days })}`);
    },
    getProjectTimeline(project, { days, limit } = {}) {
      return requestJson(
        `/api/v1/projects/${encodeURIComponent(project)}/timeline${qs({ days, limit })}`,
        { allowNotFound: true }
      );
    },
    listEmployees({ days, department } = {}) {
      return requestJson(`/api/v1/employees${qs({ days, department })}`);
    },
    getEmployeeActivity(employee, { days, limit } = {}) {
      return requestJson(
        `/api/v1/employees/${encodeURIComponent(employee)}/activity${qs({ days, limit })}`,
        { allowNotFound: true }
      );
    },
    getTokenUsage({ days, group_by } = {}) {
      return requestJson(`/api/v1/tokens/usage${qs({ days, group_by })}`);
    },
    searchEvents({ q, project, employee, agent, days, limit } = {}) {
      return requestJson(`/api/v1/events/search${qs({ q, project, employee, agent, days, limit })}`);
    },
    getOrgTree({ enterpriseId } = {}) {
      return requestJson(`/api/v1/org/tree${qs({ enterprise_id: enterpriseId })}`);
    },
    listSharedSessions({ box, stage, q, unacknowledged_only, limit } = {}) {
      return requestJson(
        `/api/v1/shares${qs({
          box,
          stage,
          q,
          unacknowledged_only: unacknowledged_only ? 'true' : '',
          limit
        })}`
      );
    },
    getSharedSession(shareId, { limit, include_events, record_view } = {}) {
      return requestJson(
        `/api/v1/shares/${encodeURIComponent(shareId)}${qs({
          limit,
          include_events: include_events === false ? 'false' : '',
          record_view: record_view === false ? 'false' : ''
        })}`
      );
    },
    acknowledgeSharedSession(shareId, { memory_note, linked_session_id } = {}) {
      return requestJson(`/api/v1/shares/${encodeURIComponent(shareId)}/ack`, {
        method: 'POST',
        body: { memory_note: memory_note ?? '', linked_session_id: linked_session_id ?? '' }
      });
    },
    async createSessionShare(payload) {
      const res = await requestJson('/api/v1/shares', {
        method: 'POST',
        body: payload
      });
      return res?.share || res;
    },
    getShareArtifactContent(shareId, artifactId, { offset, max_chars, include_image } = {}) {
      return requestJson(
        `/api/v1/shares/${encodeURIComponent(shareId)}/artifacts/${encodeURIComponent(artifactId)}${qs({
          offset,
          max_chars,
          include_image: include_image === false ? 'false' : ''
        })}`
      );
    },
    globalSearch({ q, types, project, employee, agent, department, model, category, days, limit } = {}) {
      return requestJson(
        `/api/v1/search${qs({
          q,
          types,
          project,
          employee,
          agent,
          department,
          model,
          category,
          days,
          limit
        })}`
      );
    },
    listKnowledgeNotes({ q, project, category, tag, status, limit, offset } = {}) {
      return requestJson(
        `/api/v1/knowledge${qs({
          q,
          project,
          category,
          tag,
          status,
          limit,
          offset
        })}`
      );
    },
    async createKnowledgeNote(payload) {
      const res = await requestJson('/api/v1/knowledge', {
        method: 'POST',
        body: payload
      });
      return res?.note || res;
    }
  };
}

function writeStdoutJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function startStdioServer() {
  const config = loadConfig();
  const serverUrl = String(process.env.SERVER_URL || process.env.MODEL_REPORTER_SERVER_URL || '').trim();
  const adminKey = String(
    process.env.ADMIN_API_KEY || process.env.MODEL_REPORTER_ADMIN_KEY || config.adminApiKey || ''
  ).trim();

  let repo = null;
  let service = null;

  if (serverUrl) {
    service = createRemoteService(serverUrl, adminKey);
    logStderr(`started in remote API mode (${serverUrl})`);
  } else {
    repo = openDatabase(config.dbPath);
    service = repo;
    logStderr(`started in SQLite mode (${config.dbPath})`);
  }

  const mcp = createMcpHandler(service);
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity
  });

  let chain = Promise.resolve();

  rl.on('line', (rawLine) => {
    const line = rawLine.replace(/^\uFEFF/, '').trim();
    if (!line) {
      return;
    }

    chain = chain.then(async () => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        writeStdoutJson({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' }
        });
        return;
      }

      try {
        const res = await mcp.handlePayload(msg, {
          baseUrl: serverUrl ? serverUrl.replace(/\/+$/, '') : ''
        });
        if (res !== null) {
          writeStdoutJson(res);
        }
      } catch (err) {
        logStderr(`unhandled error: ${err?.stack || err?.message || String(err)}`);
        const id = msg && typeof msg === 'object' && !Array.isArray(msg) ? msg.id ?? null : null;
        if (id !== null) {
          writeStdoutJson({
            jsonrpc: '2.0',
            id,
            error: { code: -32603, message: 'Internal error' }
          });
        }
      }
    });
  });

  rl.on('close', () => {
    chain.finally(() => {
      if (repo) {
        try {
          repo.close();
        } catch {
          // Ignore close error
        }
      }
      process.exit(0);
    });
  });
}

startStdioServer();
