import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { DEMO_BOT_USERNAME, DEMO_SANDBOX_DEPT_ID, DEMO_SANDBOX_ENTERPRISE_ID } from '../src/db.js';
import { startServer } from '../src/server.js';

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function postJson(url, body = {}, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers
    },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    body: text ? JSON.parse(text) : null
  };
}

test('DEMO_SANDBOX_ENABLED defaults to false, upgradeSourceUrl defaults to flow.joyangs.cn, and POST /api/auth/demo is rejected', async () => {
  const cfg = loadConfig({});
  assert.equal(cfg.demoSandboxEnabled, false);
  assert.equal(cfg.upgradeSourceUrl, 'https://flow.joyangs.cn');

  const dir = createTempDir('mr-demo-off-');
  const dbPath = path.join(dir, 'demo-off.db');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    authEnabled: true,
    adminUsername: 'admin',
    adminPassword: 'AdminPassword123!'
  });

  try {
    const healthRes = await fetch(`${instance.url}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.demo_sandbox_enabled, false);

    const meRes = await fetch(`${instance.url}/api/auth/me`);
    assert.equal(meRes.status, 200);
    const me = await meRes.json();
    assert.equal(me.demo_sandbox_enabled, false);

    const demoRes = await postJson(`${instance.url}/api/auth/demo`, {});
    assert.equal(demoRes.status, 403);

    assert.equal(instance.repo.getEnterpriseById(DEMO_SANDBOX_ENTERPRISE_ID), null);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DEMO_SANDBOX_ENABLED=true provisions isolated demo accounts, seeds sessions/handoffs, enforces strict isolation, rate-limits, and prunes expired accounts', async () => {
  const dir = createTempDir('mr-demo-on-');
  const dbPath = path.join(dir, 'demo-on.db');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    authEnabled: true,
    adminUsername: 'admin',
    adminPassword: 'AdminPassword123!',
    demoSandboxEnabled: true,
    demoSandboxTtlDays: 7,
    demoSandboxMaxUsers: 500
  });

  try {
    // Seed a private enterprise ("高铁管家") that demo visitors must NEVER access.
    const prodEnt = instance.repo.createEnterprise({
      id: 'ent-future-ai',
      slug: 'future-ai',
      name: '未来智能科技'
    });
    const prodDept = instance.repo.createDepartment({
      enterprise_id: prodEnt.id,
      name: '高铁管家'
    });
    instance.repo.createOrgUser({
      username: 'prod_member',
      password: 'ProdPassword1!',
      display_name: '高铁成员',
      role: 'employee',
      enterprise_id: prodEnt.id,
      department_id: prodDept.id,
      employee_id: 'prod-001'
    });
    instance.repo.ingestEvents(
      [
        {
          event_uid: 'prod-evt-1',
          agent_type: 'claude-code',
          hook_event: 'turn_complete',
          session_id: 'prod-sess-1',
          turn_id: '1',
          timestamp: new Date().toISOString(),
          enterprise_id: prodEnt.id,
          department_id: prodDept.id,
          department: '高铁管家',
          employee_id: 'prod-001',
          employee_name: '高铁成员',
          project_key: 'internal/rail-core',
          project_name: '高铁核心服务',
          work_summary: 'Internal production task'
        }
      ],
      { enterpriseId: prodEnt.id }
    );

    const health = await (await fetch(`${instance.url}/api/health`)).json();
    assert.equal(health.demo_sandbox_enabled, true);

    const meAnon = await (await fetch(`${instance.url}/api/auth/me`)).json();
    assert.equal(meAnon.demo_sandbox_enabled, true);

    // 1. Provision Demo User A
    const demoARes = await postJson(
      `${instance.url}/api/auth/demo`,
      {},
      { 'X-Forwarded-For': '203.0.113.10', 'Accept-Language': 'en-US' }
    );
    assert.equal(demoARes.status, 201);
    assert.equal(demoARes.body.ok, true);
    assert.equal(demoARes.body.seeded_events, 3);
    assert.ok(demoARes.body.sample_share_id);
    assert.ok(demoARes.body.credentials.username.startsWith('demo_'));
    assert.ok(demoARes.body.credentials.password.startsWith('Demo-'));
    assert.equal(demoARes.body.user.enterprise_id, DEMO_SANDBOX_ENTERPRISE_ID);
    assert.equal(demoARes.body.user.role, 'employee');

    const cookieA = demoARes.headers.get('set-cookie').split(';')[0];
    assert.ok(cookieA.includes('mr_session='));

    // Demo User A sees only their own 3 seeded events
    const overviewA = await (
      await fetch(`${instance.url}/api/v1/dashboard/overview?days=7`, {
        headers: { Cookie: cookieA }
      })
    ).json();
    assert.equal(overviewA.summary.total_events, 3);

    // Demo User A receives the welcome handoff from demo_bot in incoming shares
    const sharesA = await (
      await fetch(`${instance.url}/api/v1/shares?box=inbox`, {
        headers: { Cookie: cookieA }
      })
    ).json();
    assert.equal(sharesA.shares.length, 1);
    assert.equal(sharesA.shares[0].id, demoARes.body.sample_share_id);

    // Demo User A can log in again using returned credentials
    const reloginRes = await postJson(`${instance.url}/api/auth/login`, {
      username: demoARes.body.credentials.username,
      password: demoARes.body.credentials.password
    });
    assert.equal(reloginRes.status, 200);

    // Demo User A can rotate a personal PAT and call /mcp (scoped strictly to User A)
    const patRes = await postJson(
      `${instance.url}/api/auth/token/rotate`,
      {},
      { Cookie: cookieA }
    );
    assert.equal(patRes.status, 200);
    assert.ok(patRes.body.token.startsWith('mr_pat_'));

    const mcpA = await postJson(
      `${instance.url}/mcp`,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_team_overview', arguments: { days: 7 } }
      },
      { Authorization: `Bearer ${patRes.body.token}` }
    );
    assert.equal(mcpA.status, 200);
    assert.equal(mcpA.body.result.structuredContent.summary.total_events, 3);

    // Demo User A cannot query production enterprise via /api/v1/enterprises or org tree
    const entListA = await (
      await fetch(`${instance.url}/api/v1/enterprises`, { headers: { Cookie: cookieA } })
    ).json();
    assert.deepEqual(
      entListA.enterprises.map((e) => e.id),
      [DEMO_SANDBOX_ENTERPRISE_ID]
    );

    const prodTreeAttempt = await (
      await fetch(`${instance.url}/api/v1/org/tree?enterprise_id=ent-future-ai`, {
        headers: { Cookie: cookieA }
      })
    ).json();
    assert.equal(prodTreeAttempt.enterprise.id, DEMO_SANDBOX_ENTERPRISE_ID);

    // 2. Provision Demo User B from a different IP
    const demoBRes = await postJson(
      `${instance.url}/api/auth/demo`,
      {},
      { 'X-Forwarded-For': '203.0.113.11' }
    );
    assert.equal(demoBRes.status, 201);
    const cookieB = demoBRes.headers.get('set-cookie').split(';')[0];

    // Demo User B's colleagues list only shows User B + demo_bot (never Demo User A) and no departments
    const colleaguesB = await (
      await fetch(`${instance.url}/api/v1/shares/colleagues`, {
        headers: { Cookie: cookieB }
      })
    ).json();
    assert.equal(colleaguesB.departments.length, 0);
    const colleagueUsernames = colleaguesB.users.map((u) => u.username);
    assert.ok(colleagueUsernames.includes(demoBRes.body.credentials.username));
    assert.ok(colleagueUsernames.includes(DEMO_BOT_USERNAME));
    assert.equal(colleagueUsernames.includes(demoARes.body.credentials.username), false);

    // Demo User B's sessions list contains only User B's sessions
    const sessionsB = await (
      await fetch(`${instance.url}/api/v1/sessions?days=7`, {
        headers: { Cookie: cookieB }
      })
    ).json();
    assert.ok(sessionsB.sessions.length >= 2);
    const userBSessionId = sessionsB.sessions[0].session_id;
    assert.equal(
      sessionsB.sessions.some((s) => s.session_id.includes(demoARes.body.credentials.username.slice(5))),
      false
    );

    // Demo User B cannot share a session to Demo User A or to the demo department (403)
    const shareToARes = await postJson(
      `${instance.url}/api/v1/shares`,
      {
        session_id: userBSessionId,
        user_ids: [demoARes.body.user.id]
      },
      { Cookie: cookieB }
    );
    assert.equal(shareToARes.status, 403);

    const shareToDeptRes = await postJson(
      `${instance.url}/api/v1/shares`,
      {
        session_id: userBSessionId,
        department_ids: [DEMO_SANDBOX_DEPT_ID]
      },
      { Cookie: cookieB }
    );
    assert.equal(shareToDeptRes.status, 403);

    // 3. IP Rate limit (>10 requests from same IP returns 429)
    const rateIp = '203.0.113.99';
    for (let i = 0; i < 10; i += 1) {
      const r = await postJson(`${instance.url}/api/auth/demo`, {}, { 'X-Forwarded-For': rateIp });
      assert.equal(r.status, 201);
    }
    const blockedRes = await postJson(`${instance.url}/api/auth/demo`, {}, { 'X-Forwarded-For': rateIp });
    assert.equal(blockedRes.status, 429);

    // 4. Pruning expired/excess demo users leaves demo_bot and production data untouched
    const pruneRes = instance.repo.pruneExpiredDemoUsers({ ttlDays: 0, maxUsers: 1 });
    assert.ok(pruneRes.pruned_count >= 12);

    const remainingDemoUsers = instance.repo.listOrgUsers({ enterpriseId: DEMO_SANDBOX_ENTERPRISE_ID });
    assert.deepEqual(
      remainingDemoUsers.map((u) => u.username),
      [DEMO_BOT_USERNAME]
    );
    assert.equal(instance.repo.getEventCount(), 1); // Only prod-evt-1 remains
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
