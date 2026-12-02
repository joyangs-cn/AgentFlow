import readline from 'node:readline';
import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { createMcpHandler } from './mcp.js';

function logStderr(message) {
  process.stderr.write(`[model-reporter-mcp] ${message}\n`);
}

function createRemoteService(serverUrl, adminApiKey) {
  const baseUrl = serverUrl.replace(/\/+$/, '');

  async function requestJson(pathWithQuery, { allowNotFound = false } = {}) {
    const headers = { Accept: 'application/json' };
    if (adminApiKey) {
      headers.Authorization = `Bearer ${adminApiKey}`;
    }
    const res = await fetch(`${baseUrl}${pathWithQuery}`, { headers });
    if (allowNotFound && res.status === 404) {
      return null;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Remote API ${res.status}: ${text || res.statusText}`);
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
        const res = await mcp.handlePayload(msg);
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
