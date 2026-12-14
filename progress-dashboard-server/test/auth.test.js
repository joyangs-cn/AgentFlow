import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startServer } from '../src/server.js';
import { buildDemoEvents, seedMultiTenantDemo } from '../scripts/seed-demo.js';

function setupTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-auth-test-'));
  const publicDir = path.join(dir, 'public');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><html><body>OK</body></html>', 'utf8');
  return {
    dir,
    dbPath: path.join(dir, 'auth.db'),
    publicDir
  };
}

function extractSessionCookie(setCookieHeader) {
  assert.ok(setCookieHeader, 'expected Set-Cookie header');
  const first = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  assert.match(first, /mr_session=/);
  assert.match(first, /HttpOnly/i);
  assert.match(first, /SameSite=Lax/i);
  return first.split(';')[0];
}

test('admin login flow, cookie session, password rotation, logout, and rate limit', async () => {
  const { dir, dbPath, publicDir } = setupTempEnv();
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir
  });

  try {
    const base = instance.url;
    instance.repo.ingestEvents(buildDemoEvents().slice(0, 3));

    // 1. Health & /api/auth/me before login
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.login_required, true);
    assert.equal(health.admin_auth_required, true);

    const meBefore = await (await fetch(`${base}/api/auth/me`)).json();
    assert.equal(meBefore.authenticated, false);
    assert.equal(meBefore.login_required, true);
    assert.equal(meBefore.user, null);

    // 2. Unauthenticated /api/v1/* returns 401
    const unauthOverview = await fetch(`${base}/api/v1/dashboard/overview`);
    assert.equal(unauthOverview.status, 401);

    // 3. Ingestion remains independent of admin login when INGEST_API_KEY is unset
    const ingestRes = await fetch(`${base}/api/v1/events/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [buildDemoEvents()[3]] })
    });
    assert.equal(ingestRes.status, 200);

    // 4. Wrong password returns 401
    const badLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'wrong-password' })
    });
    assert.equal(badLogin.status, 401);

    // 5. Default admin login succeeds & sets HttpOnly session cookie
    const goodLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' })
    });
    assert.equal(goodLogin.status, 200);
    const loginBody = await goodLogin.json();
    assert.equal(loginBody.ok, true);
    assert.equal(loginBody.user.username, 'admin');
    assert.equal(loginBody.user.must_change_password, true);

    const cookie = extractSessionCookie(goodLogin.headers.get('set-cookie'));

    // 6. Authenticated requests succeed with session cookie
    const meAfter = await (await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } })).json();
    assert.equal(meAfter.authenticated, true);
    assert.equal(meAfter.auth_method, 'session');
    assert.equal(meAfter.user.username, 'admin');

    const overviewRes = await fetch(`${base}/api/v1/dashboard/overview`, {
      headers: { Cookie: cookie }
    });
    assert.equal(overviewRes.status, 200);

    // 7. Password change validates current password, rejects short password, rotates session
    const shortPwdRes = await fetch(`${base}/api/auth/password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ current_password: 'admin123', new_password: '123' })
    });
    assert.equal(shortPwdRes.status, 400);

    const changePwdRes = await fetch(`${base}/api/auth/password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ current_password: 'admin123', new_password: 'NewStrongPassword!2026' })
    });
    assert.equal(changePwdRes.status, 200);
    const changePwdBody = await changePwdRes.json();
    assert.equal(changePwdBody.user.must_change_password, false);
    const rotatedCookie = extractSessionCookie(changePwdRes.headers.get('set-cookie'));

    // Old cookie invalidated after password change
    const oldCookieRes = await fetch(`${base}/api/v1/dashboard/overview`, {
      headers: { Cookie: cookie }
    });
    assert.equal(oldCookieRes.status, 401);

    // Rotated cookie works
    const rotatedRes = await fetch(`${base}/api/v1/dashboard/overview`, {
      headers: { Cookie: rotatedCookie }
    });
    assert.equal(rotatedRes.status, 200);

    // Old password rejected, new password accepted
    const oldPwdLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' })
    });
    assert.equal(oldPwdLogin.status, 401);

    const newPwdLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'NewStrongPassword!2026' })
    });
    assert.equal(newPwdLogin.status, 200);
    const freshCookie = extractSessionCookie(newPwdLogin.headers.get('set-cookie'));

    // 8. Logout invalidates session cookie
    const logoutRes = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: freshCookie }
    });
    assert.equal(logoutRes.status, 200);
    assert.match(logoutRes.headers.get('set-cookie') || '', /Max-Age=0/);

    const afterLogoutRes = await fetch(`${base}/api/v1/dashboard/overview`, {
      headers: { Cookie: freshCookie }
    });
    assert.equal(afterLogoutRes.status, 401);

    // 9. Rate limiter triggers 429 after 10 consecutive failed attempts
    for (let i = 0; i < 10; i += 1) {
      const res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: `bad-${i}` })
      });
      assert.equal(res.status, 401);
    }
    const lockedRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'NewStrongPassword!2026' })
    });
    assert.equal(lockedRes.status, 429);
    assert.ok(lockedRes.headers.get('retry-after'));
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AUTH_ENABLED=false allows unauthenticated dashboard access when ADMIN_API_KEY is unset', async () => {
  const { dir, dbPath, publicDir } = setupTempEnv();
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir,
    authEnabled: false
  });

  try {
    const base = instance.url;
    const me = await (await fetch(`${base}/api/auth/me`)).json();
    assert.equal(me.authenticated, true);
    assert.equal(me.login_required, false);
    assert.equal(me.auth_method, 'none');

    const overviewRes = await fetch(`${base}/api/v1/dashboard/overview`);
    assert.equal(overviewRes.status, 200);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI browser login flow issues personal mr_pat_ API key and binds ingested events to user scope', async () => {
  const { dir, dbPath, publicDir } = setupTempEnv();
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir
  });

  try {
    seedMultiTenantDemo(instance.repo);
    const base = instance.url;

    // 1. CLI calls /api/auth/cli/start
    const startRes = await fetch(`${base}/api/auth/cli/start`, { method: 'POST' });
    assert.equal(startRes.status, 200);
    const startData = await startRes.json();
    assert.ok(startData.request_id);
    assert.ok(startData.poll_secret);
    assert.match(startData.user_code, /^MR-[A-Z0-9]{4}$/);
    assert.ok(startData.authorize_url.includes(startData.request_id));

    // 2. Poll before approval -> pending
    const poll1 = await fetch(`${base}/api/auth/cli/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request_id: startData.request_id, poll_secret: startData.poll_secret })
    });
    assert.equal(poll1.status, 200);
    assert.equal((await poll1.json()).status, 'pending');

    // 3. Unauthenticated approve -> 401
    const unauthApprove = await fetch(`${base}/api/auth/cli/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request_id: startData.request_id, user_code: startData.user_code })
    });
    assert.equal(unauthApprove.status, 401);

    // 4. Login as zhangwei (employee of geekcloud / dept-gc-arch)
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'zhangwei', password: 'admin123' })
    });
    assert.equal(loginRes.status, 200);
    const cookie = extractSessionCookie(loginRes.headers.get('set-cookie'));

    // 5. Wrong code rejected
    const badCodeRes = await fetch(`${base}/api/auth/cli/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ request_id: startData.request_id, user_code: 'MR-0000' })
    });
    assert.equal(badCodeRes.status, 400);

    // 6. Approve with matching code returns short-lived exchange_code and deeplink_url
    const approveRes = await fetch(`${base}/api/auth/cli/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ request_id: startData.request_id, user_code: startData.user_code })
    });
    assert.equal(approveRes.status, 200);
    const approveData = await approveRes.json();
    assert.equal(approveData.ok, true);
    assert.equal(approveData.org, 'geekcloud');
    assert.match(approveData.exchange_code, /^AF-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.ok(String(approveData.deeplink_url).startsWith('agentflow://auth/callback?exchange_code='));

    // 7. CLI polls and consumes config once; subsequent exchange by code sees consumed (mutually exclusive)
    const poll2 = await fetch(`${base}/api/auth/cli/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request_id: startData.request_id, poll_secret: startData.poll_secret })
    });
    assert.equal(poll2.status, 200);
    const poll2Body = await poll2.json();
    assert.equal(poll2Body.status, 'approved');
    assert.match(poll2Body.config.api_key, /^mr_pat_/);
    assert.equal(poll2Body.config.org, 'geekcloud');
    assert.equal(poll2Body.config.employee.id, 'emp-001');

    // Exchange after poll consumed returns 409 consumed without leaking token
    const postPollExRes = await fetch(`${base}/api/auth/cli/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ exchange_code: approveData.exchange_code })
    });
    assert.equal(postPollExRes.status, 409);
    assert.equal((await postPollExRes.json()).status, 'consumed');

    // Second poll cannot replay api_key
    const poll3 = await fetch(`${base}/api/auth/cli/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request_id: startData.request_id, poll_secret: startData.poll_secret })
    });
    assert.equal((await poll3.json()).status, 'consumed');

    // 8. Ingest using personal mr_pat_ token (even with empty employee/org in event payload)
    const patKey = poll2Body.config.api_key;
    const ingestRes = await fetch(`${base}/api/v1/events/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${patKey}` },
      body: JSON.stringify({
        events: [
          {
            event_uid: 'cli-pat-evt-1',
            agent_type: 'claude-code',
            hook_event: 'turn_complete',
            timestamp: new Date().toISOString(),
            project: { key: 'cli-login-proj', name: 'CLI 登录直连项目' },
            prompt: '通过 login 导入的 API Key 上报',
            response_summary: '上报成功',
            tokens: { input_tokens: 100, output_tokens: 50, total_tokens: 150 }
          }
        ]
      })
    });
    assert.equal(ingestRes.status, 200);
    assert.deepEqual(await ingestRes.json(), { accepted: 1, deduplicated: 0 });

    // zhangwei sees it, sf_admin (different org) does NOT see it
    const empActRes = await fetch(`${base}/api/v1/employees/emp-001/activity?days=7`, {
      headers: { Cookie: cookie }
    });
    const empAct = await empActRes.json();
    assert.ok(empAct.events.some((e) => e.event_uid === 'cli-pat-evt-1'));

    const sfLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'sf_admin', password: 'admin123' })
    });
    const sfCookie = extractSessionCookie(sfLogin.headers.get('set-cookie'));
    const sfSearch = await (
      await fetch(`${base}/api/v1/events/search?q=CLI`, { headers: { Cookie: sfCookie } })
    ).json();
    assert.equal(sfSearch.total, 0);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('email login works case-insensitively and rejects empty/ambiguous/duplicate emails', async () => {
  const { dir, dbPath, publicDir } = setupTempEnv();
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir
  });

  try {
    seedMultiTenantDemo(instance.repo);
    const base = instance.url;

    // 1. Login with exact email via username field
    const exactEmailRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'zhangwei@geekcloud.cn', password: 'admin123' })
    });
    assert.equal(exactEmailRes.status, 200);
    const exactBody = await exactEmailRes.json();
    assert.equal(exactBody.user.username, 'zhangwei');

    // 2. Login with case-insensitive email via email field fallback
    const upperEmailRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ZhangWei@GeekCloud.CN', password: 'admin123' })
    });
    assert.equal(upperEmailRes.status, 200);
    const upperBody = await upperEmailRes.json();
    assert.equal(upperBody.user.username, 'zhangwei');

    // 3. Wrong password via email returns 401
    const badPwdRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'zhangwei@geekcloud.cn', password: 'wrong-password' })
    });
    assert.equal(badPwdRes.status, 401);

    // 4. User without email cannot be matched by empty string
    instance.repo.createOrgUser({
      username: 'no_email_user',
      password: 'password123',
      role: 'employee',
      enterprise_id: 'ent-geekcloud',
      email: ''
    });
    const emptyLoginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: '', password: 'password123' })
    });
    assert.equal(emptyLoginRes.status, 401);

    // 5. Creating or updating a user with a duplicate email (case-insensitive) throws 409
    assert.throws(
      () =>
        instance.repo.createOrgUser({
          username: 'dup_email_user',
          password: 'password123',
          role: 'employee',
          enterprise_id: 'ent-geekcloud',
          email: 'ZHANGWEI@geekcloud.cn'
        }),
      (err) => err.statusCode === 409
    );

    const noEmailUser = instance.repo.listOrgUsers({ enterprise_id: 'ent-geekcloud' }).find((u) => u.username === 'no_email_user');
    assert.ok(noEmailUser);
    assert.throws(
      () =>
        instance.repo.updateOrgUser(noEmailUser.id, {
          email: 'Lina@GeekCloud.cn'
        }),
      (err) => err.statusCode === 409
    );
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('creating org user with email only auto-generates employee_id and syncs username on email update', async () => {
  const { dir, dbPath, publicDir } = setupTempEnv();
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir
  });

  try {
    seedMultiTenantDemo(instance.repo);
    const base = instance.url;

    // Login as geekcloud org_admin
    const adminLoginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'gc_admin', password: 'admin123' })
    });
    assert.equal(adminLoginRes.status, 200);
    const adminCookie = extractSessionCookie(adminLoginRes.headers.get('set-cookie'));

    const treeRes = await fetch(`${base}/api/v1/org/tree`, { headers: { Cookie: adminCookie } });
    assert.equal(treeRes.status, 200);
    const treeBody = await treeRes.json();
    const deptId = treeBody.tree?.[0]?.id || null;

    // 1. Create member with email only (no username, no employee_id)
    const createRes1 = await fetch(`${base}/api/v1/org/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        email: 'Alice.Wang@GeekCloud.cn',
        display_name: '王爱丽丝',
        password: 'Abc!2345',
        role: 'employee',
        department_id: deptId
      })
    });
    assert.equal(createRes1.status, 201);
    const created1 = (await createRes1.json()).user;
    assert.equal(created1.username, 'alice.wang@geekcloud.cn');
    assert.equal(created1.email, 'Alice.Wang@GeekCloud.cn');
    assert.match(created1.employee_id, /^emp-\d{3,}$/);

    // 2. Create second member without employee_id -> increments sequentially
    const createRes2 = await fetch(`${base}/api/v1/org/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        email: 'bob.li@geekcloud.cn',
        display_name: '李鲍勃',
        password: 'Xyz#6789',
        role: 'employee',
        department_id: deptId
      })
    });
    assert.equal(createRes2.status, 201);
    const created2 = (await createRes2.json()).user;
    assert.equal(created2.username, 'bob.li@geekcloud.cn');
    assert.notEqual(created2.employee_id, created1.employee_id);
    const num1 = Number(created1.employee_id.replace('emp-', ''));
    const num2 = Number(created2.employee_id.replace('emp-', ''));
    assert.equal(num2, num1 + 1);

    // 3. Login with created email + password
    const userLogin1 = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice.wang@geekcloud.cn', password: 'Abc!2345' })
    });
    assert.equal(userLogin1.status, 200);

    // 4. Update email via PATCH -> username syncs to new lowercase email
    const patchRes = await fetch(`${base}/api/v1/org/users/${created1.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ email: 'Alice.New@GeekCloud.cn' })
    });
    assert.equal(patchRes.status, 200);
    const updated1 = (await patchRes.json()).user;
    assert.equal(updated1.username, 'alice.new@geekcloud.cn');
    assert.equal(updated1.email, 'Alice.New@GeekCloud.cn');

    // Old email no longer logs in; new email logs in
    const oldLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice.wang@geekcloud.cn', password: 'Abc!2345' })
    });
    assert.equal(oldLogin.status, 401);

    const newLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice.new@geekcloud.cn', password: 'Abc!2345' })
    });
    assert.equal(newLogin.status, 200);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI auth exchange endpoint redeems normalized code once and blocks replay', async () => {
  const { dir, dbPath, publicDir } = setupTempEnv();
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir
  });

  try {
    seedMultiTenantDemo(instance.repo);
    const base = instance.url;

    const startRes = await fetch(`${base}/api/auth/cli/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    const startData = await startRes.json();

    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'zhangwei', password: 'admin123' })
    });
    const cookie = extractSessionCookie(loginRes.headers.get('set-cookie'));

    const approveRes = await fetch(`${base}/api/auth/cli/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ request_id: startData.request_id, user_code: startData.user_code })
    });
    const approveData = await approveRes.json();
    assert.match(approveData.exchange_code, /^AF-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    // Invalid / unknown code returns 404
    const badRes = await fetch(`${base}/api/auth/cli/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ exchange_code: 'AF-0000-0000' })
    });
    assert.equal(badRes.status, 404);

    // Lowercase without hyphens still normalizes and succeeds once
    const normalizedInput = approveData.exchange_code.replace(/-/g, '').toLowerCase();
    const okRes = await fetch(`${base}/api/auth/cli/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ exchange_code: normalizedInput })
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.status, 'approved');
    assert.match(okBody.config.api_key, /^mr_pat_/);
    assert.equal(okBody.config.employee.id, 'emp-001');

    // Second exchange AND poll both see consumed
    const replayRes = await fetch(`${base}/api/auth/cli/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ exchange_code: approveData.exchange_code })
    });
    assert.equal(replayRes.status, 409);
    assert.equal((await replayRes.json()).status, 'consumed');

    const pollAfterRes = await fetch(`${base}/api/auth/cli/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request_id: startData.request_id, poll_secret: startData.poll_secret })
    });
    assert.equal((await pollAfterRes.json()).status, 'consumed');
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('employee_id never reuses deleted user IDs, cleans up user_api_keys, and enforces uniqueness', async () => {
  const { dir, dbPath, publicDir } = setupTempEnv();
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir
  });

  try {
    seedMultiTenantDemo(instance.repo);
    const base = instance.url;

    // 1. Create User A (auto emp-NNN), issue API key, ingest a session event, then delete User A
    const userA = instance.repo.createOrgUser({
      email: 'liubinbin@example.com',
      display_name: '刘斌斌',
      password: 'Password123!',
      role: 'employee',
      enterprise_id: 'ent-geekcloud'
    });
    const empNumA = Number(userA.employee_id.replace('emp-', ''));
    assert.ok(empNumA >= 1);

    const tokenA = instance.repo.issueUserApiKey(userA.id, 'cli-login');
    assert.match(tokenA, /^mr_pat_/);
    const ingestRes = await fetch(`${base}/api/v1/events/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({
        events: [
          {
            event_uid: 'emp-reuse-evt-1',
            agent_type: 'claude-code',
            hook_event: 'turn_complete',
            session_id: 'sess-liubinbin-1',
            timestamp: new Date().toISOString(),
            project: { key: 'proj-a', name: 'Project A' },
            model: 'claude-sonnet-4',
            prompt: '刘斌斌的历史任务',
            work_summary: '完成登录页'
          }
        ]
      })
    });
    assert.equal(ingestRes.status, 200);

    // Verify event was bound to userA's employee_id
    const preDeleteSessions = await fetch(`${base}/api/v1/sessions?days=30&mine_only=1`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(preDeleteSessions.status, 200);
    assert.equal((await preDeleteSessions.json()).total, 1);

    const deletedA = instance.repo.deleteOrgUser(userA.id);
    assert.equal(deletedA, true);

    // Deleted user's API key is removed and no longer authenticates
    const staleKeyCheck = await fetch(`${base}/api/v1/sessions?days=30&mine_only=1`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(staleKeyCheck.status, 401);

    // Creating User B auto-generates emp-(NNN+1), NOT User A's emp-NNN
    const userB = instance.repo.createOrgUser({
      email: 'wumengxue@example.com',
      display_name: '吴梦雪',
      password: 'Password123!',
      role: 'employee',
      enterprise_id: 'ent-geekcloud'
    });
    assert.notEqual(userB.employee_id, userA.employee_id);
    assert.equal(userB.employee_id, `emp-${String(empNumA + 1).padStart(3, '0')}`);

    // User B sees 0 sessions (never inherits User A's session)
    const tokenB = instance.repo.issueUserApiKey(userB.id, 'cli-login');
    assert.match(tokenB, /^mr_pat_/);
    const sessionsBRes = await fetch(`${base}/api/v1/sessions?days=30&mine_only=1`, {
      headers: { Authorization: `Bearer ${tokenB}` }
    });
    assert.equal(sessionsBRes.status, 200);
    const sessionsBBody = await sessionsBRes.json();
    assert.equal(sessionsBBody.total, 0);
    assert.deepEqual(sessionsBBody.sessions, []);

    // 2. Create User C (with 0 events), immediately delete User C, then create User D -> monotonic high-water mark prevents reuse
    const userC = instance.repo.createOrgUser({
      email: 'tempuser@example.com',
      display_name: '临时员工',
      password: 'Password123!',
      role: 'employee',
      enterprise_id: 'ent-geekcloud'
    });
    const empNumC = Number(userC.employee_id.replace('emp-', ''));
    assert.equal(empNumC, empNumA + 2);
    assert.equal(instance.repo.deleteOrgUser(userC.id), true);

    const userD = instance.repo.createOrgUser({
      email: 'newuser@example.com',
      display_name: '新员工',
      password: 'Password123!',
      role: 'employee',
      enterprise_id: 'ent-geekcloud'
    });
    assert.equal(userD.employee_id, `emp-${String(empNumC + 1).padStart(3, '0')}`);

    // 3. Explicitly assigning an active user's employee_id or a historical deleted user's employee_id throws 409
    assert.throws(
      () =>
        instance.repo.createOrgUser({
          email: 'dup-active@example.com',
          display_name: '冲突账号1',
          password: 'Password123!',
          role: 'employee',
          enterprise_id: 'ent-geekcloud',
          employee_id: userB.employee_id
        }),
      (err) => err.statusCode === 409
    );

    assert.throws(
      () =>
        instance.repo.createOrgUser({
          email: 'dup-history@example.com',
          display_name: '冲突账号2',
          password: 'Password123!',
          role: 'employee',
          enterprise_id: 'ent-geekcloud',
          employee_id: userA.employee_id
        }),
      (err) => err.statusCode === 409
    );

    assert.throws(
      () =>
        instance.repo.updateOrgUser(userD.id, {
          employee_id: userA.employee_id
        }),
      (err) => err.statusCode === 409
    );

    assert.throws(
      () =>
        instance.repo.updateOrgUser(userD.id, {
          employee_id: userB.employee_id
        }),
      (err) => err.statusCode === 409
    );
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
