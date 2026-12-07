import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { hashPassword } from '../src/auth.js';
import { openDatabase } from '../src/db.js';
import { startServer } from '../src/server.js';
import { seedMultiTenantDemo } from '../scripts/seed-demo.js';

function setupTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-rbac-test-'));
  const publicDir = path.join(dir, 'public');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><html><body>OK</body></html>', 'utf8');
  return {
    dir,
    dbPath: path.join(dir, 'rbac.db'),
    publicDir
  };
}

async function loginAs(base, username, password = 'admin123') {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  assert.equal(res.status, 200, `Expected login 200 for ${username}`);
  const setCookie = res.headers.get('set-cookie');
  assert.ok(setCookie);
  const cookie = setCookie.split(';')[0];
  const body = await res.json();
  return { cookie, user: body.user };
}

async function postMcp(base, payload, headers = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload)
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? JSON.parse(text) : null
  };
}

test('lossless SQLite migration upgrades legacy schema and preserves historical data', () => {
  const { dir, dbPath } = setupTempEnv();
  try {
    // Create a legacy database without enterprise/department columns and with role='admin'
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE events (
        event_uid TEXT PRIMARY KEY NOT NULL,
        agent_type TEXT NOT NULL,
        hook_event TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        turn_id TEXT NOT NULL DEFAULT '',
        timestamp TEXT NOT NULL,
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
      CREATE TABLE admin_users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '管理员',
        role TEXT NOT NULL DEFAULT 'admin',
        must_change_password INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE admin_sessions (
        token_hash TEXT PRIMARY KEY NOT NULL,
        user_id INTEGER NOT NULL,
        username TEXT NOT NULL,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'admin',
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    const now = new Date().toISOString();
    legacy
      .prepare(
        `INSERT INTO admin_users (username, password_hash, display_name, role, must_change_password, created_at, updated_at)
         VALUES ('legacy_admin', ?, '旧管理员', 'admin', 0, ?, ?)`
      )
      .run(hashPassword('admin123'), now, now);
    legacy
      .prepare(
        `INSERT INTO events (event_uid, agent_type, hook_event, timestamp, employee_id, employee_name, department, project_key, project_name, model, total_tokens, created_at)
         VALUES ('legacy-evt-1', 'claude-code', 'turn_complete', ?, 'emp-legacy', '老员工', '研发部', 'legacy-app', '老应用', 'claude-sonnet-4', 1200, ?)`
      )
      .run(now, now);
    legacy.close();

    // Open with new openDatabase -> runs lossless migrations
    const repo = openDatabase(dbPath);
    try {
      const defaultEnt = repo.getEnterpriseById('ent-default');
      assert.ok(defaultEnt);
      assert.equal(defaultEnt.slug, 'default');
      assert.ok(defaultEnt.ingest_key.startsWith('mr_ing_'));

      const migratedUser = repo.authenticateAdmin('legacy_admin', 'admin123');
      assert.ok(migratedUser);
      assert.equal(migratedUser.role, 'super_admin');

      const overview = repo.getDashboardOverview({
        days: 7,
        scope: repo.resolveUserScope(migratedUser)
      });
      assert.equal(overview.summary.total_events, 1);

      const evtRow = repo.db.prepare("SELECT enterprise_id FROM events WHERE event_uid = 'legacy-evt-1'").get();
      assert.equal(evtRow.enterprise_id, 'ent-default');
    } finally {
      repo.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4-tier RBAC data isolation, cross-tenant enforcement, and org/enterprise APIs', async () => {
  const { dir, dbPath, publicDir } = setupTempEnv();
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir,
    ingestApiKey: 'global-ingest-secret',
    adminApiKey: 'global-admin-secret'
  });

  try {
    const base = instance.url;
    seedMultiTenantDemo(instance.repo);

    // Log in as all roles
    const superAdmin = await loginAs(base, 'admin');
    const gcAdmin = await loginAs(base, 'gc_admin');
    const gcRdLead = await loginAs(base, 'gc_rd_lead');
    const gcArchLead = await loginAs(base, 'gc_arch_lead');
    const zhangwei = await loginAs(base, 'zhangwei');
    const lina = await loginAs(base, 'lina');
    const sfAdmin = await loginAs(base, 'sf_admin');
    const sfAiLead = await loginAs(base, 'sf_ai_lead');

    // 1. /api/auth/me contract and permissions
    const meSuper = await (await fetch(`${base}/api/auth/me`, { headers: { Cookie: superAdmin.cookie } })).json();
    assert.equal(meSuper.user.role, 'super_admin');
    assert.equal(meSuper.user.permissions.can_manage_enterprises, true);
    assert.equal(meSuper.user.permissions.can_manage_org, true);
    assert.equal(meSuper.user.permissions.is_personal_only, false);

    const meGcAdmin = await (await fetch(`${base}/api/auth/me`, { headers: { Cookie: gcAdmin.cookie } })).json();
    assert.equal(meGcAdmin.user.role, 'org_admin');
    assert.equal(meGcAdmin.user.enterprise_id, 'ent-geekcloud');
    assert.equal(meGcAdmin.user.enterprise_slug, 'geekcloud');
    assert.equal(meGcAdmin.user.permissions.can_manage_enterprises, false);
    assert.equal(meGcAdmin.user.permissions.can_manage_org, true);

    const meRd = await (await fetch(`${base}/api/auth/me`, { headers: { Cookie: gcRdLead.cookie } })).json();
    assert.equal(meRd.user.role, 'dept_admin');
    assert.equal(meRd.user.department_name, '研发中心');
    assert.equal(meRd.user.permissions.can_manage_org, false);
    assert.equal(meRd.user.permissions.can_view_org_tree, true);

    const meZw = await (await fetch(`${base}/api/auth/me`, { headers: { Cookie: zhangwei.cookie } })).json();
    assert.equal(meZw.user.role, 'employee');
    assert.equal(meZw.user.employee_id, 'emp-001');
    assert.equal(meZw.user.permissions.is_personal_only, true);

    // 2. Overview row-level isolation across all 4 tiers
    const superAll = await (await fetch(`${base}/api/v1/dashboard/overview?days=7`, { headers: { Cookie: superAdmin.cookie } })).json();
    assert.equal(superAll.summary.total_events, 9);

    const superGc = await (
      await fetch(`${base}/api/v1/dashboard/overview?days=7&enterprise_id=ent-geekcloud`, { headers: { Cookie: superAdmin.cookie } })
    ).json();
    assert.equal(superGc.summary.total_events, 7);

    // org_admin ignores enterprise_id=ent-starfab and stays locked to ent-geekcloud
    const gcOverviewSpoof = await (
      await fetch(`${base}/api/v1/dashboard/overview?days=7&enterprise_id=ent-starfab`, { headers: { Cookie: gcAdmin.cookie } })
    ).json();
    assert.equal(gcOverviewSpoof.summary.total_events, 7);

    const sfOverview = await (
      await fetch(`${base}/api/v1/dashboard/overview?days=7`, { headers: { Cookie: sfAdmin.cookie } })
    ).json();
    assert.equal(sfOverview.summary.total_events, 2);

    // dept_admin recursive subtree: gc_rd_lead (研发中心) -> 平台架构组 (3) + 业务研发组 (2) = 5
    const rdOverview = await (
      await fetch(`${base}/api/v1/dashboard/overview?days=7`, { headers: { Cookie: gcRdLead.cookie } })
    ).json();
    assert.equal(rdOverview.summary.total_events, 5);
    assert.equal(rdOverview.summary.active_employees, 3);

    // dept_admin leaf: gc_arch_lead (平台架构组) -> 3 events (emp-001 x2 + emp-003 x1)
    const archOverview = await (
      await fetch(`${base}/api/v1/dashboard/overview?days=7`, { headers: { Cookie: gcArchLead.cookie } })
    ).json();
    assert.equal(archOverview.summary.total_events, 3);
    assert.equal(archOverview.summary.active_employees, 2);

    // sf_ai_lead sees only AI 算法部 (1 event)
    const sfAiOverview = await (
      await fetch(`${base}/api/v1/dashboard/overview?days=7`, { headers: { Cookie: sfAiLead.cookie } })
    ).json();
    assert.equal(sfAiOverview.summary.total_events, 1);

    // employee: zhangwei sees only his 2 events; lina sees only her 2 events
    const zwOverview = await (
      await fetch(`${base}/api/v1/dashboard/overview?days=7`, { headers: { Cookie: zhangwei.cookie } })
    ).json();
    assert.equal(zwOverview.summary.total_events, 2);
    assert.equal(zwOverview.summary.active_employees, 1);

    const linaOverview = await (
      await fetch(`${base}/api/v1/dashboard/overview?days=7`, { headers: { Cookie: lina.cookie } })
    ).json();
    assert.equal(linaOverview.summary.total_events, 2);

    // 3. Cross-entity project/employee/search isolation
    // gc_admin cannot access StarFab project or employee
    const gcReadSfProj = await fetch(`${base}/api/v1/projects/vision-defect-detector/timeline`, {
      headers: { Cookie: gcAdmin.cookie }
    });
    assert.equal(gcReadSfProj.status, 404);

    const gcReadSfEmp = await fetch(`${base}/api/v1/employees/emp-sf-001/activity`, {
      headers: { Cookie: gcAdmin.cookie }
    });
    assert.equal(gcReadSfEmp.status, 404);

    // gc_arch_lead cannot view lina (业务研发组)
    const archReadLina = await fetch(`${base}/api/v1/employees/emp-002/activity`, {
      headers: { Cookie: gcArchLead.cookie }
    });
    assert.equal(archReadLina.status, 404);

    // zhangwei sees order-center timeline ONLY with his own 2 events (not 陈思琪's PRD event)
    const zwOrderTimeline = await (
      await fetch(`${base}/api/v1/projects/order-center/timeline`, { headers: { Cookie: zhangwei.cookie } })
    ).json();
    assert.equal(zwOrderTimeline.events.length, 2);
    assert.ok(zwOrderTimeline.events.every((e) => e.employee_id === 'emp-001'));

    // zhangwei cannot view 王浩 (even in same department)
    const zwReadWanghao = await fetch(`${base}/api/v1/employees/emp-003/activity`, {
      headers: { Cookie: zhangwei.cookie }
    });
    assert.equal(zwReadWanghao.status, 404);

    // 4. Enterprises API & ingest_key visibility
    const entSuper = await (await fetch(`${base}/api/v1/enterprises`, { headers: { Cookie: superAdmin.cookie } })).json();
    assert.equal(entSuper.enterprises.length, 3);
    assert.ok(entSuper.enterprises.every((e) => e.ingest_key && e.ingest_key.startsWith('mr_ing_')));

    const entGc = await (await fetch(`${base}/api/v1/enterprises`, { headers: { Cookie: gcAdmin.cookie } })).json();
    assert.equal(entGc.enterprises.length, 1);
    assert.equal(entGc.enterprises[0].id, 'ent-geekcloud');
    assert.ok(entGc.enterprises[0].ingest_key.startsWith('mr_ing_'));

    const entRd = await (await fetch(`${base}/api/v1/enterprises`, { headers: { Cookie: gcRdLead.cookie } })).json();
    assert.equal(entRd.enterprises.length, 1);
    assert.equal('ingest_key' in entRd.enterprises[0], false);

    const entZw = await (await fetch(`${base}/api/v1/enterprises`, { headers: { Cookie: zhangwei.cookie } })).json();
    assert.equal(entZw.enterprises.length, 1);
    assert.equal('ingest_key' in entZw.enterprises[0], false);

    // Only super_admin can create enterprises
    for (const c of [gcAdmin.cookie, gcRdLead.cookie, zhangwei.cookie]) {
      const forbidCreateEnt = await fetch(`${base}/api/v1/enterprises`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: c },
        body: JSON.stringify({ name: 'Hacker Inc', slug: 'hacker' })
      });
      assert.equal(forbidCreateEnt.status, 403);
    }

    const createAcme = await fetch(`${base}/api/v1/enterprises`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: superAdmin.cookie },
      body: JSON.stringify({ name: 'Acme Corp', slug: 'acme' })
    });
    assert.equal(createAcme.status, 201);
    const acmeBody = await createAcme.json();
    assert.equal(acmeBody.enterprise.slug, 'acme');
    assert.ok(acmeBody.enterprise.ingest_key.startsWith('mr_ing_'));

    // Rotate ingest_key permissions
    assert.equal(
      (
        await fetch(`${base}/api/v1/enterprises/ent-starfab/rotate-ingest-key`, {
          method: 'POST',
          headers: { Cookie: gcAdmin.cookie }
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${base}/api/v1/enterprises/ent-geekcloud/rotate-ingest-key`, {
          method: 'POST',
          headers: { Cookie: gcRdLead.cookie }
        })
      ).status,
      403
    );

    const oldGcKey = entGc.enterprises[0].ingest_key;
    const rotateGcRes = await fetch(`${base}/api/v1/enterprises/ent-geekcloud/rotate-ingest-key`, {
      method: 'POST',
      headers: { Cookie: gcAdmin.cookie }
    });
    assert.equal(rotateGcRes.status, 200);
    const newGcKey = (await rotateGcRes.json()).enterprise.ingest_key;
    assert.notEqual(newGcKey, oldGcKey);

    // 5. Event ingestion attribution with mr_ing_* key & org_slug
    const rejectedOldKey = await fetch(`${base}/api/v1/events/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${oldGcKey}` },
      body: JSON.stringify({ events: [{ event_uid: 'fail-1', agent_type: 'codex', hook_event: 'stop' }] })
    });
    assert.equal(rejectedOldKey.status, 401);

    // Enterprise key overrides spoofed org_slug and works without global INGEST_API_KEY
    const sfEnt = (
      await (await fetch(`${base}/api/v1/enterprises`, { headers: { Cookie: sfAdmin.cookie } })).json()
    ).enterprises[0];
    const ingestBySfKey = await fetch(`${base}/api/v1/events/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sfEnt.ingest_key}` },
      body: JSON.stringify({
        events: [
          {
            event_uid: 'sf-key-evt-1',
            org_slug: 'geekcloud', // Should be ignored because sfEnt.ingest_key pins to ent-starfab
            agent_type: 'codex',
            hook_event: 'turn_complete',
            employee: { id: 'emp-sf-001', name: '陈明', department: 'AI 算法部' },
            project: { key: 'vision-defect-detector', name: '工业视觉质检系统' },
            model: 'gpt-5-codex',
            tokens: { input_tokens: 100, output_tokens: 50 }
          }
        ]
      })
    });
    assert.equal(ingestBySfKey.status, 200);
    const sfRow = instance.repo.db
      .prepare("SELECT enterprise_id, department_id FROM events WHERE event_uid = 'sf-key-evt-1'")
      .get();
    assert.equal(sfRow.enterprise_id, 'ent-starfab');
    assert.equal(sfRow.department_id, 'dept-sf-ai');

    // Global INGEST_API_KEY + employee lookup attributes to GeekCloud & dept-gc-arch
    const ingestByGlobal = await fetch(`${base}/api/v1/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer global-ingest-secret' },
      body: JSON.stringify({
        event_uid: 'global-emp-lookup-1',
        agent_type: 'claude-code',
        hook_event: 'turn_complete',
        employee: { id: 'emp-001', name: '张伟' },
        project: { key: 'order-center', name: '订单中心重构' },
        model: 'claude-sonnet-4-20250514',
        tokens: { input_tokens: 200, output_tokens: 100 }
      })
    });
    assert.equal(ingestByGlobal.status, 200);
    const zwIngested = instance.repo.db
      .prepare("SELECT enterprise_id, department_id, department FROM events WHERE event_uid = 'global-emp-lookup-1'")
      .get();
    assert.equal(zwIngested.enterprise_id, 'ent-geekcloud');
    assert.equal(zwIngested.department_id, 'dept-gc-arch');
    assert.equal(zwIngested.department, '平台架构组');

    // 6. Org tree scoping & department CRUD (with cycle prevention & non-empty delete guard)
    const rdTree = await (await fetch(`${base}/api/v1/org/tree`, { headers: { Cookie: gcRdLead.cookie } })).json();
    assert.equal(rdTree.tree.length, 1);
    assert.equal(rdTree.tree[0].id, 'dept-gc-rd');
    assert.equal(rdTree.tree[0].children.length, 2);

    const zwTree = await (await fetch(`${base}/api/v1/org/tree`, { headers: { Cookie: zhangwei.cookie } })).json();
    assert.equal(zwTree.tree.length, 1);
    assert.equal(zwTree.tree[0].id, 'dept-gc-root');
    assert.equal(zwTree.tree[0].children.length, 1);
    assert.equal(zwTree.tree[0].children[0].id, 'dept-gc-rd');
    assert.equal(zwTree.tree[0].children[0].children.length, 1);
    assert.equal(zwTree.tree[0].children[0].children[0].id, 'dept-gc-arch');
    assert.equal(zwTree.tree[0].children[0].children[0].members.length, 1);
    assert.equal(zwTree.tree[0].children[0].children[0].members[0].username, 'zhangwei');

    // dept_admin / employee cannot write departments
    assert.equal(
      (
        await fetch(`${base}/api/v1/org/departments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: gcRdLead.cookie },
          body: JSON.stringify({ name: '非法部门', parent_id: 'dept-gc-rd' })
        })
      ).status,
      403
    );

    // org_admin cannot mutate another enterprise's department
    assert.equal(
      (
        await fetch(`${base}/api/v1/org/departments/dept-sf-ai`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: gcAdmin.cookie },
          body: JSON.stringify({ name: '被篡改' })
        })
      ).status,
      403
    );

    // Cycle check: cannot move 研发中心 under its descendant 平台架构组
    const cycleRes = await fetch(`${base}/api/v1/org/departments/dept-gc-rd`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: gcAdmin.cookie },
      body: JSON.stringify({ parent_id: 'dept-gc-arch' })
    });
    assert.equal(cycleRes.status, 400);

    // Cannot delete non-empty department (has children or members)
    assert.equal(
      (
        await fetch(`${base}/api/v1/org/departments/dept-gc-rd`, {
          method: 'DELETE',
          headers: { Cookie: gcAdmin.cookie }
        })
      ).status,
      400
    );
    assert.equal(
      (
        await fetch(`${base}/api/v1/org/departments/dept-gc-arch`, {
          method: 'DELETE',
          headers: { Cookie: gcAdmin.cookie }
        })
      ).status,
      400
    );

    // Create & delete empty department works
    const createdDeptRes = await fetch(`${base}/api/v1/org/departments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: gcAdmin.cookie },
      body: JSON.stringify({ name: '安全应急组', code: 'SEC', parent_id: 'dept-gc-rd' })
    });
    assert.equal(createdDeptRes.status, 201);
    const secDeptId = (await createdDeptRes.json()).department.id;
    assert.equal(
      (
        await fetch(`${base}/api/v1/org/departments/${secDeptId}`, {
          method: 'DELETE',
          headers: { Cookie: gcAdmin.cookie }
        })
      ).status,
      200
    );

    // 7. Org Users CRUD & privilege escalation guards
    assert.equal(
      (await fetch(`${base}/api/v1/org/users`, { headers: { Cookie: gcRdLead.cookie } })).status,
      403
    );
    assert.equal(
      (await fetch(`${base}/api/v1/org/users`, { headers: { Cookie: zhangwei.cookie } })).status,
      403
    );
    assert.equal(
      (
        await fetch(`${base}/api/v1/org/users?enterprise_id=ent-starfab`, {
          headers: { Cookie: gcAdmin.cookie }
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${base}/api/v1/org/users`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: gcAdmin.cookie },
          body: JSON.stringify({ username: 'hack_super', password: 'password123', role: 'super_admin' })
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${base}/api/v1/org/users/${zhangwei.user.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: gcAdmin.cookie },
          body: JSON.stringify({ role: 'super_admin' })
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${base}/api/v1/org/users/${sfAdmin.user.id}`, {
          method: 'DELETE',
          headers: { Cookie: gcAdmin.cookie }
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${base}/api/v1/org/users/${gcAdmin.user.id}`, {
          method: 'DELETE',
          headers: { Cookie: gcAdmin.cookie }
        })
      ).status,
      400
    );

    const createEmpRes = await fetch(`${base}/api/v1/org/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: gcAdmin.cookie },
      body: JSON.stringify({
        username: 'wangwu',
        password: 'password123',
        display_name: '王五',
        role: 'employee',
        department_id: 'dept-gc-biz',
        employee_id: 'emp-099',
        email: 'wangwu@geekcloud.cn'
      })
    });
    assert.equal(createEmpRes.status, 201);
    const wangwuId = (await createEmpRes.json()).user.id;
    assert.equal(
      (
        await fetch(`${base}/api/v1/org/users/${wangwuId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: gcAdmin.cookie },
          body: JSON.stringify({ display_name: '王五改' })
        })
      ).status,
      200
    );
    assert.equal(
      (
        await fetch(`${base}/api/v1/org/users/${wangwuId}`, {
          method: 'DELETE',
          headers: { Cookie: gcAdmin.cookie }
        })
      ).status,
      200
    );

    // 8. MCP personal token (mr_pat_*) rotation & RBAC isolation on /mcp
    const zwTokenRes = await fetch(`${base}/api/auth/token/rotate`, {
      method: 'POST',
      headers: { Cookie: zhangwei.cookie }
    });
    assert.equal(zwTokenRes.status, 200);
    const zwTokenBody = await zwTokenRes.json();
    assert.ok(zwTokenBody.token.startsWith('mr_pat_'));
    assert.equal(zwTokenBody.mcp_http_url, `${base}/mcp`);

    const rdTokenRes = await fetch(`${base}/api/auth/token/rotate`, {
      method: 'POST',
      headers: { Cookie: gcRdLead.cookie }
    });
    const rdToken = (await rdTokenRes.json()).token;

    // zhangwei's MCP token sees only his own 3 events (2 seeded + 1 ingested above)
    const zwMcpOverview = await postMcp(
      base,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_team_overview', arguments: { days: 7 } } },
      { Authorization: `Bearer ${zwTokenBody.token}` }
    );
    assert.equal(zwMcpOverview.status, 200);
    assert.equal(zwMcpOverview.body.result.structuredContent.summary.total_events, 3);

    // zhangwei cannot query 李娜 via MCP
    const zwMcpLina = await postMcp(
      base,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_employee_activity', arguments: { employee: '李娜' } } },
      { Authorization: `Bearer ${zwTokenBody.token}` }
    );
    assert.equal(zwMcpLina.body.result.isError, true);

    // zhangwei's get_org_tree returns only his path and himself
    const zwMcpTree = await postMcp(
      base,
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_org_tree', arguments: { enterprise_id: 'ent-starfab' } } },
      { Authorization: `Bearer ${zwTokenBody.token}` }
    );
    assert.equal(zwMcpTree.body.result.structuredContent.enterprise.id, 'ent-geekcloud');
    assert.equal(zwMcpTree.body.result.structuredContent.tree[0].children[0].children[0].members.length, 1);

    // gc_rd_lead's MCP token sees 研发中心 subtree (6 events: 5 seeded + 1 ingested for emp-001)
    const rdMcpOverview = await postMcp(
      base,
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_team_overview', arguments: { days: 7 } } },
      { Authorization: `Bearer ${rdToken}` }
    );
    assert.equal(rdMcpOverview.body.result.structuredContent.summary.total_events, 6);

    // Rotating zhangwei's token invalidates the old mr_pat_ token
    const zwToken2 = (
      await (await fetch(`${base}/api/auth/token/rotate`, { method: 'POST', headers: { Cookie: zhangwei.cookie } })).json()
    ).token;
    const oldPatRes = await postMcp(
      base,
      { jsonrpc: '2.0', id: 5, method: 'tools/list' },
      { Authorization: `Bearer ${zwTokenBody.token}` }
    );
    assert.equal(oldPatRes.status, 401);

    const newPatRes = await postMcp(
      base,
      { jsonrpc: '2.0', id: 6, method: 'tools/list' },
      { Authorization: `Bearer ${zwToken2}` }
    );
    assert.equal(newPatRes.status, 200);
    assert.equal(newPatRes.body.result.tools.length, 13);

    // Super admin via ADMIN_API_KEY sees all 11 events (9 seeded + 2 ingested)
    const adminMcpOverview = await postMcp(
      base,
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_team_overview', arguments: { days: 7 } } },
      { Authorization: 'Bearer global-admin-secret' }
    );
    assert.equal(adminMcpOverview.body.result.structuredContent.summary.total_events, 11);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
