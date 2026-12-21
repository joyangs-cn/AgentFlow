import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startServer } from '../src/server.js';

async function loginAs(baseUrl, username, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const patRes = await fetch(`${baseUrl}/api/auth/token/rotate`, {
    method: 'POST',
    headers: { Cookie: cookie }
  });
  assert.equal(patRes.status, 200);
  const patBody = await patRes.json();
  return { cookie, pat: patBody.token, user: (await res.json()).user };
}

async function apiJson(baseUrl, pathStr, { method = 'GET', cookie = '', token = '', body = undefined } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (token) headers.Authorization = `Bearer ${token}`;
  const opts = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${pathStr}`, opts);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function mcpCall(baseUrl, token, id, name, args = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args }
    })
  });
  assert.equal(res.status, 200);
  const payload = await res.json();
  const isError = Boolean(payload.result?.isError);
  const text = payload.result?.content?.[0]?.text || '';
  return { isError, text, data: isError ? null : JSON.parse(text) };
}

test('SQLite FTS5 global search, Team Memory CRUD, RBAC isolation, and MCP tools', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-fts-kn-'));
  const dbPath = path.join(dir, 'fts-kn.db');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    authEnabled: true,
    adminPassword: 'AdminPassword1!'
  });

  try {
    const repo = instance.repo;
    const entA = repo.createEnterprise({ slug: 'acme', name: 'Acme Corp' });
    const entB = repo.createEnterprise({ slug: 'beta', name: 'Beta Corp' });
    const deptEng = repo.createDepartment({ enterpriseId: entA.id, name: 'Engineering' });
    const deptOps = repo.createDepartment({ enterpriseId: entA.id, name: 'Operations' });

    repo.createOrgUser({
      username: 'alice',
      password: 'Password1!',
      displayName: 'Alice',
      role: 'employee',
      enterpriseId: entA.id,
      departmentId: deptEng.id
    });
    repo.createOrgUser({
      username: 'bob',
      password: 'Password1!',
      displayName: 'Bob',
      role: 'employee',
      enterpriseId: entA.id,
      departmentId: deptOps.id
    });
    repo.createOrgUser({
      username: 'charlie',
      password: 'Password1!',
      displayName: 'Charlie',
      role: 'employee',
      enterpriseId: entB.id
    });

    const now = new Date().toISOString();
    repo.insertEvent({
      event_uid: 'evt-fts-1',
      agent_type: 'claude-code',
      hook_event: 'Stop',
      session_id: 'sess-fts-1',
      timestamp: now,
      enterprise_id: entA.id,
      department_id: deptEng.id,
      department: 'Engineering',
      employee_id: 'alice',
      employee_name: 'Alice',
      project_key: 'acme/checkout',
      project_name: 'Checkout',
      model: 'claude-sonnet-4',
      prompt: '修复支付网关超时报错 ERR_GATEWAY_TIMEOUT 并增加重试退避',
      response_summary: '已为支付网关增加指数退避重试机制',
      work_summary: '解决支付网关 ERR_GATEWAY_TIMEOUT 超时故障',
      files_touched: ['src/payment/gateway.ts']
    });

    const alice = await loginAs(instance.url, 'alice', 'Password1!');
    const bob = await loginAs(instance.url, 'bob', 'Password1!');
    const charlie = await loginAs(instance.url, 'charlie', 'Password1!');

    // 1. Trigram FTS5 search (>= 3 chars CJK and English)
    const ftsEn = await apiJson(instance.url, '/api/v1/events/search?q=ERR_GATEWAY_TIMEOUT&days=30', {
      cookie: alice.cookie
    });
    assert.equal(ftsEn.status, 200);
    assert.equal(ftsEn.body.search_engine, 'fts5');
    assert.equal(ftsEn.body.total, 1);
    assert.ok(ftsEn.body.events[0].snippet.includes('ERR_GATEWAY_TIMEOUT'));

    const ftsZh = await apiJson(instance.url, `/api/v1/events/search?q=${encodeURIComponent('支付网关')}&days=30`, {
      cookie: alice.cookie
    });
    assert.equal(ftsZh.status, 200);
    assert.equal(ftsZh.body.search_engine, 'fts5');
    assert.equal(ftsZh.body.total, 1);

    // 2. Short 2-char term gracefully falls back to LIKE
    const likeShort = await apiJson(instance.url, `/api/v1/events/search?q=${encodeURIComponent('支付')}&days=30`, {
      cookie: alice.cookie
    });
    assert.equal(likeShort.status, 200);
    assert.equal(likeShort.body.search_engine, 'like');
    assert.equal(likeShort.body.total, 1);

    // 3. Create enterprise knowledge note + department-scoped knowledge note
    const createEnt = await apiJson(instance.url, '/api/v1/knowledge', {
      method: 'POST',
      cookie: alice.cookie,
      body: {
        title: '支付网关重试 ADR 决策',
        category: 'decision',
        project_key: 'acme/checkout',
        project_name: 'Checkout',
        tags: ['payment', 'retry'],
        content: '统一使用指数退避重试，最大 3 次，避免雪崩。',
        source_session_id: 'sess-fts-1',
        is_pinned: true
      }
    });
    assert.equal(createEnt.status, 201);
    const noteId = createEnt.body.note.id;

    const createDept = await apiJson(instance.url, '/api/v1/knowledge', {
      method: 'POST',
      cookie: alice.cookie,
      body: {
        title: 'Engineering 内部密钥轮换 SOP',
        category: 'sop',
        visibility: 'department',
        content: '仅 Engineering 部门可见的轮换步骤。'
      }
    });
    assert.equal(createDept.status, 201);
    const deptNoteId = createDept.body.note.id;

    // Bob (other dept in same enterprise) sees enterprise note, NOT Engineering department note
    const bobList = await apiJson(instance.url, '/api/v1/knowledge', { cookie: bob.cookie });
    assert.equal(bobList.status, 200);
    assert.equal(bobList.body.items.length, 1);
    assert.equal(bobList.body.items[0].id, noteId);

    const bobDenied = await apiJson(instance.url, `/api/v1/knowledge/${deptNoteId}`, { cookie: bob.cookie });
    assert.equal(bobDenied.status, 403);

    // Charlie (other tenant) sees 0 notes
    const charlieList = await apiJson(instance.url, '/api/v1/knowledge', { cookie: charlie.cookie });
    assert.equal(charlieList.status, 200);
    assert.equal(charlieList.body.items.length, 0);

    // 4. Unified global search returns both knowledge + events
    const unified = await apiJson(
      instance.url,
      `/api/v1/search?q=${encodeURIComponent('支付网关')}&types=knowledge,events,shares&days=30`,
      { cookie: alice.cookie }
    );
    assert.equal(unified.status, 200);
    assert.equal(unified.body.search_engine, 'fts5');
    assert.equal(unified.body.knowledge.total, 1);
    assert.equal(unified.body.events.total, 1);

    // 5. MCP tools: global_search, search_team_knowledge, save_knowledge_note
    const mcpSave = await mcpCall(instance.url, alice.pat, 1, 'save_knowledge_note', {
      title: 'SQLite FTS5 索引排查指南',
      category: 'troubleshooting',
      tags: ['sqlite', 'fts5'],
      content: 'trigram tokenizer 适用于 >=3 字符的子串检索。'
    });
    assert.equal(mcpSave.isError, false);
    assert.ok(mcpSave.data.id.startsWith('kn_'));

    const mcpKn = await mcpCall(instance.url, alice.pat, 2, 'search_team_knowledge', {
      query: 'trigram'
    });
    assert.equal(mcpKn.isError, false);
    assert.equal(mcpKn.data.total, 1);

    const mcpGlobal = await mcpCall(instance.url, alice.pat, 3, 'global_search', {
      query: '支付网关',
      types: 'knowledge,events'
    });
    assert.equal(mcpGlobal.isError, false);
    assert.equal(mcpGlobal.data.knowledge.total, 1);
    assert.equal(mcpGlobal.data.events.total, 1);

    // 6. Update & archive
    const patched = await apiJson(instance.url, `/api/v1/knowledge/${noteId}`, {
      method: 'PATCH',
      cookie: alice.cookie,
      body: { summary: '已更新摘要', is_pinned: false }
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.note.summary, '已更新摘要');
    assert.equal(patched.body.note.is_pinned, false);

    const archived = await apiJson(instance.url, `/api/v1/knowledge/${noteId}`, {
      method: 'DELETE',
      cookie: alice.cookie
    });
    assert.equal(archived.status, 200);
    assert.equal(archived.body.archived, true);

    const afterArchive = await apiJson(instance.url, '/api/v1/knowledge?status=active', { cookie: alice.cookie });
    assert.equal(afterArchive.body.items.some((n) => n.id === noteId), false);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
