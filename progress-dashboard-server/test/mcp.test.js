import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.js';
import { openDatabase } from '../src/db.js';
import { buildDemoEvents } from '../scripts/seed-demo.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..');
const STDIO_SCRIPT = path.join(SERVER_ROOT, 'src', 'mcp-stdio.js');

async function postMcp(baseUrl, payload, headers = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers
    },
    body: JSON.stringify(payload)
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    body: text ? JSON.parse(text) : null
  };
}

function runStdioMcpSession(env, messages) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', STDIO_SCRIPT], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe']
    });

    let stdoutBuf = '';
    let stderrBuf = '';

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`mcp-stdio exited with code ${code}: ${stderrBuf}`));
      }
      const lines = stdoutBuf
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      try {
        const parsed = lines.map((l) => JSON.parse(l));
        resolve({ responses: parsed, stderr: stderrBuf, rawStdout: stdoutBuf });
      } catch (err) {
        reject(new Error(`Invalid JSON on stdout: ${err.message}\nstdout:\n${stdoutBuf}`));
      }
    });

    for (const msg of messages) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    }
    child.stdin.end();
  });
}

test('Streamable HTTP /mcp supports 2025-03-26, 2024-11-05, and all 12 admin & share tools', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-mcp-http-'));
  const dbPath = path.join(dir, 'mcp.db');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    authEnabled: false
  });

  try {
    instance.repo.ingestEvents(buildDemoEvents());

    // Initialize 2025-03-26
    const init1 = await postMcp(instance.url, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } }
    });
    assert.equal(init1.status, 200);
    assert.equal(init1.body.result.protocolVersion, '2025-03-26');
    assert.ok(init1.headers.get('mcp-session-id'));

    // Initialize 2024-11-05
    const init2 = await postMcp(instance.url, {
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' }
    });
    assert.equal(init2.status, 200);
    assert.equal(init2.body.result.protocolVersion, '2024-11-05');

    // Notification returns 202 Accepted with empty body
    const notif = await postMcp(instance.url, {
      jsonrpc: '2.0',
      method: 'notifications/initialized'
    });
    assert.equal(notif.status, 202);
    assert.equal(notif.body, null);

    // Ping
    const ping = await postMcp(instance.url, { jsonrpc: '2.0', id: 3, method: 'ping' });
    assert.equal(ping.status, 200);
    assert.deepEqual(ping.body.result, {});

    // tools/list
    const listRes = await postMcp(instance.url, { jsonrpc: '2.0', id: 4, method: 'tools/list' });
    assert.equal(listRes.status, 200);
    const toolNames = listRes.body.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      'get_team_overview',
      'list_projects',
      'get_project_progress',
      'list_employees',
      'get_employee_activity',
      'get_token_usage',
      'search_work_logs',
      'get_org_tree',
      'list_shared_sessions',
      'get_shared_session',
      'acknowledge_shared_session',
      'share_session',
      'get_shared_artifact',
      'global_search',
      'search_team_knowledge',
      'save_knowledge_note'
    ]);

    // Call all 8 tools
    const calls = [
      { name: 'get_team_overview', arguments: { days: 7 } },
      { name: 'list_projects', arguments: { days: 7 } },
      { name: 'get_project_progress', arguments: { project: '订单中心', days: 7, limit: 10 } },
      { name: 'list_employees', arguments: { days: 7, department: '研发部' } },
      { name: 'get_employee_activity', arguments: { employee: '张伟', days: 7, limit: 10 } },
      { name: 'get_token_usage', arguments: { days: 7, group_by: 'model' } },
      { name: 'search_work_logs', arguments: { query: '熔断', days: 7 } },
      { name: 'get_org_tree', arguments: {} }
    ];

    for (let i = 0; i < calls.length; i += 1) {
      const res = await postMcp(instance.url, {
        jsonrpc: '2.0',
        id: 10 + i,
        method: 'tools/call',
        params: calls[i]
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.result.isError, false);
      const parsed = JSON.parse(res.body.result.content[0].text);
      assert.ok(parsed && typeof parsed === 'object');
    }

    // Not found returns isError: true
    const missingProj = await postMcp(instance.url, {
      jsonrpc: '2.0',
      id: 30,
      method: 'tools/call',
      params: { name: 'get_project_progress', arguments: { project: '不存在的项目XYZ' } }
    });
    assert.equal(missingProj.body.result.isError, true);

    // Unknown tool & unknown method return JSON-RPC errors
    const unknownTool = await postMcp(instance.url, {
      jsonrpc: '2.0',
      id: 31,
      method: 'tools/call',
      params: { name: 'nope_tool', arguments: {} }
    });
    assert.equal(unknownTool.body.error.code, -32602);

    const unknownMethod = await postMcp(instance.url, {
      jsonrpc: '2.0',
      id: 32,
      method: 'resources/unknown'
    });
    assert.equal(unknownMethod.body.error.code, -32601);

    // Batch request
    const batch = await postMcp(instance.url, [
      { jsonrpc: '2.0', id: 40, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: 'list_projects', arguments: {} } }
    ]);
    assert.equal(batch.status, 200);
    assert.equal(batch.body.length, 2);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp-stdio.js works in direct SQLite mode without polluting stdout', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-mcp-stdio-db-'));
  const dbPath = path.join(dir, 'stdio.db');
  const repo = openDatabase(dbPath);
  repo.ingestEvents(buildDemoEvents());
  repo.close();

  try {
    const { responses, stderr } = await runStdioMcpSession({ DB_PATH: dbPath, SERVER_URL: '' }, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_employee_activity', arguments: { employee: '张伟' } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_token_usage', arguments: { group_by: 'agent' } } }
    ]);

    // Notification produces no stdout message, so 4 responses for 4 requests
    assert.equal(responses.length, 4);
    assert.equal(responses[0].result.protocolVersion, '2025-03-26');
    assert.equal(responses[1].result.tools.length, 16);

    const empData = JSON.parse(responses[2].result.content[0].text);
    assert.equal(empData.employee.employee_name, '张伟');
    assert.ok(empData.events.length > 0);

    const tokenData = JSON.parse(responses[3].result.content[0].text);
    assert.equal(tokenData.items.length, 5);
    assert.match(stderr, /SQLite mode/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp-stdio.js works in remote SERVER_URL mode with ADMIN_API_KEY', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-mcp-stdio-remote-'));
  const dbPath = path.join(dir, 'remote.db');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    adminApiKey: 'remote-admin-token'
  });

  try {
    instance.repo.ingestEvents(buildDemoEvents());

    const { responses, stderr } = await runStdioMcpSession(
      {
        SERVER_URL: instance.url,
        ADMIN_API_KEY: 'remote-admin-token'
      },
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_project_progress', arguments: { project: '客服网关' } } },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_work_logs', arguments: { query: '死锁' } } },
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_project_progress', arguments: { project: '不存在' } } }
      ]
    );

    assert.equal(responses.length, 4);
    assert.equal(responses[0].result.protocolVersion, '2024-11-05');

    const projData = JSON.parse(responses[1].result.content[0].text);
    assert.equal(projData.project.project_key, 'ai-copilot-gateway');

    const searchData = JSON.parse(responses[2].result.content[0].text);
    assert.equal(searchData.total, 1);

    assert.equal(responses[3].result.isError, true);
    assert.match(stderr, /remote API mode/);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Streamable HTTP /mcp blocks unauthenticated requests when AUTH_ENABLED=true without ADMIN_API_KEY', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-mcp-auth-strict-'));
  const dbPath = path.join(dir, 'mcp-auth.db');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    authEnabled: true,
    adminUsername: 'admin',
    adminPassword: 'StrongPassword123!'
  });

  try {
    instance.repo.ingestEvents(buildDemoEvents());

    const unauthRes = await postMcp(instance.url, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_team_overview', arguments: { days: 7 } }
    });
    assert.equal(unauthRes.status, 401);

    const ent = instance.repo.createEnterprise({ name: 'Acme', slug: 'acme' });
    const member = instance.repo.createOrgUser({
      username: 'alice',
      password: 'AlicePassword1!',
      display_name: 'Alice',
      role: 'employee',
      enterprise_id: ent.id,
      employee_id: 'emp-alice'
    });
    const pat = instance.repo.issueUserApiKey(member.id, 'test-pat');

    const patRes = await postMcp(
      instance.url,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_team_overview', arguments: { days: 7 } }
      },
      { Authorization: `Bearer ${pat}` }
    );
    assert.equal(patRes.status, 200);
    assert.equal(patRes.body.result.isError, false);
    assert.equal(patRes.body.result.structuredContent.summary.total_events, 0);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
