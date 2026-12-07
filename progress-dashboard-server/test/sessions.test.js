import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(SERVER_ROOT, 'public');

async function loginAs(baseUrl, username, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  assert.equal(res.status, 200, `Login failed for ${username}`);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const loginBody = await res.json();
  const patRes = await fetch(`${baseUrl}/api/auth/token/rotate`, {
    method: 'POST',
    headers: { Cookie: cookie }
  });
  assert.equal(patRes.status, 200);
  const patBody = await patRes.json();
  return { cookie, pat: patBody.token, user: loginBody.user };
}

async function apiJson(
  baseUrl,
  pathStr,
  { method = 'GET', cookie = '', token = '', body = undefined } = {}
) {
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

function setupTestDataset(repo) {
  const entA = repo.createEnterprise({ name: '极客云', slug: 'geekcloud' });
  const entB = repo.createEnterprise({ name: '外部公司B', slug: 'ext-corp' });

  const deptRd = repo.createDepartment({ enterprise_id: entA.id, name: '研发中心', code: 'RD' });
  const deptFe = repo.createDepartment({
    enterprise_id: entA.id,
    parent_id: deptRd.id,
    name: '前端组',
    code: 'FE'
  });
  const deptQa = repo.createDepartment({ enterprise_id: entA.id, name: '测试部', code: 'QA' });
  const deptB = repo.createDepartment({ enterprise_id: entB.id, name: 'B研发', code: 'BRD' });

  repo.createOrgUser({
    username: 'org_admin_a',
    password: 'Password1!',
    display_name: 'A企业管理员',
    role: 'org_admin',
    enterprise_id: entA.id,
    employee_id: 'emp-admin-a',
    email: 'admin-a@geekcloud.test'
  });
  repo.createOrgUser({
    username: 'dept_rd',
    password: 'Password1!',
    display_name: '研发总监',
    role: 'dept_admin',
    enterprise_id: entA.id,
    department_id: deptRd.id,
    employee_id: 'emp-rd-lead',
    email: 'rd-lead@geekcloud.test'
  });
  repo.createOrgUser({
    username: 'fe_alice',
    password: 'Password1!',
    display_name: '爱丽丝',
    role: 'employee',
    enterprise_id: entA.id,
    department_id: deptFe.id,
    employee_id: 'emp-alice',
    email: 'alice@geekcloud.test'
  });
  repo.createOrgUser({
    username: 'qa_bob',
    password: 'Password1!',
    display_name: '鲍勃',
    role: 'employee',
    enterprise_id: entA.id,
    department_id: deptQa.id,
    employee_id: 'emp-bob',
    email: 'bob@geekcloud.test'
  });
  repo.createOrgUser({
    username: 'org_admin_b',
    password: 'Password1!',
    display_name: 'B企业管理员',
    role: 'org_admin',
    enterprise_id: entB.id,
    employee_id: 'emp-admin-b',
    email: 'admin-b@ext.test'
  });
  repo.createOrgUser({
    username: 'ext_carol',
    password: 'Password1!',
    display_name: '卡罗尔',
    role: 'employee',
    enterprise_id: entB.id,
    department_id: deptB.id,
    employee_id: 'emp-carol',
    email: 'carol@ext.test'
  });

  repo.setProjectAlias({
    enterpriseId: entA.id,
    projectKey: 'order-web',
    displayName: '订单中心前端',
    updatedBy: 'org_admin_a'
  });

  const now = Date.now();
  repo.ingestEvents([
    // Alice root session + subagent event
    {
      event_uid: 's-alice-1',
      agent_type: 'claude-code',
      session_id: 'sess-alice-main',
      timestamp: new Date(now - 3600_000).toISOString(),
      enterprise_id: entA.id,
      department_id: deptFe.id,
      employee_id: 'emp-alice',
      employee_name: '爱丽丝',
      department: '前端组',
      project_key: 'order-web',
      project_name: 'order-web',
      workspace_path: '/Users/alice/order-web',
      git_repo: 'github.com/geek/order-web',
      git_branch: 'feat/checkout',
      model: 'claude-sonnet-4-5',
      prompt: '重构订单结算页状态管理',
      response_summary: '完成 Redux 到 Zustand 迁移',
      work_summary: '重构订单结算页状态管理',
      input_tokens: 1200,
      output_tokens: 600,
      total_tokens: 1800,
      files_touched: ['src/store/cart.ts', 'src/pages/Checkout.tsx'],
      raw_meta: { conversation_title: '结算页状态管理重构' }
    },
    {
      event_uid: 's-alice-sub-1',
      agent_type: 'codex',
      session_id: 'sess-alice-subagent',
      timestamp: new Date(now - 3000_000).toISOString(),
      enterprise_id: entA.id,
      department_id: deptFe.id,
      employee_id: 'emp-alice',
      employee_name: '爱丽丝',
      department: '前端组',
      project_key: 'order-web',
      project_name: 'order-web',
      workspace_path: '/Users/alice/order-web',
      git_repo: 'github.com/geek/order-web',
      git_branch: 'feat/checkout',
      model: 'gpt-5-codex',
      prompt: '补充 Checkout 单测',
      response_summary: '新增 5 条单元测试',
      work_summary: '补充 Checkout 单测',
      input_tokens: 400,
      output_tokens: 300,
      total_tokens: 700,
      files_touched: ['src/pages/Checkout.test.tsx', 'src/pages/Checkout.tsx'],
      raw_meta: { parent_conversation_id: 'sess-alice-main' }
    },
    // Alice second session
    {
      event_uid: 's-alice-2',
      agent_type: 'cursor',
      session_id: 'sess-alice-second',
      timestamp: new Date(now - 1800_000).toISOString(),
      enterprise_id: entA.id,
      department_id: deptFe.id,
      employee_id: 'emp-alice',
      employee_name: '爱丽丝',
      department: '前端组',
      project_key: 'billing-ui',
      project_name: '账单系统',
      workspace_path: '/Users/alice/billing-ui',
      model: 'claude-3-7-sonnet',
      prompt: '修复发票导出 PDF 中文乱码',
      work_summary: '修复发票导出 PDF 中文乱码',
      input_tokens: 500,
      output_tokens: 200,
      total_tokens: 700,
      files_touched: ['src/pdf/fontLoader.ts']
    },
    // Bob session (QA dept)
    {
      event_uid: 's-bob-1',
      agent_type: 'antigravity',
      session_id: 'sess-bob-qa',
      timestamp: new Date(now - 1200_000).toISOString(),
      enterprise_id: entA.id,
      department_id: deptQa.id,
      employee_id: 'emp-bob',
      employee_name: '鲍勃',
      department: '测试部',
      project_key: 'order-web',
      project_name: 'order-web',
      model: 'gemini-2.5-pro',
      prompt: '编写结算页 Playwright E2E 用例',
      work_summary: '编写结算页 Playwright E2E 用例',
      input_tokens: 900,
      output_tokens: 450,
      total_tokens: 1350,
      files_touched: ['e2e/checkout.spec.ts']
    },
    // Carol session (Ent B)
    {
      event_uid: 's-carol-1',
      agent_type: 'workbuddy',
      session_id: 'sess-carol-ext',
      timestamp: new Date(now - 900_000).toISOString(),
      enterprise_id: entB.id,
      department_id: deptB.id,
      employee_id: 'emp-carol',
      employee_name: '卡罗尔',
      department: 'B研发',
      project_key: 'secret-b',
      project_name: 'B机密项目',
      model: 'gpt-4o',
      prompt: 'B公司内部架构评审',
      work_summary: 'B公司内部架构评审',
      input_tokens: 600,
      output_tokens: 300,
      total_tokens: 900
    }
  ]);

  return { entA, entB, deptRd, deptFe, deptQa, deptB };
}

test('Remote sessions API: list, detail, filtering, subagent folding, and RBAC/mr_pat_ isolation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-sessions-api-'));
  const dbPath = path.join(dir, 'test.db');
  const downloadsDir = path.join(dir, 'downloads');
  fs.mkdirSync(downloadsDir, { recursive: true });
  fs.writeFileSync(path.join(downloadsDir, 'AgentReporter-macos.dmg'), Buffer.from('mac-dmg'));
  fs.writeFileSync(path.join(downloadsDir, 'AgentReporter-windows-amd64.exe'), Buffer.from('win-gui'));
  fs.writeFileSync(path.join(downloadsDir, 'agent-reporter-linux-amd64'), Buffer.from('linux-cli'));

  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir: PUBLIC_DIR,
    downloadsDir,
    authEnabled: true,
    adminUsername: 'super',
    adminPassword: 'SuperPassword1!',
    adminApiKey: 'test-super-api-key'
  });

  try {
    const { entA } = setupTestDataset(instance.repo);

    // Verify restricted 3-platform DOWNLOAD_PLATFORMS entries in /downloads/manifest.json
    const manifestRes = await apiJson(instance.url, '/downloads/manifest.json');
    assert.equal(manifestRes.status, 200);
    assert.equal(manifestRes.body.version, '0.2.11');
    assert.deepEqual(Object.keys(manifestRes.body.binaries).sort(), [
      'linux-amd64',
      'macos-dmg',
      'windows-amd64'
    ]);
    assert.equal(manifestRes.body.binaries['macos-dmg']?.filename, 'AgentReporter-macos.dmg');
    assert.equal(
      manifestRes.body.binaries['windows-amd64']?.filename,
      'AgentReporter-windows-amd64.exe'
    );
    assert.equal(manifestRes.body.binaries['linux-amd64']?.filename, 'agent-reporter-linux-amd64');

    // Unauthenticated /api/v1/sessions must fail with 401
    const unauth = await apiJson(instance.url, '/api/v1/sessions');
    assert.equal(unauth.status, 401);

    const alice = await loginAs(instance.url, 'fe_alice', 'Password1!');
    const bob = await loginAs(instance.url, 'qa_bob', 'Password1!');
    const rdLead = await loginAs(instance.url, 'dept_rd', 'Password1!');
    const adminA = await loginAs(instance.url, 'org_admin_a', 'Password1!');
    const adminB = await loginAs(instance.url, 'org_admin_b', 'Password1!');

    // Employee Alice via mr_pat_ sees ONLY her 2 sessions (subagent folded into sess-alice-main)
    const aliceList = await apiJson(instance.url, '/api/v1/sessions', { token: alice.pat });
    assert.equal(aliceList.status, 200);
    assert.equal(aliceList.body.total, 2);
    const mainSess = aliceList.body.sessions.find((s) => s.session_id === 'sess-alice-main');
    assert.ok(mainSess, 'Subagent should fold into sess-alice-main');
    assert.equal(mainSess.total_events, 2);
    assert.equal(mainSess.input_tokens, 1600);
    assert.equal(mainSess.output_tokens, 900);
    assert.equal(mainSess.total_tokens, 2500);
    assert.ok(mainSess.estimated_cost_usd > 0);
    assert.deepEqual(mainSess.agents_used, ['claude-code', 'codex']);
    assert.equal(mainSess.project_name, '订单中心前端');
    assert.equal(mainSess.title, '结算页状态管理重构');
    assert.equal(mainSess.active_share_count, 0);
    assert.equal(mainSess.active_link_count, 0);

    // Filter by agent, project, q
    const byAgent = await apiJson(instance.url, '/api/v1/sessions?agent=codex', { token: alice.pat });
    assert.equal(byAgent.status, 200);
    assert.equal(byAgent.body.total, 1);
    assert.equal(byAgent.body.sessions[0].session_id, 'sess-alice-main');

    const byProject = await apiJson(instance.url, '/api/v1/sessions?project=billing', { cookie: alice.cookie });
    assert.equal(byProject.status, 200);
    assert.equal(byProject.body.total, 1);
    assert.equal(byProject.body.sessions[0].session_id, 'sess-alice-second');

    const byQ = await apiJson(instance.url, '/api/v1/sessions?q=乱码', { token: alice.pat });
    assert.equal(byQ.status, 200);
    assert.equal(byQ.body.total, 1);
    assert.equal(byQ.body.sessions[0].session_id, 'sess-alice-second');

    // Date range filter (start_date & end_date)
    const todayYmd = new Date().toISOString().slice(0, 10);
    const byRange = await apiJson(
      instance.url,
      `/api/v1/sessions?start_date=${todayYmd}&end_date=${todayYmd}&tz_offset=0`,
      { token: alice.pat }
    );
    assert.equal(byRange.status, 200);
    assert.equal(byRange.body.start_date, todayYmd);
    assert.equal(byRange.body.end_date, todayYmd);

    // Dept admin (RD) sees Alice's subtree sessions, NOT Bob's (QA) or Carol's (Ent B)
    const rdList = await apiJson(instance.url, '/api/v1/sessions', { cookie: rdLead.cookie });
    assert.equal(rdList.status, 200);
    assert.equal(rdList.body.total, 2);

    // Org admin A sees all 3 Ent A sessions (Alice 2 + Bob 1), NOT Carol's
    const orgAList = await apiJson(instance.url, '/api/v1/sessions', { cookie: adminA.cookie });
    assert.equal(orgAList.status, 200);
    assert.equal(orgAList.body.total, 3);
    assert.ok(orgAList.body.sessions.every((s) => s.enterprise_id === entA.id));

    // Org admin B sees only Carol's session
    const orgBList = await apiJson(instance.url, '/api/v1/sessions', { token: adminB.pat });
    assert.equal(orgBList.status, 200);
    assert.equal(orgBList.body.total, 1);
    assert.equal(orgBList.body.sessions[0].session_id, 'sess-carol-ext');

    // Super admin via ADMIN_API_KEY sees all 4 sessions
    const superList = await apiJson(instance.url, '/api/v1/sessions', { token: 'test-super-api-key' });
    assert.equal(superList.status, 200);
    assert.equal(superList.body.total, 4);

    // Session detail with subagent folding & summary + files_touched over all raw rows
    const detailRes = await apiJson(instance.url, '/api/v1/sessions/sess-alice-main', { token: alice.pat });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.total_events, 1);
    assert.equal(detailRes.body.raw_event_count, 2);
    assert.equal(detailRes.body.events.length, 1);
    assert.equal(detailRes.body.session.total_events, 2);
    assert.equal(detailRes.body.session.turn_count, 1);
    assert.equal(detailRes.body.subagent_summaries.length, 1);
    assert.equal(detailRes.body.subagent_summaries[0].subagent_key, 'sess-alice-subagent');
    assert.equal(detailRes.body.session.project_name, '订单中心前端');
    assert.equal(detailRes.body.files_touched[0].path, 'src/pages/Checkout.tsx');
    assert.equal(detailRes.body.files_touched[0].touch_count, 2);

    // Bob cannot view Alice's session detail (404)
    const bobReadAlice = await apiJson(instance.url, '/api/v1/sessions/sess-alice-main', { token: bob.pat });
    assert.equal(bobReadAlice.status, 404);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Public share links: create, list, RBAC, revoke, public viewer, expiry, and view_count', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-share-links-'));
  const dbPath = path.join(dir, 'test.db');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir: PUBLIC_DIR,
    authEnabled: true,
    adminUsername: 'super',
    adminPassword: 'SuperPassword1!'
  });

  try {
    setupTestDataset(instance.repo);

    const alice = await loginAs(instance.url, 'fe_alice', 'Password1!');
    const bob = await loginAs(instance.url, 'qa_bob', 'Password1!');
    const rdLead = await loginAs(instance.url, 'dept_rd', 'Password1!');
    const adminA = await loginAs(instance.url, 'org_admin_a', 'Password1!');
    const adminB = await loginAs(instance.url, 'org_admin_b', 'Password1!');

    // Bob cannot create share link for Alice's session
    const bobCreateForAlice = await apiJson(instance.url, '/api/v1/shares/links', {
      method: 'POST',
      token: bob.pat,
      body: { session_id: 'sess-alice-main', title: '越权外链' }
    });
    assert.equal(bobCreateForAlice.status, 404);

    // Alice creates a timed share link (168h) via mr_pat_
    const createTimed = await apiJson(instance.url, '/api/v1/shares/links', {
      method: 'POST',
      token: alice.pat,
      body: {
        session_id: 'sess-alice-main',
        title: '结算页重构分享',
        note: '供外部顾问评审状态管理方案',
        expires_in_hours: 168
      }
    });
    assert.equal(createTimed.status, 201);
    const link1 = createTimed.body.link;
    assert.match(link1.id, /^slk_[a-f0-9]{16}$/);
    assert.ok(link1.token.length >= 20);
    assert.equal(link1.share_url, `${instance.url}/?public_share=${encodeURIComponent(link1.token)}`);
    assert.ok(link1.expires_at, 'expires_at should be set for positive hours');
    assert.equal(link1.status, 'active');

    // Alice creates a never-expiring share link (expires_in_hours: 0)
    const createPermanent = await apiJson(instance.url, '/api/v1/shares/links', {
      method: 'POST',
      cookie: alice.cookie,
      body: {
        session_id: 'sess-alice-main',
        title: '永久技术归档',
        expires_in_hours: 0
      }
    });
    assert.equal(createPermanent.status, 201);
    const linkPerm = createPermanent.body.link;
    assert.equal(linkPerm.expires_at, null);

    // Check active_link_count on listRemoteSessions & getRemoteSessionDetail
    const aliceSessions = await apiJson(instance.url, '/api/v1/sessions', { token: alice.pat });
    const mainSess = aliceSessions.body.sessions.find((s) => s.session_id === 'sess-alice-main');
    assert.equal(mainSess.active_link_count, 2);

    const aliceDetail = await apiJson(instance.url, '/api/v1/sessions/sess-alice-main', { token: alice.pat });
    assert.equal(aliceDetail.body.share_links.length, 2);

    // RBAC on listSessionShareLinks: Bob sees 0, Admin B sees 0, Alice & Admin A & RD Lead see 2
    const bobLinks = await apiJson(instance.url, '/api/v1/shares/links', { token: bob.pat });
    assert.equal(bobLinks.status, 200);
    assert.equal(bobLinks.body.total, 0);

    const adminBLinks = await apiJson(instance.url, '/api/v1/shares/links', { cookie: adminB.cookie });
    assert.equal(adminBLinks.status, 200);
    assert.equal(adminBLinks.body.total, 0);

    const adminALinks = await apiJson(instance.url, '/api/v1/shares/links?session_id=sess-alice-main', {
      cookie: adminA.cookie
    });
    assert.equal(adminALinks.status, 200);
    assert.equal(adminALinks.body.total, 2);

    // Public viewer access WITHOUT auth
    const pub1 = await apiJson(instance.url, `/api/public/shares/${encodeURIComponent(link1.token)}`);
    assert.equal(pub1.status, 200);
    assert.equal(pub1.body.link.id, link1.id);
    assert.equal(pub1.body.link.view_count, 1);
    assert.ok(pub1.body.link.last_viewed_at);
    assert.equal(pub1.body.session.session_id, 'sess-alice-main');
    assert.equal(pub1.body.events.length, 1);
    assert.equal(pub1.body.raw_event_count, 2);
    assert.equal(pub1.body.subagent_summaries.length, 1);
    assert.ok(pub1.body.files_touched.length >= 2);

    // Second view increments view_count; record_view=false does not
    const pubNoRecord = await apiJson(
      instance.url,
      `/api/public/shares/${encodeURIComponent(link1.token)}?record_view=false`
    );
    assert.equal(pubNoRecord.status, 200);
    assert.equal(pubNoRecord.body.link.view_count, 1);

    const pub2 = await apiJson(instance.url, `/api/public/shares/${encodeURIComponent(link1.token)}`);
    assert.equal(pub2.status, 200);
    assert.equal(pub2.body.link.view_count, 2);

    // Revoke permission checks:
    // - Bob (other employee) -> 403
    // - Admin B (other enterprise org_admin) -> 403
    // - RD Lead (dept_admin, non-creator) -> 403
    const bobRevoke = await apiJson(instance.url, `/api/v1/shares/links/${link1.id}`, {
      method: 'DELETE',
      token: bob.pat
    });
    assert.equal(bobRevoke.status, 403);

    const adminBRevoke = await apiJson(instance.url, `/api/v1/shares/links/${link1.id}`, {
      method: 'DELETE',
      cookie: adminB.cookie
    });
    assert.equal(adminBRevoke.status, 403);

    const rdRevoke = await apiJson(instance.url, `/api/v1/shares/links/${link1.id}`, {
      method: 'DELETE',
      cookie: rdLead.cookie
    });
    assert.equal(rdRevoke.status, 403);

    // Creator Alice revokes link1 -> 200, then public fetch -> 404
    const aliceRevoke = await apiJson(instance.url, `/api/v1/shares/links/${link1.id}`, {
      method: 'DELETE',
      token: alice.pat
    });
    assert.equal(aliceRevoke.status, 200);
    assert.equal(aliceRevoke.body.status, 'revoked');

    const pubAfterRevoke = await apiJson(instance.url, `/api/public/shares/${encodeURIComponent(link1.token)}`);
    assert.equal(pubAfterRevoke.status, 404);

    // include_revoked=true shows revoked link in list
    const withRevoked = await apiJson(instance.url, '/api/v1/shares/links?include_revoked=true', {
      token: alice.pat
    });
    assert.equal(withRevoked.body.total, 2);

    // Expired link returns 410 Gone
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    instance.repo.db
      .prepare('UPDATE session_share_links SET expires_at = ? WHERE id = ?')
      .run(pastIso, linkPerm.id);

    const pubExpired = await apiJson(instance.url, `/api/public/shares/${encodeURIComponent(linkPerm.token)}`);
    assert.equal(pubExpired.status, 410);

    // Org Admin A in same enterprise can revoke Alice's link
    const adminARevoke = await apiJson(instance.url, `/api/v1/shares/links/${linkPerm.id}`, {
      method: 'DELETE',
      cookie: adminA.cookie
    });
    assert.equal(adminARevoke.status, 200);

    // Missing token returns 404
    const pubMissing = await apiJson(instance.url, '/api/public/shares/non-existent-token-xyz');
    assert.equal(pubMissing.status, 404);

    // Verify public share UI shell, /s/:token route, and pruned v0.2.5 Web UI markers
    const indexHtml = await (await fetch(`${instance.url}/`)).text();
    assert.match(indexHtml, /id="public-share-page"/);
    assert.match(indexHtml, /id="landing-primary-download"/);
    assert.match(indexHtml, /class="desktop-client-showcase"/);
    assert.doesNotMatch(indexHtml, /id="view-shares"/);
    assert.doesNotMatch(indexHtml, /id="projects-section"/);
    assert.doesNotMatch(indexHtml, /id="mcp-modal"/);
    assert.doesNotMatch(indexHtml, /Addon|扩展与排查/);

    const shortShareRes = await fetch(`${instance.url}/s/sample-token-123`);
    assert.equal(shortShareRes.status, 200);
    const shortShareHtml = await shortShareRes.text();
    assert.match(shortShareHtml, /id="public-share-page"/);

    const appJs = await (await fetch(`${instance.url}/app.js`)).text();
    assert.match(appJs, /public_share/);
    assert.match(appJs, /landingPrimaryDownload/);
    assert.doesNotMatch(appJs, /openMcpModal|openProjectDrawer/);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Remote session delete & batch-delete: cleans subagents, auto-revokes shares & links, enforces RBAC', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-sessions-del-'));
  const dbPath = path.join(dir, 'test.db');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir: PUBLIC_DIR,
    authEnabled: true,
    adminUsername: 'super',
    adminPassword: 'SuperPassword1!'
  });

  try {
    setupTestDataset(instance.repo);

    const alice = await loginAs(instance.url, 'fe_alice', 'Password1!');
    const bob = await loginAs(instance.url, 'qa_bob', 'Password1!');
    const adminA = await loginAs(instance.url, 'org_admin_a', 'Password1!');

    // Create both an internal share AND a public share link on sess-alice-main
    const shareRes = await apiJson(instance.url, '/api/v1/shares', {
      method: 'POST',
      token: alice.pat,
      body: {
        session_id: 'sess-alice-main',
        title: '内部接力',
        stage: 'dev',
        user_ids: [bob.user.id]
      }
    });
    assert.equal(shareRes.status, 201);
    const shareId = shareRes.body.share.id;

    const linkRes = await apiJson(instance.url, '/api/v1/shares/links', {
      method: 'POST',
      token: alice.pat,
      body: { session_id: 'sess-alice-main', title: '外部审阅' }
    });
    assert.equal(linkRes.status, 201);
    const linkToken = linkRes.body.link.token;

    // Bob cannot delete Alice's session (404 out of scope)
    const bobDelAlice = await apiJson(instance.url, '/api/v1/sessions/sess-alice-main', {
      method: 'DELETE',
      token: bob.pat
    });
    assert.equal(bobDelAlice.status, 404);

    // Alice deletes sess-alice-main -> removes both main & subagent events, revokes share + link
    const delRes = await apiJson(instance.url, '/api/v1/sessions/sess-alice-main', {
      method: 'DELETE',
      token: alice.pat
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.body.ok, true);
    assert.equal(delRes.body.session_id, 'sess-alice-main');
    assert.equal(delRes.body.deleted_events, 2);
    assert.equal(delRes.body.revoked_shares, 1);
    assert.equal(delRes.body.revoked_links, 1);

    // Confirm subagent event is also deleted from DB
    const remainingSub = instance.repo.db
      .prepare('SELECT COUNT(*) AS cnt FROM events WHERE session_id IN (?, ?)')
      .get('sess-alice-main', 'sess-alice-subagent');
    assert.equal(Number(remainingSub.cnt), 0);

    // Confirm internal share & public link are now revoked / 404
    const bobReadRevokedShare = await apiJson(instance.url, `/api/v1/shares/${shareId}`, {
      token: bob.pat
    });
    assert.equal(bobReadRevokedShare.status, 404);

    const pubAfterDel = await apiJson(instance.url, `/api/public/shares/${encodeURIComponent(linkToken)}`);
    assert.equal(pubAfterDel.status, 404);

    // Even if an active link somehow remained without events, 0 events left yields 404
    const orphanToken = 'orphan-token-test-123';
    const nowIso = new Date().toISOString();
    instance.repo.db
      .prepare(
        `INSERT INTO session_share_links (
          id, token, enterprise_id, session_id, title, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`
      )
      .run('slk_orphan00000001', orphanToken, alice.user.enterprise_id, 'sess-alice-main', 'Orphan', nowIso, nowIso);

    const pubOrphan = await apiJson(instance.url, `/api/public/shares/${orphanToken}`);
    assert.equal(pubOrphan.status, 404);

    // Batch-delete validation: empty array and >200 array -> 400
    const badEmpty = await apiJson(instance.url, '/api/v1/sessions/batch-delete', {
      method: 'POST',
      token: alice.pat,
      body: { session_ids: [] }
    });
    assert.equal(badEmpty.status, 400);

    const tooMany = Array.from({ length: 201 }, (_, idx) => `sess-${idx}`);
    const badTooMany = await apiJson(instance.url, '/api/v1/sessions/batch-delete', {
      method: 'POST',
      token: alice.pat,
      body: { session_ids: tooMany }
    });
    assert.equal(badTooMany.status, 400);

    // Batch-delete mixed authorized + unauthorized (Alice deletes her second session + tries Bob's)
    const batchMixed = await apiJson(instance.url, '/api/v1/sessions/batch-delete', {
      method: 'POST',
      token: alice.pat,
      body: { session_ids: ['sess-alice-second', 'sess-bob-qa'] }
    });
    assert.equal(batchMixed.status, 200);
    assert.equal(batchMixed.body.ok, true);
    assert.equal(batchMixed.body.deleted_sessions, 1);
    assert.equal(batchMixed.body.deleted_events, 1);
    assert.equal(batchMixed.body.results.length, 2);
    assert.equal(batchMixed.body.results[0].ok, true);
    assert.equal(batchMixed.body.results[1].ok, false);

    // Bob's session still exists for Org Admin A, who can delete it
    const adminCheck = await apiJson(instance.url, '/api/v1/sessions', { cookie: adminA.cookie });
    assert.equal(adminCheck.body.total, 1);
    assert.equal(adminCheck.body.sessions[0].session_id, 'sess-bob-qa');

    const adminBatchDel = await apiJson(instance.url, '/api/v1/sessions/batch-delete', {
      method: 'POST',
      cookie: adminA.cookie,
      body: { session_ids: ['sess-bob-qa'] }
    });
    assert.equal(adminBatchDel.status, 200);
    assert.equal(adminBatchDel.body.deleted_sessions, 1);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Remote sessions API: mine_only, is_mine, viewer.is_admin, employee_id, and strict days=1 local today', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-sessions-mine-'));
  const dbPath = path.join(dir, 'test.db');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir: PUBLIC_DIR,
    authEnabled: true,
    adminUsername: 'super',
    adminPassword: 'SuperPassword1!'
  });

  try {
    const { entA, deptFe } = setupTestDataset(instance.repo);

    // Compute local UTC+8 today start and a timestamp guaranteed to be in local today vs local yesterday (23:00 +08:00 yesterday)
    const offsetMin = -480;
    const localNow = new Date(Date.now() - offsetMin * 60_000);
    const todayYmd = localNow.toISOString().slice(0, 10);
    const [yr, mo, dy] = todayYmd.split('-').map(Number);
    const localMidnightUtcMs = Date.UTC(yr, mo - 1, dy, 0, 0, 0, 0) + offsetMin * 60_000;
    const todayTs = new Date(localMidnightUtcMs + 60_000).toISOString();
    const yesterdayTs = new Date(localMidnightUtcMs - 3600_000).toISOString();

    // Seed admin's own session today + an employee session strictly from yesterday local time
    instance.repo.ingestEvents([
      {
        event_uid: 's-admin-own-today',
        agent_type: 'claude-code',
        session_id: 'sess-admin-today',
        timestamp: todayTs,
        enterprise_id: entA.id,
        department_id: deptFe.id,
        employee_id: 'emp-admin-a',
        employee_name: 'A企业管理员',
        employee_email: 'admin-a@geekcloud.test',
        department: '研发中心',
        project_key: 'admin-proj',
        project_name: '管理员项目',
        model: 'claude-sonnet-4-5',
        prompt: '管理员今日会话',
        work_summary: '管理员今日会话',
        input_tokens: 300,
        output_tokens: 150,
        total_tokens: 450
      },
      {
        event_uid: 's-alice-yesterday',
        agent_type: 'codex',
        session_id: 'sess-alice-yesterday',
        timestamp: yesterdayTs,
        enterprise_id: entA.id,
        department_id: deptFe.id,
        employee_id: 'emp-alice',
        employee_name: '爱丽丝',
        employee_email: 'alice@geekcloud.test',
        department: '前端组',
        project_key: 'order-web',
        project_name: 'order-web',
        model: 'gpt-5-codex',
        prompt: '昨日23点会话',
        work_summary: '昨日23点会话',
        input_tokens: 200,
        output_tokens: 100,
        total_tokens: 300
      }
    ]);

    const adminA = await loginAs(instance.url, 'org_admin_a', 'Password1!');
    const alice = await loginAs(instance.url, 'fe_alice', 'Password1!');

    // (a) Admin with mine_only=1 sees ONLY own session + viewer.is_admin === true
    const adminMine = await apiJson(instance.url, '/api/v1/sessions?days=30&mine_only=1', {
      token: adminA.pat
    });
    assert.equal(adminMine.status, 200);
    assert.equal(adminMine.body.viewer?.is_admin, true);
    assert.equal(adminMine.body.viewer?.role, 'org_admin');
    assert.equal(adminMine.body.viewer?.employee_id, 'emp-admin-a');
    assert.equal(adminMine.body.total, 1);
    assert.equal(adminMine.body.sessions[0].session_id, 'sess-admin-today');
    assert.equal(adminMine.body.sessions[0].is_mine, true);

    // (b) Admin with mine_only=0 returns all scoped Ent A sessions with accurate is_mine flags
    const adminAll = await apiJson(instance.url, '/api/v1/sessions?days=30&mine_only=0', {
      cookie: adminA.cookie
    });
    assert.equal(adminAll.status, 200);
    assert.equal(adminAll.body.viewer?.is_admin, true);
    assert.equal(adminAll.body.total, 5);
    const mineFlags = new Map(adminAll.body.sessions.map((s) => [s.session_id, s.is_mine]));
    assert.equal(mineFlags.get('sess-admin-today'), true);
    assert.equal(mineFlags.get('sess-alice-main'), false);
    assert.equal(mineFlags.get('sess-bob-qa'), false);

    // Employee viewer has is_admin === false
    const aliceRes = await apiJson(instance.url, '/api/v1/sessions?days=30', { token: alice.pat });
    assert.equal(aliceRes.status, 200);
    assert.equal(aliceRes.body.viewer?.is_admin, false);
    assert.equal(aliceRes.body.viewer?.role, 'employee');
    assert.ok(aliceRes.body.sessions.every((s) => s.is_mine === true));

    // Filter by employee_id
    const adminByEmp = await apiJson(
      instance.url,
      '/api/v1/sessions?days=30&employee_id=emp-bob',
      { token: adminA.pat }
    );
    assert.equal(adminByEmp.status, 200);
    assert.equal(adminByEmp.body.total, 1);
    assert.equal(adminByEmp.body.sessions[0].session_id, 'sess-bob-qa');

    // (c) days=1&tz_offset=-480 strictly scopes to local today (start_date === end_date) and excludes yesterday
    const todayOnly = await apiJson(
      instance.url,
      '/api/v1/sessions?days=1&tz_offset=-480',
      { token: adminA.pat }
    );
    assert.equal(todayOnly.status, 200);
    assert.equal(todayOnly.body.start_date, todayYmd);
    assert.equal(todayOnly.body.end_date, todayYmd);
    const todayIds = new Set(todayOnly.body.sessions.map((s) => s.session_id));
    assert.ok(todayIds.has('sess-admin-today'), 'today session should be included');
    assert.ok(!todayIds.has('sess-alice-yesterday'), 'yesterday 23:00 local session must be excluded');
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Turn consolidation (session detail, share, public link) and /api/v1/dashboard/overview?mine_only=1', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-sessions-turn-fold-'));
  const dbPath = path.join(dir, 'test.db');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir: PUBLIC_DIR,
    authEnabled: true,
    adminUsername: 'super',
    adminPassword: 'SuperPassword1!'
  });

  try {
    const { entA, deptFe } = setupTestDataset(instance.repo);

    const offsetMin = -480;
    const localNow = new Date(Date.now() - offsetMin * 60_000);
    const todayYmd = localNow.toISOString().slice(0, 10);
    const [yr, mo, dy] = todayYmd.split('-').map(Number);
    const localMidnightUtcMs = Date.UTC(yr, mo - 1, dy, 0, 0, 0, 0) + offsetMin * 60_000;
    const baseMs = localMidnightUtcMs + 60_000;
    const yesterdayTs = new Date(localMidnightUtcMs - 3600_000).toISOString();

    // Seed noisy hook + sync + subagent events for one root session owned by org_admin_a
    instance.repo.ingestEvents([
      {
        event_uid: 'hook-p1-submit',
        agent_type: 'claude-code',
        hook_event: 'prompt_submit',
        session_id: 'sess-noisy-1',
        timestamp: new Date(baseMs + 1000).toISOString(),
        enterprise_id: entA.id,
        department_id: deptFe.id,
        employee_id: 'emp-admin-a',
        employee_name: 'A企业管理员',
        employee_email: 'admin-a@geekcloud.test',
        project_key: 'turn-fold-proj',
        project_name: 'Turn Fold',
        model: 'claude-sonnet-4-5',
        prompt: '实现订单超时取消定时任务',
        work_summary: 'Submitted prompt',
        total_tokens: 0
      },
      {
        event_uid: 'hook-p1-tool',
        agent_type: 'claude-code',
        hook_event: 'turn_complete',
        session_id: 'sess-noisy-1',
        timestamp: new Date(baseMs + 2000).toISOString(),
        enterprise_id: entA.id,
        department_id: deptFe.id,
        employee_id: 'emp-admin-a',
        employee_name: 'A企业管理员',
        employee_email: 'admin-a@geekcloud.test',
        project_key: 'turn-fold-proj',
        project_name: 'Turn Fold',
        model: 'claude-sonnet-4-5',
        prompt: '实现订单超时取消定时任务',
        work_summary: 'Used tools: Read, Edit',
        tools_used: ['Read', 'Edit'],
        files_touched: ['src/jobs/expireOrders.js'],
        input_tokens: 100,
        output_tokens: 50,
        total_tokens: 150
      },
      {
        event_uid: 'sync_turn_1',
        agent_type: 'claude-code',
        hook_event: 'turn_complete',
        session_id: 'sess-noisy-1',
        timestamp: new Date(baseMs + 3000).toISOString(),
        enterprise_id: entA.id,
        department_id: deptFe.id,
        employee_id: 'emp-admin-a',
        employee_name: 'A企业管理员',
        employee_email: 'admin-a@geekcloud.test',
        project_key: 'turn-fold-proj',
        project_name: 'Turn Fold',
        model: 'claude-sonnet-4-5',
        prompt: '实现订单超时取消定时任务',
        response_summary: '已完成订单超时自动取消定时任务与幂等锁实现。',
        work_summary: '已完成订单超时自动取消定时任务与幂等锁实现。',
        tools_used: ['Bash'],
        files_touched: ['test/expireOrders.test.js'],
        input_tokens: 1000,
        output_tokens: 400,
        total_tokens: 1400
      },
      {
        event_uid: 'hook-empty-noise',
        agent_type: 'claude-code',
        hook_event: 'prompt_submit',
        session_id: 'sess-noisy-1',
        timestamp: new Date(baseMs + 4000).toISOString(),
        enterprise_id: entA.id,
        department_id: deptFe.id,
        employee_id: 'emp-admin-a',
        employee_name: 'A企业管理员',
        employee_email: 'admin-a@geekcloud.test',
        project_key: 'turn-fold-proj',
        project_name: 'Turn Fold',
        prompt: '',
        work_summary: 'Submitted prompt',
        total_tokens: 0
      },
      {
        event_uid: 'subagent-noisy-1',
        agent_type: 'claude-code',
        hook_event: 'turn_complete',
        session_id: 'sess-noisy-sub-1',
        timestamp: new Date(baseMs + 5000).toISOString(),
        enterprise_id: entA.id,
        department_id: deptFe.id,
        employee_id: 'emp-admin-a',
        employee_name: 'A企业管理员',
        employee_email: 'admin-a@geekcloud.test',
        project_key: 'turn-fold-proj',
        project_name: 'Turn Fold',
        model: 'claude-haiku-4-5',
        prompt: '检查边界单测',
        response_summary: '已补充并发锁冲突测试用例。',
        tools_used: ['Bash'],
        input_tokens: 200,
        output_tokens: 100,
        total_tokens: 300,
        raw_meta: {
          parent_conversation_id: 'sess-noisy-1',
          subagent_name: 'qa-verifier',
          subagent_session_id: 'sess-noisy-sub-1'
        }
      },
      {
        event_uid: 'alice-yesterday-ov',
        agent_type: 'codex',
        session_id: 'sess-alice-ov-yest',
        timestamp: yesterdayTs,
        enterprise_id: entA.id,
        department_id: deptFe.id,
        employee_id: 'emp-alice',
        employee_name: '爱丽丝',
        employee_email: 'alice@geekcloud.test',
        project_key: 'order-web',
        project_name: 'order-web',
        model: 'gpt-5-codex',
        prompt: '昨日构建优化',
        response_summary: '已加速 Vite 打包',
        total_tokens: 500
      }
    ]);

    const adminA = await loginAs(instance.url, 'org_admin_a', 'Password1!');
    const bob = await loginAs(instance.url, 'qa_bob', 'Password1!');

    // 1. Remote session detail consolidates 4 root rows into 1 clean turn + 1 subagent summary
    const detailRes = await apiJson(instance.url, '/api/v1/sessions/sess-noisy-1', { token: adminA.pat });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.raw_event_count, 5);
    assert.equal(detailRes.body.total_events, 1);
    assert.equal(detailRes.body.events.length, 1);
    assert.equal(detailRes.body.session.turn_count, 1);
    assert.equal(detailRes.body.session.total_events, 5);
    assert.equal(detailRes.body.session.total_tokens, 1850); // 0 + 150 + 1400 + 0 + 300

    const turn = detailRes.body.events[0];
    assert.equal(turn.prompt, '实现订单超时取消定时任务');
    assert.equal(turn.response_summary, '已完成订单超时自动取消定时任务与幂等锁实现。');
    assert.equal(turn.total_tokens, 1400); // sync_* authoritative token count wins over intermediate hook tokens
    assert.deepEqual(turn.tools_used.sort(), ['Bash', 'Edit', 'Read']);
    assert.deepEqual(turn.files_touched.sort(), ['src/jobs/expireOrders.js', 'test/expireOrders.test.js']);
    assert.ok(
      !detailRes.body.events.some(
        (e) => e.work_summary === 'Submitted prompt' || String(e.work_summary || '').startsWith('Used tools:')
      ),
      'No placeholder turns should remain'
    );

    assert.equal(detailRes.body.subagent_summaries.length, 1);
    assert.equal(detailRes.body.subagent_summaries[0].subagent_name, 'qa-verifier');
    assert.equal(detailRes.body.subagent_summaries[0].event_count, 1);
    assert.equal(detailRes.body.subagent_summaries[0].total_tokens, 300);
    assert.equal(detailRes.body.subagent_summaries[0].latest_summary, '已补充并发锁冲突测试用例。');

    // 2. Internal share detail & public share link also consolidate cleanly
    const shareRes = await apiJson(instance.url, '/api/v1/shares', {
      method: 'POST',
      token: adminA.pat,
      body: { session_id: 'sess-noisy-1', title: '定时任务分享', stage: 'dev', user_ids: [bob.user.id] }
    });
    assert.equal(shareRes.status, 201);
    const shareDetail = await apiJson(instance.url, `/api/v1/shares/${shareRes.body.share.id}`, {
      token: bob.pat
    });
    assert.equal(shareDetail.status, 200);
    assert.equal(shareDetail.body.events.length, 1);
    assert.equal(shareDetail.body.raw_event_count, 5);
    assert.equal(shareDetail.body.subagent_summaries.length, 1);

    const linkRes = await apiJson(instance.url, '/api/v1/shares/links', {
      method: 'POST',
      token: adminA.pat,
      body: { session_id: 'sess-noisy-1', title: '公开外链折叠验证' }
    });
    assert.equal(linkRes.status, 201);
    const pubDetail = await apiJson(
      instance.url,
      `/api/public/shares/${encodeURIComponent(linkRes.body.link.token)}`
    );
    assert.equal(pubDetail.status, 200);
    assert.equal(pubDetail.body.events.length, 1);
    assert.equal(pubDetail.body.raw_event_count, 5);
    assert.equal(pubDetail.body.subagent_summaries.length, 1);

    // 3. /api/v1/dashboard/overview?mine_only=1 & strict days=1
    const ovMine = await apiJson(
      instance.url,
      '/api/v1/dashboard/overview?days=1&tz_offset=-480&mine_only=1',
      { token: adminA.pat }
    );
    assert.equal(ovMine.status, 200);
    assert.equal(ovMine.body.start_date, todayYmd);
    assert.equal(ovMine.body.end_date, todayYmd);
    assert.equal(ovMine.body.viewer?.is_admin, true);
    assert.equal(ovMine.body.summary.total_events, 5);
    assert.equal(ovMine.body.summary.total_tokens, 1850);

    const ovTeamToday = await apiJson(
      instance.url,
      '/api/v1/dashboard/overview?days=1&tz_offset=-480&mine_only=0',
      { token: adminA.pat }
    );
    assert.equal(ovTeamToday.status, 200);
    assert.equal(ovTeamToday.body.start_date, todayYmd);
    // Yesterday's Alice event (500 tokens) is excluded from days=1 today, while today's Alice/Bob events from setupTestDataset ARE included
    assert.ok(ovTeamToday.body.summary.total_events > 5);

    const ovTeam30d = await apiJson(
      instance.url,
      '/api/v1/dashboard/overview?days=30&mine_only=0',
      { token: adminA.pat }
    );
    assert.equal(ovTeam30d.status, 200);
    assert.equal(ovTeam30d.body.summary.total_events, ovTeamToday.body.summary.total_events + 1);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Project & multi-session share / public link: tool-scoped isolation, bundled detail, and partial deletion pruning', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-project-shares-'));
  const dbPath = path.join(dir, 'test.db');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir: PUBLIC_DIR,
    authEnabled: true,
    adminUsername: 'super',
    adminPassword: 'SuperPassword1!'
  });

  try {
    const ent = instance.repo.createEnterprise({ name: 'MultiTool Corp', slug: 'multitool' });
    const deptRd = instance.repo.createDepartment({ enterprise_id: ent.id, name: '研发部' });
    instance.repo.createOrgUser({
      username: 'alice_mt',
      display_name: 'Alice MT',
      password: 'Password1!',
      role: 'employee',
      enterprise_id: ent.id,
      department_id: deptRd.id,
      employee_id: 'emp-mt-alice',
      email: 'alice-mt@multitool.test'
    });
    const aliceLogin = await loginAs(instance.url, 'alice_mt', 'Password1!');
    const alicePat = aliceLogin.pat;
    const bobUser = instance.repo.createOrgUser({
      username: 'bob_mt',
      display_name: 'Bob MT',
      password: 'Password1!',
      role: 'employee',
      enterprise_id: ent.id,
      department_id: deptRd.id,
      employee_id: 'emp-mt-bob',
      email: 'bob-mt@multitool.test'
    });
    const bobLogin = await loginAs(instance.url, 'bob_mt', 'Password1!');
    const bobPat = bobLogin.pat;
    const bob = bobUser;

    const baseTs = Date.now() - 3 * 3_600_000;
    const sharedProjectKey = 'shared-repo-folder';
    instance.repo.ingestEvents(
      [
        {
          event_uid: 'mt-cc-1',
          agent_type: 'claude-code',
          session_id: 'sess-mt-cc-1',
          employee_id: 'emp-mt-alice',
          employee_name: 'Alice MT',
          department: '研发部',
          project_key: sharedProjectKey,
          project_name: 'shared-repo',
          model: 'claude-sonnet-4',
          prompt: 'Claude 实现接口',
          response_summary: '完成接口与校验逻辑',
          input_tokens: 100,
          output_tokens: 50,
          total_tokens: 150,
          files_touched: ['src/api.ts'],
          timestamp: new Date(baseTs + 1000).toISOString()
        },
        {
          event_uid: 'mt-cc-2',
          agent_type: 'claude-code',
          session_id: 'sess-mt-cc-2',
          employee_id: 'emp-mt-alice',
          employee_name: 'Alice MT',
          department: '研发部',
          project_key: sharedProjectKey,
          project_name: 'shared-repo',
          model: 'claude-sonnet-4',
          prompt: 'Claude 补充单元测试',
          response_summary: '测试全部通过',
          input_tokens: 200,
          output_tokens: 100,
          total_tokens: 300,
          files_touched: ['test/api.test.ts'],
          timestamp: new Date(baseTs + 2000).toISOString()
        },
        {
          event_uid: 'mt-codex-1',
          agent_type: 'codex',
          session_id: 'sess-mt-codex-1',
          employee_id: 'emp-mt-alice',
          employee_name: 'Alice MT',
          department: '研发部',
          project_key: sharedProjectKey,
          project_name: 'shared-repo',
          model: 'gpt-5-codex',
          prompt: 'Codex 修复构建脚本',
          response_summary: 'Codex 已更新 build.sh',
          input_tokens: 90,
          output_tokens: 40,
          total_tokens: 130,
          files_touched: ['scripts/build.sh'],
          timestamp: new Date(baseTs + 3000).toISOString()
        }
      ],
      { enterpriseId: ent.id, departmentId: deptRd.id }
    );

    // 1. Create a tool-scoped Project Share containing ONLY claude-code sessions (must exclude codex)
    const projShareRes = await apiJson(instance.url, '/api/v1/shares', {
      method: 'POST',
      token: alicePat,
      body: {
        share_scope: 'project',
        project_key: sharedProjectKey,
        project_name: 'shared-repo',
        agent_types: ['claude-code'],
        session_ids: ['sess-mt-cc-1', 'sess-mt-cc-2'],
        stage: 'dev',
        handoff_note: '仅交接 Claude Code 的两段会话',
        user_ids: [bob.id]
      }
    });
    assert.equal(projShareRes.status, 201);
    const share = projShareRes.body.share;
    assert.equal(share.share_scope, 'project');
    assert.equal(share.session_count, 2);
    assert.deepEqual(share.session_ids, ['sess-mt-cc-1', 'sess-mt-cc-2']);
    assert.deepEqual(share.agent_types, ['claude-code']);
    assert.match(share.title, /shared-repo/);
    assert.match(share.title, /2 个会话/);

    const bobDetail = await apiJson(instance.url, `/api/v1/shares/${encodeURIComponent(share.id)}`, {
      token: bobPat
    });
    assert.equal(bobDetail.status, 200);
    assert.equal(bobDetail.body.sessions.length, 2);
    assert.ok(bobDetail.body.sessions.every((s) => s.session.agent_type === 'claude-code'));
    assert.equal(
      bobDetail.body.sessions.some((s) => s.session.session_id === 'sess-mt-codex-1'),
      false
    );

    // 2. Create a tool-scoped Project Public Share Link (auto-selecting by project_key + agent_types: ['claude-code'])
    const projLinkRes = await apiJson(instance.url, '/api/v1/shares/links', {
      method: 'POST',
      token: alicePat,
      body: {
        share_scope: 'project',
        project_key: sharedProjectKey,
        project_name: 'shared-repo',
        agent_types: ['claude-code'],
        note: '项目只读外链说明'
      }
    });
    assert.equal(projLinkRes.status, 201);
    const link = projLinkRes.body.link;
    assert.equal(link.share_scope, 'project');
    assert.equal(link.session_count, 2);
    assert.deepEqual(link.agent_types, ['claude-code']);
    assert.ok(!link.session_ids.includes('sess-mt-codex-1'));

    const pubRes = await apiJson(instance.url, `/api/public/shares/${encodeURIComponent(link.token)}`);
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.body.link.share_scope, 'project');
    assert.equal(pubRes.body.sessions.length, 2);
    assert.ok(pubRes.body.sessions.every((s) => s.session.agent_type === 'claude-code'));
    assert.equal(pubRes.body.session.total_tokens, 450);

    // 3. Every bundled session gets active_share_count & active_link_count
    const sessList = await apiJson(instance.url, '/api/v1/sessions', { token: alicePat });
    assert.equal(sessList.status, 200);
    const cc1 = sessList.body.sessions.find((s) => s.session_id === 'sess-mt-cc-1');
    const cc2 = sessList.body.sessions.find((s) => s.session_id === 'sess-mt-cc-2');
    const codex1 = sessList.body.sessions.find((s) => s.session_id === 'sess-mt-codex-1');
    assert.equal(cc1.active_share_count, 1);
    assert.equal(cc1.active_link_count, 1);
    assert.equal(cc2.active_share_count, 1);
    assert.equal(cc2.active_link_count, 1);
    assert.equal(codex1.active_share_count, 0);
    assert.equal(codex1.active_link_count, 0);

    // 4. Deleting one bundled session prunes session_ids without revoking the remaining session
    const del1 = await apiJson(instance.url, '/api/v1/sessions/sess-mt-cc-1', {
      method: 'DELETE',
      token: alicePat
    });
    assert.equal(del1.status, 200);
    assert.equal(del1.body.revoked_shares, 0);
    assert.equal(del1.body.revoked_links, 0);

    const pubAfterFirstDel = await apiJson(
      instance.url,
      `/api/public/shares/${encodeURIComponent(link.token)}`
    );
    assert.equal(pubAfterFirstDel.status, 200);
    assert.deepEqual(pubAfterFirstDel.body.link.session_ids, ['sess-mt-cc-2']);
    assert.equal(pubAfterFirstDel.body.sessions.length, 1);

    // Deleting the final remaining session auto-revokes both the share & link
    const del2 = await apiJson(instance.url, '/api/v1/sessions/sess-mt-cc-2', {
      method: 'DELETE',
      token: alicePat
    });
    assert.equal(del2.status, 200);
    assert.equal(del2.body.revoked_shares, 1);
    assert.equal(del2.body.revoked_links, 1);

    const pubAfterFinalDel = await apiJson(
      instance.url,
      `/api/public/shares/${encodeURIComponent(link.token)}`
    );
    assert.equal(pubAfterFinalDel.status, 404);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Share & Relay Deliverable Artifacts: streaming upload, download, text_preview, memory_brief, multi-round relay, and public links', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-share-artifacts-'));
  const dbPath = path.join(dir, 'test.db');
  const artifactsDir = path.join(dir, 'custom-artifacts');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    artifactsDir,
    publicDir: PUBLIC_DIR,
    authEnabled: true,
    adminUsername: 'super',
    adminPassword: 'SuperPassword1!'
  });

  try {
    const { entA } = setupTestDataset(instance.repo);
    const alice = await loginAs(instance.url, 'fe_alice', 'Password1!');
    const bob = await loginAs(instance.url, 'qa_bob', 'Password1!');
    const rdLead = await loginAs(instance.url, 'dept_rd', 'Password1!');
    const carol = await loginAs(instance.url, 'ext_carol', 'Password1!');

    // 1. Alice shares her session with Bob & uploads initial Round-1 Markdown PRD deliverable (raw streaming upload)
    const shareRes = await apiJson(instance.url, '/api/v1/shares', {
      method: 'POST',
      token: alice.pat,
      body: {
        session_id: 'sess-alice-main',
        stage: 'product',
        title: '订单风控 PRD 接力',
        handoff_note: '请下载附件 PRD 并进入研发/测试验收',
        user_ids: [bob.user.id]
      }
    });
    assert.equal(shareRes.status, 201);
    const round1Share = shareRes.body.share;
    assert.equal(round1Share.artifact_count, 0);

    const prdMarkdown = '# 订单风控需求文档\n\n- 幂等锁 TTL 30s\n- 异常告警通知\n';
    const up1Res = await fetch(
      `${instance.url}/api/v1/shares/${encodeURIComponent(round1Share.id)}/artifacts?filename=${encodeURIComponent('风控PRD.md')}&mime_type=${encodeURIComponent('text/markdown')}&note=${encodeURIComponent('第1版PRD')}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${alice.pat}`,
          'Content-Type': 'application/octet-stream'
        },
        body: Buffer.from(prdMarkdown, 'utf8')
      }
    );
    assert.equal(up1Res.status, 201);
    const up1Body = await up1Res.json();
    const art1 = up1Body.artifact;
    assert.equal(art1.file_name, '风控PRD.md');
    assert.equal(art1.round_number, 1);
    assert.equal(art1.stage, 'product');
    assert.equal(art1.text_preview, prdMarkdown);
    assert.match(art1.sha256, /^[a-f0-9]{64}$/);
    assert.ok(art1.download_url.startsWith(`${instance.url}/api/v1/shares/`));
    assert.ok(typeof up1Body.mcp_prompt === 'string');
    assert.ok(up1Body.mcp_prompt.includes('风控PRD.md'));
    assert.ok(up1Body.mcp_prompt.includes(art1.id));
    assert.ok(up1Body.mcp_prompt.includes('get_shared_artifact'));
    assert.ok(up1Body.mcp_prompt.includes(`${instance.url}/api/v1/shares/${encodeURIComponent(round1Share.id)}/artifacts/${encodeURIComponent(art1.id)}/download`));
    assert.ok(up1Body.mcp_prompt.includes('Authorization: Bearer <你的个人 API Key (mr_pat_...)>'));
    // Stored under artifactsDir inside volume
    assert.equal(fs.existsSync(artifactsDir), true);

    // GET /api/v1/shares/:id/artifacts/:artifactId returns full text + pagination and enforces RBAC
    const carolReadArt = await apiJson(
      instance.url,
      `/api/v1/shares/${encodeURIComponent(round1Share.id)}/artifacts/${encodeURIComponent(art1.id)}`,
      { token: carol.pat }
    );
    assert.equal(carolReadArt.status, 403);

    const bobReadArtPage1 = await apiJson(
      instance.url,
      `/api/v1/shares/${encodeURIComponent(round1Share.id)}/artifacts/${encodeURIComponent(art1.id)}?offset=0&max_chars=1000`,
      { token: bob.pat }
    );
    assert.equal(bobReadArtPage1.status, 200);
    assert.equal(bobReadArtPage1.body.is_text, true);
    assert.equal(bobReadArtPage1.body.content, prdMarkdown);
    assert.equal(bobReadArtPage1.body.has_more, false);
    assert.ok(bobReadArtPage1.body.artifact.download_url.startsWith(`${instance.url}/api/v1/shares/`));

    // Unauthorized external Carol CANNOT upload or download
    const carolUp = await fetch(
      `${instance.url}/api/v1/shares/${encodeURIComponent(round1Share.id)}/artifacts?filename=hack.txt`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${carol.pat}` },
        body: Buffer.from('nope')
      }
    );
    assert.equal(carolUp.status, 403);

    const carolDl = await fetch(
      `${instance.url}/api/v1/shares/${encodeURIComponent(round1Share.id)}/artifacts/${encodeURIComponent(art1.id)}/download`,
      { headers: { Authorization: `Bearer ${carol.pat}` } }
    );
    assert.equal(carolDl.status, 403);

    // Authorized recipient Bob fetches share detail -> sees artifact metadata, text_preview, and memory_brief excerpt
    const bobDetail1 = await apiJson(instance.url, `/api/v1/shares/${encodeURIComponent(round1Share.id)}`, {
      token: bob.pat
    });
    assert.equal(bobDetail1.status, 200);
    assert.equal(bobDetail1.body.share.artifact_count, 1);
    assert.equal(bobDetail1.body.share.chain_artifact_count, 1);
    assert.equal(bobDetail1.body.artifacts.length, 1);
    assert.equal(bobDetail1.body.chain_artifacts.length, 1);
    assert.equal(bobDetail1.body.chain_artifacts[0].text_preview, prdMarkdown);
    assert.ok(bobDetail1.body.chain_artifacts[0].download_url.startsWith(`${instance.url}/api/v1/shares/`));
    assert.match(bobDetail1.body.memory_brief, /风控PRD\.md/);
    assert.match(bobDetail1.body.memory_brief, /幂等锁 TTL 30s/);
    assert.match(bobDetail1.body.memory_brief, /get_shared_artifact/);
    assert.ok(bobDetail1.body.mcp_prompt.includes('风控PRD.md'));
    assert.ok(bobDetail1.body.mcp_prompt.includes('get_shared_artifact'));

    // Bob can also directly append a QA feedback note artifact onto Round-1 share
    const bobAppendRes = await fetch(
      `${instance.url}/api/v1/shares/${encodeURIComponent(round1Share.id)}/artifacts`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bob.pat}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          file_name: 'qa-checklist.txt',
          mime_type: 'text/plain',
          content_base64: Buffer.from('检查清单 OK', 'utf8').toString('base64'),
          stage: 'qa',
          note: 'QA 初审清单'
        })
      }
    );
    assert.equal(bobAppendRes.status, 201);
    const artBob = (await bobAppendRes.json()).artifact;

    // Bob can download art1 with nosniff + Content-Disposition attachment; ?inline=1 on text/plain works cleanly
    const bobDl1 = await fetch(
      `${instance.url}/api/v1/shares/${encodeURIComponent(round1Share.id)}/artifacts/${encodeURIComponent(art1.id)}/download`,
      { headers: { Authorization: `Bearer ${bob.pat}` } }
    );
    assert.equal(bobDl1.status, 200);
    assert.equal(bobDl1.headers.get('x-content-type-options'), 'nosniff');
    assert.match(bobDl1.headers.get('content-disposition'), /^attachment;/);
    assert.equal(await bobDl1.text(), prdMarkdown);

    const bobInlineTxt = await fetch(
      `${instance.url}/api/v1/shares/${encodeURIComponent(round1Share.id)}/artifacts/${encodeURIComponent(artBob.id)}/download?inline=1`,
      { headers: { Authorization: `Bearer ${bob.pat}` } }
    );
    assert.equal(bobInlineTxt.status, 200);
    assert.match(bobInlineTxt.headers.get('content-disposition'), /^inline;/);

    // 2. Non-admin recipient Bob relays Alice's share downstream to rdLead (carrying Alice's session_id via parent_share_id!)
    const relayRes = await apiJson(instance.url, '/api/v1/shares', {
      method: 'POST',
      token: bob.pat,
      body: {
        parent_share_id: round1Share.id,
        session_id: 'sess-alice-main',
        stage: 'qa',
        title: 'Round 2 · QA 验收与报告交付',
        handoff_note: '附上压测 PNG 截图，请研发负责人终审',
        user_ids: [rdLead.user.id]
      }
    });
    assert.equal(relayRes.status, 201);
    const round2Share = relayRes.body.share;
    assert.equal(round2Share.root_share_id, round1Share.id);

    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const up2Res = await fetch(
      `${instance.url}/api/v1/shares/${encodeURIComponent(round2Share.id)}/artifacts?filename=stress-report.png&mime_type=image%2Fpng&note=${encodeURIComponent('第2轮压测图')}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${bob.pat}` },
        body: fakePng
      }
    );
    assert.equal(up2Res.status, 201);
    const art2 = (await up2Res.json()).artifact;
    assert.equal(art2.round_number, 2);
    assert.equal(art2.text_preview, undefined);

    const leadReadPng = await apiJson(
      instance.url,
      `/api/v1/shares/${encodeURIComponent(round2Share.id)}/artifacts/${encodeURIComponent(art2.id)}`,
      { token: rdLead.pat }
    );
    assert.equal(leadReadPng.status, 200);
    assert.equal(leadReadPng.body.is_text, false);
    assert.equal(leadReadPng.body.is_image, true);
    assert.equal(leadReadPng.body.image_mime_type, 'image/png');
    assert.equal(Buffer.from(leadReadPng.body.image_base64, 'base64').equals(fakePng), true);

    // rdLead inspects Round-2 share -> sees accumulated chain_artifacts from Round 1 + Round 2 (3 artifacts!) and can download Round-1 art1
    const leadDetail = await apiJson(instance.url, `/api/v1/shares/${encodeURIComponent(round2Share.id)}`, {
      token: rdLead.pat
    });
    assert.equal(leadDetail.status, 200);
    assert.equal(leadDetail.body.artifacts.length, 1);
    assert.equal(leadDetail.body.chain_artifacts.length, 3);
    assert.equal(leadDetail.body.share.chain_artifact_count, 3);
    assert.equal(leadDetail.body.relay_chain[0].artifacts.length, 2);
    assert.equal(leadDetail.body.relay_chain[1].artifacts.length, 1);

    const leadDlRound1 = await fetch(
      `${instance.url}/api/v1/shares/${encodeURIComponent(round2Share.id)}/artifacts/${encodeURIComponent(art1.id)}/download`,
      { headers: { Authorization: `Bearer ${rdLead.pat}` } }
    );
    assert.equal(leadDlRound1.status, 200);
    assert.equal(await leadDlRound1.text(), prdMarkdown);

    // Alice (Round-1 uploader) can delete art1; Bob (non-uploader on Round-1, non-creator of Round-1) cannot delete art1? Wait: Alice uploaded art1, Bob cannot delete Alice's art1
    const bobDelAliceArt = await apiJson(
      instance.url,
      `/api/v1/shares/${encodeURIComponent(round1Share.id)}/artifacts/${encodeURIComponent(art1.id)}`,
      { method: 'DELETE', token: bob.pat }
    );
    assert.equal(bobDelAliceArt.status, 403);

    const aliceDelArt = await apiJson(
      instance.url,
      `/api/v1/shares/${encodeURIComponent(round1Share.id)}/artifacts/${encodeURIComponent(art1.id)}`,
      { method: 'DELETE', token: alice.pat }
    );
    assert.equal(aliceDelArt.status, 200);
    assert.ok(typeof aliceDelArt.body.mcp_prompt === 'string');
    assert.equal(aliceDelArt.body.mcp_prompt.includes(art1.id), false);

    // 3. Public share link artifact upload + unauthenticated download + expired/revoked checks
    const linkCreate = await apiJson(instance.url, '/api/v1/shares/links', {
      method: 'POST',
      token: alice.pat,
      body: { session_id: 'sess-alice-main', title: '带附件的公开外链', expires_in_hours: 24 }
    });
    assert.equal(linkCreate.status, 201);
    const link = linkCreate.body.link;

    // Non-creator Bob cannot upload onto Alice's link
    const bobUpLink = await fetch(
      `${instance.url}/api/v1/shares/links/${encodeURIComponent(link.id)}/artifacts?filename=x.txt`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${bob.pat}` },
        body: Buffer.from('x')
      }
    );
    assert.equal(bobUpLink.status, 403);

    const linkUp = await fetch(
      `${instance.url}/api/v1/shares/links/${encodeURIComponent(link.id)}/artifacts?filename=spec.json&mime_type=application%2Fjson`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${alice.pat}` },
        body: Buffer.from('{"version":"0.2.7"}', 'utf8')
      }
    );
    assert.equal(linkUp.status, 201);
    const linkArt = (await linkUp.json()).artifact;

    const pubDetail = await apiJson(
      instance.url,
      `/api/public/shares/${encodeURIComponent(link.token)}`
    );
    assert.equal(pubDetail.status, 200);
    assert.equal(pubDetail.body.artifact_count, 1);
    assert.equal(pubDetail.body.artifacts[0].text_preview, '{"version":"0.2.7"}');

    // Public download works cleanly via both /api/public/shares/... and /api/v1/public/shares/... without auth
    const pubDlRes = await fetch(
      `${instance.url}/api/public/shares/${encodeURIComponent(link.token)}/artifacts/${encodeURIComponent(linkArt.id)}/download`
    );
    assert.equal(pubDlRes.status, 200);
    assert.equal(pubDlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await pubDlRes.text(), '{"version":"0.2.7"}');

    const pubDlV1Res = await fetch(
      `${instance.url}/api/v1/public/shares/${encodeURIComponent(link.token)}/artifacts/${encodeURIComponent(linkArt.id)}/download`
    );
    assert.equal(pubDlV1Res.status, 200);

    // Force-expire link -> public artifact download returns 410
    instance.repo.db
      .prepare('UPDATE session_share_links SET expires_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 60_000).toISOString(), link.id);
    const expiredDl = await fetch(
      `${instance.url}/api/public/shares/${encodeURIComponent(link.token)}/artifacts/${encodeURIComponent(linkArt.id)}/download`
    );
    assert.equal(expiredDl.status, 410);

    // Revoke link -> public artifact download returns 404
    const revRes = await apiJson(instance.url, `/api/v1/shares/links/${encodeURIComponent(link.id)}`, {
      method: 'DELETE',
      token: alice.pat
    });
    assert.equal(revRes.status, 200);
    const revokedDl = await fetch(
      `${instance.url}/api/public/shares/${encodeURIComponent(link.token)}/artifacts/${encodeURIComponent(linkArt.id)}/download`
    );
    assert.equal(revokedDl.status, 404);
    assert.ok(entA.id);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
