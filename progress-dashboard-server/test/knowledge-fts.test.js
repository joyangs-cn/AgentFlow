import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
    const deptEng = repo.createDepartment({ enterprise_id: entA.id, name: 'Engineering' });
    const deptOps = repo.createDepartment({ enterprise_id: entA.id, name: 'Operations' });

    repo.createOrgUser({
      username: 'alice',
      password: 'Password1!',
      display_name: 'Alice',
      role: 'employee',
      employee_id: 'alice',
      enterprise_id: entA.id,
      department_id: deptEng.id
    });
    repo.createOrgUser({
      username: 'eve',
      password: 'Password1!',
      display_name: 'Eve',
      role: 'employee',
      employee_id: 'eve',
      enterprise_id: entA.id,
      department_id: deptEng.id
    });
    repo.createOrgUser({
      username: 'bob',
      password: 'Password1!',
      display_name: 'Bob',
      role: 'employee',
      enterprise_id: entA.id,
      department_id: deptOps.id
    });
    repo.createOrgUser({
      username: 'charlie',
      password: 'Password1!',
      display_name: 'Charlie',
      role: 'employee',
      enterprise_id: entB.id
    });

    const now = new Date().toISOString();
    repo.ingestEvents([
      {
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
      }
    ], { enterpriseId: entA.id });

    const alice = await loginAs(instance.url, 'alice', 'Password1!');
    const eve = await loginAs(instance.url, 'eve', 'Password1!');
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

    // 7. CRITICAL ASSET ISOLATION REGRESSION:
    // Alice shares a private relay ONLY to Eve (NOT Bob in same enterprise, NOT Charlie in other tenant).
    const privShareRes = await apiJson(instance.url, '/api/v1/shares', {
      method: 'POST',
      cookie: alice.cookie,
      body: {
        session_id: 'sess-fts-1',
        title: '绝密发版口令交接',
        stage: 'dev',
        handoff_note: 'secret-token-rotation-plan-only-for-eve',
        user_ids: [eve.user.id]
      }
    });
    assert.equal(privShareRes.status, 201);
    const privShareId = privShareRes.body.share.id;

    // Eve (recipient) CAN find the relay via global search
    const eveShareSearch = await apiJson(
      instance.url,
      `/api/v1/search?q=${encodeURIComponent('绝密发版')}&types=shares`,
      { cookie: eve.cookie }
    );
    assert.equal(eveShareSearch.status, 200);
    assert.equal(eveShareSearch.body.shares.total, 1);

    // Bob (same enterprise, unrelated user) MUST NOT find Alice->Eve private relay via REST or MCP
    const bobShareSearch = await apiJson(
      instance.url,
      `/api/v1/search?q=${encodeURIComponent('绝密发版')}&types=shares`,
      { cookie: bob.cookie }
    );
    assert.equal(bobShareSearch.status, 200);
    assert.equal(bobShareSearch.body.shares.total, 0);

    const bobMcpShareSearch = await mcpCall(instance.url, bob.pat, 10, 'global_search', {
      query: '绝密发版',
      types: 'shares'
    });
    assert.equal(bobMcpShareSearch.isError, false);
    assert.equal(bobMcpShareSearch.data.shares.total, 0);

    // Charlie (other tenant) MUST NOT find Alice->Eve private relay
    const charlieShareSearch = await apiJson(
      instance.url,
      `/api/v1/search?q=${encodeURIComponent('绝密发版')}&types=shares`,
      { cookie: charlie.cookie }
    );
    assert.equal(charlieShareSearch.status, 200);
    assert.equal(charlieShareSearch.body.shares.total, 0);

    // Distilling knowledge from a private share without explicit visibility MUST default to 'share'
    const shareNoteRes = await apiJson(instance.url, '/api/v1/knowledge', {
      method: 'POST',
      cookie: alice.cookie,
      body: {
        title: '私密接力沉淀结论',
        content: '仅 Alice 与 Eve 可见的秘密沉淀',
        source_share_id: privShareId
      }
    });
    assert.equal(shareNoteRes.status, 201);
    assert.equal(shareNoteRes.body.note.visibility, 'share');
    const shareNoteId = shareNoteRes.body.note.id;

    // Eve (share recipient) CAN see it; Bob (non-recipient in same enterprise) and Charlie CANNOT
    const eveKn = await apiJson(instance.url, `/api/v1/knowledge/${shareNoteId}`, { cookie: eve.cookie });
    assert.equal(eveKn.status, 200);

    const bobKnDenied = await apiJson(instance.url, `/api/v1/knowledge/${shareNoteId}`, { cookie: bob.cookie });
    assert.equal(bobKnDenied.status, 403);
    const bobKnSearch = await apiJson(
      instance.url,
      `/api/v1/search?q=${encodeURIComponent('私密接力沉淀')}&types=knowledge`,
      { cookie: bob.cookie }
    );
    assert.equal(bobKnSearch.body.knowledge.total, 0);

    const charlieKnDenied = await apiJson(instance.url, `/api/v1/knowledge/${shareNoteId}`, { cookie: charlie.cookie });
    assert.equal(charlieKnDenied.status, 403);

    // Private knowledge note is visible ONLY to author (Alice), NOT Eve or Bob
    const privNoteRes = await apiJson(instance.url, '/api/v1/knowledge', {
      method: 'POST',
      cookie: alice.cookie,
      body: {
        title: 'Alice 个人草稿',
        content: '个人私有笔记',
        visibility: 'private'
      }
    });
    assert.equal(privNoteRes.status, 201);
    const privNoteId = privNoteRes.body.note.id;
    assert.equal((await apiJson(instance.url, `/api/v1/knowledge/${privNoteId}`, { cookie: alice.cookie })).status, 200);
    assert.equal((await apiJson(instance.url, `/api/v1/knowledge/${privNoteId}`, { cookie: eve.cookie })).status, 403);
    assert.equal((await apiJson(instance.url, `/api/v1/knowledge/${privNoteId}`, { cookie: bob.cookie })).status, 403);

    // 8. Revoking a share MUST cut off former recipient (Eve) from visibility='share' note
    //    and invalid/revoked source_share_id MUST be rejected.
    const invalidShareNote = await apiJson(instance.url, '/api/v1/knowledge', {
      method: 'POST',
      cookie: alice.cookie,
      body: { title: '幽灵分享笔记', source_share_id: 'shr_nonexistent' }
    });
    assert.equal(invalidShareNote.status, 404);

    const revokeShareRes = await apiJson(instance.url, `/api/v1/shares/${privShareId}`, {
      method: 'DELETE',
      cookie: alice.cookie
    });
    assert.equal(revokeShareRes.status, 200);

    assert.equal((await apiJson(instance.url, `/api/v1/knowledge/${shareNoteId}`, { cookie: eve.cookie })).status, 403);
    const eveRevokedSearch = await apiJson(
      instance.url,
      `/api/v1/search?q=${encodeURIComponent('私密接力沉淀')}&types=knowledge`,
      { cookie: eve.cookie }
    );
    assert.equal(eveRevokedSearch.body.knowledge.total, 0);
    const eveRevokedList = await apiJson(instance.url, '/api/v1/knowledge?status=active', { cookie: eve.cookie });
    assert.equal(eveRevokedList.body.items.some((n) => n.id === shareNoteId), false);
    // Author Alice still retains access to her own note
    assert.equal((await apiJson(instance.url, `/api/v1/knowledge/${shareNoteId}`, { cookie: alice.cookie })).status, 200);

    const revokedShareRefNote = await apiJson(instance.url, '/api/v1/knowledge', {
      method: 'POST',
      cookie: alice.cookie,
      body: { title: '引用已撤销分享', source_share_id: privShareId }
    });
    assert.equal(revokedShareRefNote.status, 400);

    // 9. Cross-employee source_session_id probe MUST NOT leak private session metadata
    const probeNote = await apiJson(instance.url, '/api/v1/knowledge', {
      method: 'POST',
      cookie: bob.cookie,
      body: {
        title: '探测测试',
        content: '尝试探测他人会话项目名',
        source_session_id: 'sess-fts-1',
        visibility: 'private'
      }
    });
    assert.equal(probeNote.status, 201);
    assert.equal(probeNote.body.note.project_key, '');
    assert.equal(probeNote.body.note.project_name, '');
    assert.equal(probeNote.body.note.source_agent_type, '');

    // 10. Department hierarchy: parent dept_admin can view/edit child dept note;
    //     child dept employee can view parent dept note.
    const deptBackend = repo.createDepartment({
      enterprise_id: entA.id,
      parent_id: deptEng.id,
      name: 'Backend'
    });
    repo.createOrgUser({
      username: 'englead',
      password: 'Password1!',
      display_name: 'EngLead',
      role: 'dept_admin',
      employee_id: 'englead',
      enterprise_id: entA.id,
      department_id: deptEng.id
    });
    repo.createOrgUser({
      username: 'subdev',
      password: 'Password1!',
      display_name: 'SubDev',
      role: 'employee',
      employee_id: 'subdev',
      enterprise_id: entA.id,
      department_id: deptBackend.id
    });
    const engLead = await loginAs(instance.url, 'englead', 'Password1!');
    const subDev = await loginAs(instance.url, 'subdev', 'Password1!');

    const parentDeptNote = await apiJson(instance.url, '/api/v1/knowledge', {
      method: 'POST',
      cookie: engLead.cookie,
      body: { title: '研发部公共规范', content: '父部门规范正文', visibility: 'department' }
    });
    assert.equal(parentDeptNote.status, 201);
    assert.equal(
      (await apiJson(instance.url, `/api/v1/knowledge/${parentDeptNote.body.note.id}`, { cookie: subDev.cookie })).status,
      200
    );
    assert.equal(
      (await apiJson(instance.url, `/api/v1/knowledge/${parentDeptNote.body.note.id}`, { cookie: bob.cookie })).status,
      403
    );

    const childDeptNote = await apiJson(instance.url, '/api/v1/knowledge', {
      method: 'POST',
      cookie: subDev.cookie,
      body: { title: '后端组值班手册', content: '子部门手册正文', visibility: 'department' }
    });
    assert.equal(childDeptNote.status, 201);
    const leadViewChild = await apiJson(instance.url, `/api/v1/knowledge/${childDeptNote.body.note.id}`, {
      cookie: engLead.cookie
    });
    assert.equal(leadViewChild.status, 200);
    assert.equal(leadViewChild.body.note.can_manage, true);
    const leadEditChild = await apiJson(instance.url, `/api/v1/knowledge/${childDeptNote.body.note.id}`, {
      method: 'PATCH',
      cookie: engLead.cookie,
      body: { summary: '研发主管已审核' }
    });
    assert.equal(leadEditChild.status, 200);
    assert.equal(leadEditChild.body.note.summary, '研发主管已审核');

    // 11. SQL LIMIT/OFFSET pagination returns accurate total and slice
    for (let i = 0; i < 4; i++) {
      const r = await apiJson(instance.url, '/api/v1/knowledge', {
        method: 'POST',
        cookie: alice.cookie,
        body: { title: `分页笔记-${i}`, content: `分页内容-${i}`, visibility: 'enterprise' }
      });
      assert.equal(r.status, 201);
    }
    const page1 = await apiJson(instance.url, '/api/v1/knowledge?limit=2&offset=0', { cookie: alice.cookie });
    const page2 = await apiJson(instance.url, '/api/v1/knowledge?limit=2&offset=2', { cookie: alice.cookie });
    assert.equal(page1.status, 200);
    assert.equal(page2.status, 200);
    assert.ok(page1.body.total >= 6);
    assert.equal(page1.body.total, page2.body.total);
    assert.equal(page1.body.items.length, 2);
    assert.equal(page2.body.items.length, 2);
    assert.notEqual(page1.body.items[0].id, page2.body.items[0].id);

    // 12. globalSearch shares bucket respects agent filter and reports exact box.total
    const shClaude = await apiJson(instance.url, '/api/v1/shares', {
      method: 'POST',
      cookie: alice.cookie,
      body: { session_id: 'sess-fts-1', title: 'AgentFilterRelay', stage: 'dev', user_ids: [eve.user.id] }
    });
    assert.equal(shClaude.status, 201);
    const shHit = await apiJson(
      instance.url,
      `/api/v1/search?q=AgentFilterRelay&types=shares&agent=claude-code`,
      { cookie: eve.cookie }
    );
    assert.equal(shHit.status, 200);
    assert.equal(shHit.body.shares.total, 1);
    const shMiss = await apiJson(
      instance.url,
      `/api/v1/search?q=AgentFilterRelay&types=shares&agent=cursor`,
      { cookie: eve.cookie }
    );
    assert.equal(shMiss.status, 200);
    assert.equal(shMiss.body.shares.total, 0);

    // 13. mcp-stdio.js remote mode supports global_search, search_team_knowledge, save_knowledge_note
    const stdioScript = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/mcp-stdio.js');
    const stdioRes = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [stdioScript], {
        env: {
          ...process.env,
          SERVER_URL: instance.url,
          ADMIN_API_KEY: alice.pat
        },
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let out = '';
      let errBuf = '';
      child.stdout.on('data', (d) => { out += d.toString('utf8'); });
      child.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, out, errBuf }));
      const requests = [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'save_knowledge_note', arguments: { title: 'STDIO远程保存测试', content: '通过mcp-stdio远程写入' } } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_team_knowledge', arguments: { query: 'STDIO远程保存' } } },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'global_search', arguments: { query: 'STDIO远程保存', types: 'knowledge' } } }
      ];
      for (const reqObj of requests) {
        child.stdin.write(`${JSON.stringify(reqObj)}\n`);
      }
      child.stdin.end();
    });
    assert.equal(stdioRes.code, 0, stdioRes.errBuf);
    const stdioLines = stdioRes.out.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(stdioLines.length, 3);
    for (const resp of stdioLines) {
      assert.equal(resp.error, undefined, `unexpected stdio error: ${JSON.stringify(resp)}`);
      assert.equal(Boolean(resp.result?.isError), false, `unexpected stdio tool error: ${JSON.stringify(resp)}`);
    }
    const savedStdioNote = JSON.parse(stdioLines[0].result.content[0].text);
    assert.equal(savedStdioNote.title, 'STDIO远程保存测试');
    const searchedStdio = JSON.parse(stdioLines[1].result.content[0].text);
    assert.equal(searchedStdio.total, 1);
    const globalStdio = JSON.parse(stdioLines[2].result.content[0].text);
    assert.equal(globalStdio.knowledge.total, 1);

    // 14. Admin mine_only toggle in globalSearch ("我的" vs "团队全部")
    repo.createOrgUser({
      username: 'orgboss',
      password: 'Password1!',
      display_name: 'OrgBoss',
      role: 'org_admin',
      employee_id: 'orgboss',
      enterprise_id: entA.id
    });
    const orgBoss = await loginAs(instance.url, 'orgboss', 'Password1!');
    const bossNoteRes = await apiJson(instance.url, '/api/v1/knowledge', {
      method: 'POST',
      cookie: orgBoss.cookie,
      body: { title: '管理员自己笔记', content: 'AgentFilterRelay', visibility: 'private' }
    });
    assert.equal(bossNoteRes.status, 201);

    // Team all (mine_only=0): org_admin sees Alice->Eve relay, Alice's event, Alice's note, AND own note
    const bossTeam = await apiJson(
      instance.url,
      `/api/v1/search?q=AgentFilterRelay&types=events,knowledge,shares&mine_only=0`,
      { cookie: orgBoss.cookie }
    );
    assert.equal(bossTeam.status, 200);
    assert.equal(bossTeam.body.shares.total, 1);
    assert.equal(bossTeam.body.knowledge.total, 1);

    const bossTeamEv = await apiJson(
      instance.url,
      `/api/v1/search?q=ERR_GATEWAY_TIMEOUT&types=events&mine_only=0`,
      { cookie: orgBoss.cookie }
    );
    assert.equal(bossTeamEv.body.events.total, 1);

    // Mine only (mine_only=1): org_admin ONLY sees own items / shares they participated in
    const bossMine = await apiJson(
      instance.url,
      `/api/v1/search?q=AgentFilterRelay&types=events,knowledge,shares&mine_only=1`,
      { cookie: orgBoss.cookie }
    );
    assert.equal(bossMine.status, 200);
    assert.equal(bossMine.body.shares.total, 0);
    assert.equal(bossMine.body.knowledge.total, 1);
    assert.equal(bossMine.body.knowledge.items[0].id, bossNoteRes.body.note.id);

    const bossMineEv = await apiJson(
      instance.url,
      `/api/v1/search?q=ERR_GATEWAY_TIMEOUT&types=events&mine_only=1`,
      { cookie: orgBoss.cookie }
    );
    assert.equal(bossMineEv.body.events.total, 0);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
