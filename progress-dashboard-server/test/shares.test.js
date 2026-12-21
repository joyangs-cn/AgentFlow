import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..');
const STDIO_SCRIPT = path.join(SERVER_ROOT, 'src', 'mcp-stdio.js');

async function loginAs(baseUrl, username, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  assert.equal(res.status, 200, `Login failed for ${username}`);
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

async function mcpCall(baseUrl, token, id, toolName, args = {}) {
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
      params: { name: toolName, arguments: args }
    })
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  return {
    raw: body,
    isError: Boolean(body?.result?.isError),
    text: body?.result?.content?.[0]?.text || '',
    data: body?.result?.structuredContent || null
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
        resolve({ responses: lines.map((l) => JSON.parse(l)), stderr: stderrBuf });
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

function setupOrgAndUsers(repo) {
  const entA = repo.createEnterprise({ name: '星云科技', slug: 'nebula' });
  const entB = repo.createEnterprise({ name: '外部企业B', slug: 'ext-b' });

  const deptProduct = repo.createDepartment({ enterprise_id: entA.id, name: '产品部', code: 'PRD' });
  const deptDesign = repo.createDepartment({ enterprise_id: entA.id, name: '设计部', code: 'DES' });
  const deptRd = repo.createDepartment({ enterprise_id: entA.id, name: '研发中心', code: 'RD' });
  const deptFrontend = repo.createDepartment({
    enterprise_id: entA.id,
    parent_id: deptRd.id,
    name: '前端组',
    code: 'FE'
  });
  const deptQa = repo.createDepartment({ enterprise_id: entA.id, name: '测试部', code: 'QA' });
  const deptB = repo.createDepartment({ enterprise_id: entB.id, name: 'B公司产品部', code: 'BPRD' });

  const orgAdminA = repo.createOrgUser({
    username: 'admin_a',
    password: 'Password1!',
    display_name: '企业管理员A',
    role: 'org_admin',
    enterprise_id: entA.id,
    employee_id: 'emp-admin-a',
    email: 'admin-a@nebula.test'
  });
  const pmUser = repo.createOrgUser({
    username: 'pm_lin',
    password: 'Password1!',
    display_name: '林产品',
    role: 'employee',
    enterprise_id: entA.id,
    department_id: deptProduct.id,
    employee_id: 'emp-pm',
    email: 'pm@nebula.test'
  });
  const designUser = repo.createOrgUser({
    username: 'design_su',
    password: 'Password1!',
    display_name: '苏设计',
    role: 'employee',
    enterprise_id: entA.id,
    department_id: deptDesign.id,
    employee_id: 'emp-design',
    email: 'design@nebula.test'
  });
  const devUser = repo.createOrgUser({
    username: 'dev_chen',
    password: 'Password1!',
    display_name: '陈前端',
    role: 'employee',
    enterprise_id: entA.id,
    department_id: deptFrontend.id,
    employee_id: 'emp-dev',
    email: 'dev@nebula.test'
  });
  const qaUser = repo.createOrgUser({
    username: 'qa_zhao',
    password: 'Password1!',
    display_name: '赵测试',
    role: 'employee',
    enterprise_id: entA.id,
    department_id: deptQa.id,
    employee_id: 'emp-qa',
    email: 'qa@nebula.test'
  });
  const bystanderUser = repo.createOrgUser({
    username: 'other_wu',
    password: 'Password1!',
    display_name: '吴旁观',
    role: 'employee',
    enterprise_id: entA.id,
    department_id: deptQa.id,
    employee_id: 'emp-other',
    email: 'other@nebula.test'
  });
  const extUserB = repo.createOrgUser({
    username: 'user_b',
    password: 'Password1!',
    display_name: '外部用户B',
    role: 'employee',
    enterprise_id: entB.id,
    department_id: deptB.id,
    employee_id: 'emp-b',
    email: 'user@ext-b.test'
  });

  const now = Date.now();
  repo.ingestEvents([
    {
      event_uid: 'evt-pm-1',
      agent_type: 'claude-code',
      session_id: 'sess-pm-checkout',
      timestamp: new Date(now - 3600_000).toISOString(),
      enterprise_id: entA.id,
      department_id: deptProduct.id,
      employee_id: 'emp-pm',
      employee_name: '林产品',
      department: '产品部',
      project_key: 'checkout-v2',
      project_name: '新版收银台',
      git_branch: 'feat/checkout-v2',
      model: 'claude-sonnet-4-5',
      prompt: '梳理新版收银台的阶梯折扣与发票填写流程 PRD',
      response_summary: '已完成收银台改版需求拆解，明确优惠券与发票联动规则及异常兜底提示。',
      files_touched: ['docs/prd/checkout-v2.md'],
      total_tokens: 1500
    },
    {
      event_uid: 'evt-pm-2',
      agent_type: 'claude-code',
      session_id: 'sess-pm-checkout',
      timestamp: new Date(now - 3500_000).toISOString(),
      enterprise_id: entA.id,
      department_id: deptProduct.id,
      employee_id: 'emp-pm',
      employee_name: '林产品',
      department: '产品部',
      project_key: 'checkout-v2',
      project_name: '新版收银台',
      model: 'claude-sonnet-4-5',
      prompt: '补充移动端底部吸顶结算栏与风控拦截弹窗状态',
      response_summary: '已补充移动端交互状态机，冻结 5 种订单校验错误码。',
      files_touched: ['docs/prd/checkout-v2.md', 'docs/prd/error-codes.json'],
      total_tokens: 1200
    },
    {
      event_uid: 'evt-design-1',
      agent_type: 'cursor',
      session_id: 'sess-design-checkout',
      timestamp: new Date(now - 2400_000).toISOString(),
      enterprise_id: entA.id,
      department_id: deptDesign.id,
      employee_id: 'emp-design',
      employee_name: '苏设计',
      department: '设计部',
      project_key: 'checkout-v2',
      project_name: '新版收银台',
      model: 'claude-sonnet-4-5',
      prompt: '承接产品收银台 PRD，输出设计规范 Token 与桌面/移动端组件布局',
      response_summary: '已输出 Figma 标注规范、间距变量与 5 个异常状态视觉弹窗切图。',
      files_touched: ['design/checkout-tokens.json', 'design/checkout-spec.md'],
      total_tokens: 2100
    },
    {
      event_uid: 'evt-dev-1',
      agent_type: 'codex',
      session_id: 'sess-dev-checkout',
      timestamp: new Date(now - 1200_000).toISOString(),
      enterprise_id: entA.id,
      department_id: deptFrontend.id,
      employee_id: 'emp-dev',
      employee_name: '陈前端',
      department: '前端组',
      project_key: 'checkout-v2',
      project_name: '新版收银台',
      git_branch: 'feat/checkout-v2',
      model: 'gpt-5-codex',
      prompt: '按设计规范实现新版收银台组件和错误码提示状态机',
      response_summary: '已完成 CheckoutSummary 与 RiskModal 组件实现，单测覆盖全部 5 个错误码。',
      files_touched: ['src/pages/CheckoutSummary.tsx', 'src/components/RiskModal.tsx'],
      total_tokens: 3400
    },
    {
      event_uid: 'evt-ext-b-1',
      agent_type: 'codex',
      session_id: 'sess-ext-b',
      timestamp: new Date(now - 1000_000).toISOString(),
      enterprise_id: entB.id,
      department_id: deptB.id,
      employee_id: 'emp-b',
      employee_name: '外部用户B',
      department: 'B公司产品部',
      project_key: 'b-proj',
      project_name: 'B项目',
      model: 'gpt-5-codex',
      prompt: 'B公司内部会话',
      response_summary: 'B公司响应',
      total_tokens: 500
    }
  ]);

  return {
    entA,
    entB,
    deptProduct,
    deptDesign,
    deptRd,
    deptFrontend,
    deptQa,
    deptB,
    orgAdminA,
    pmUser,
    designUser,
    devUser,
    qaUser,
    bystanderUser,
    extUserB
  };
}

test('Session sharing supports full PM -> Design -> Dev(subtree) -> PM+QA relay via REST and MCP', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-shares-relay-'));
  const dbPath = path.join(dir, 'shares.db');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    authEnabled: true,
    adminPassword: 'AdminPassword1!'
  });

  try {
    const ctx = setupOrgAndUsers(instance.repo);

    const pmAuth = await loginAs(instance.url, 'pm_lin', 'Password1!');
    const designAuth = await loginAs(instance.url, 'design_su', 'Password1!');
    const devAuth = await loginAs(instance.url, 'dev_chen', 'Password1!');
    const qaAuth = await loginAs(instance.url, 'qa_zhao', 'Password1!');

    // 1. Employee can fetch colleagues list locked to own enterprise (no ingest_key exposed)
    const colRes = await apiJson(instance.url, '/api/v1/shares/colleagues', { cookie: pmAuth.cookie });
    assert.equal(colRes.status, 200);
    assert.equal(colRes.body.enterprise.id, ctx.entA.id);
    assert.equal(colRes.body.enterprise.ingest_key, undefined);
    assert.ok(colRes.body.users.some((u) => u.username === 'design_su'));
    assert.ok(!colRes.body.users.some((u) => u.username === 'user_b'));

    // Employee can list own shareable sessions
    const mySessRes = await apiJson(instance.url, '/api/v1/shares/my-sessions', { cookie: pmAuth.cookie });
    assert.equal(mySessRes.status, 200);
    assert.equal(mySessRes.body.sessions.length, 1);
    assert.equal(mySessRes.body.sessions[0].session_id, 'sess-pm-checkout');

    // 2. PM shares planning session to Designer via REST
    const share1Res = await apiJson(instance.url, '/api/v1/shares', {
      method: 'POST',
      cookie: pmAuth.cookie,
      body: {
        session_id: 'sess-pm-checkout',
        stage: 'product',
        title: '新版收银台 PRD 规划',
        handoff_note: '请重点关注 5 种风控错误码弹窗和底部吸顶栏交互',
        user_ids: [ctx.designUser.id]
      }
    });
    assert.equal(share1Res.status, 201);
    const share1 = share1Res.body.share;
    assert.ok(share1.id.startsWith('shr_'));
    assert.equal(share1.stage, 'product');
    assert.equal(share1.stage_label, '产品规划');
    assert.ok(share1.mcp_prompt.startsWith('【AgentFlow MCP 调用配置】'));
    assert.ok(share1.mcp_prompt.includes(`${instance.url}/mcp`));
    assert.ok(share1.mcp_prompt.includes('Authorization: Bearer <你的个人 API Key (mr_pat_...)>'));
    assert.ok(share1.mcp_prompt.includes(`get_shared_session(share_id="${share1.id}")`));

    // PM uploads a long text deliverable (> 1200 chars) + PNG mockup onto share1
    const longSpec = `${'# 收银台规范\n'}${'- 细则条目 A\n'.repeat(120)}`;
    const upSpecRes = await fetch(
      `${instance.url}/api/v1/shares/${encodeURIComponent(share1.id)}/artifacts?filename=${encodeURIComponent('checkout-spec.md')}&mime_type=${encodeURIComponent('text/markdown')}&note=${encodeURIComponent('完整PRD文档')}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${pmAuth.pat}`, 'Content-Type': 'text/markdown' },
        body: Buffer.from(longSpec, 'utf8')
      }
    );
    assert.equal(upSpecRes.status, 201);
    const upSpecBody = await upSpecRes.json();
    const specArt = upSpecBody.artifact;
    assert.ok(upSpecBody.mcp_prompt.includes('checkout-spec.md'));
    assert.ok(upSpecBody.mcp_prompt.includes('get_shared_artifact'));

    const mockPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x02]);
    const upPngRes = await fetch(
      `${instance.url}/api/v1/shares/${encodeURIComponent(share1.id)}/artifacts?filename=wireframe.png&mime_type=image%2Fpng`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${pmAuth.pat}`, 'Content-Type': 'image/png' },
        body: mockPng
      }
    );
    assert.equal(upPngRes.status, 201);
    const pngArt = (await upPngRes.json()).artifact;

    // 3. Designer lists shares via MCP -> sees 1 unacknowledged share with artifact-aware mcp_prompt
    const designList = await mcpCall(instance.url, designAuth.pat, 1, 'list_shared_sessions', {
      box: 'received',
      unacknowledged_only: true
    });
    assert.equal(designList.isError, false);
    assert.equal(designList.data.total, 1);
    assert.equal(designList.data.unacknowledged_count, 1);
    assert.equal(designList.data.shares[0].id, share1.id);
    assert.ok(designList.data.shares[0].mcp_prompt.includes('checkout-spec.md'));
    assert.ok(designList.data.shares[0].artifacts[0].download_url.startsWith(`${instance.url}/api/v1/shares/`));

    // Designer fetches shared session via MCP -> receives memory_brief + chronological events + hydrated download_url
    const designRead = await mcpCall(instance.url, designAuth.pat, 2, 'get_shared_session', {
      share_id: share1.id
    });
    assert.equal(designRead.isError, false);
    assert.equal(designRead.data.events.length, 2);
    assert.equal(designRead.data.events[0].event_uid, 'evt-pm-1');
    assert.match(designRead.data.memory_brief, /新版收银台 PRD 规划/);
    assert.match(designRead.data.memory_brief, /5 种风控错误码/);
    assert.match(designRead.data.memory_brief, /get_shared_artifact/);
    assert.ok(designRead.data.artifacts[0].download_url.startsWith(`${instance.url}/api/v1/shares/`));
    assert.ok(designRead.data.mcp_prompt.includes('wireframe.png'));

    // Designer reads chunked text artifact via MCP get_shared_artifact
    const readSpecPage1 = await mcpCall(instance.url, designAuth.pat, 21, 'get_shared_artifact', {
      share_id: share1.id,
      artifact_id: specArt.id,
      offset: 0,
      max_chars: 1000
    });
    assert.equal(readSpecPage1.isError, false);
    assert.equal(readSpecPage1.data.is_text, true);
    assert.equal(readSpecPage1.data.has_more, true);
    assert.equal(readSpecPage1.data.next_offset, 1000);
    assert.equal(readSpecPage1.data.content, longSpec.slice(0, 1000));

    const readSpecPage2 = await mcpCall(instance.url, designAuth.pat, 22, 'get_shared_artifact', {
      share_id: share1.id,
      artifact_id: specArt.id,
      offset: readSpecPage1.data.next_offset,
      max_chars: 1000
    });
    assert.equal(readSpecPage2.isError, false);
    assert.equal(readSpecPage2.data.has_more, false);
    assert.equal(readSpecPage1.data.content + readSpecPage2.data.content, longSpec);

    // Designer reads PNG artifact via MCP get_shared_artifact -> receives inline image block
    const readPng = await mcpCall(instance.url, designAuth.pat, 23, 'get_shared_artifact', {
      share_id: share1.id,
      artifact_id: pngArt.id
    });
    assert.equal(readPng.isError, false);
    assert.equal(readPng.data.is_image, true);
    assert.equal(readPng.raw.result.content.length, 2);
    assert.equal(readPng.raw.result.content[1].type, 'image');
    assert.equal(readPng.raw.result.content[1].mimeType, 'image/png');
    assert.equal(Buffer.from(readPng.raw.result.content[1].data, 'base64').equals(mockPng), true);

    // Designer acknowledges memory formation via MCP
    const designAck = await mcpCall(instance.url, designAuth.pat, 3, 'acknowledge_shared_session', {
      share_id: share1.id,
      memory_note: '已吸收 PRD 流程及 5 个风控错误码状态机，准备输出设计规范',
      linked_session_id: 'sess-design-checkout'
    });
    assert.equal(designAck.isError, false);
    assert.equal(designAck.data.receipt.status, 'acknowledged');

    // 4. Designer relays own design session to parent department "研发中心" via MCP
    const designRelay = await mcpCall(instance.url, designAuth.pat, 4, 'share_session', {
      session_id: 'sess-design-checkout',
      stage: 'design',
      title: '新版收银台设计规范与切图',
      handoff_note: '已输出 design/checkout-tokens.json，请前端按 token 实现',
      parent_share_id: share1.id,
      departments: ['研发中心']
    });
    assert.equal(designRelay.isError, false);
    const share2 = designRelay.data;
    assert.equal(share2.parent_share_id, share1.id);
    assert.equal(share2.root_share_id, share1.id);

    // 5. Dev (in child department "前端组" under "研发中心") sees share2 via MCP subtree match!
    const devList = await mcpCall(instance.url, devAuth.pat, 5, 'list_shared_sessions', {
      box: 'received'
    });
    assert.equal(devList.isError, false);
    assert.equal(devList.data.total, 1);
    assert.equal(devList.data.shares[0].id, share2.id);

    const devRead = await mcpCall(instance.url, devAuth.pat, 6, 'get_shared_session', {
      share_id: share2.id
    });
    assert.equal(devRead.isError, false);
    assert.equal(devRead.data.relay_chain.length, 2);
    assert.equal(devRead.data.relay_chain[0].stage, 'product');
    assert.equal(devRead.data.relay_chain[1].stage, 'design');
    assert.equal(devRead.data.relay_chain[1].is_current, true);

    await mcpCall(instance.url, devAuth.pat, 7, 'acknowledge_shared_session', {
      share_id: share2.id,
      memory_note: '已读取设计 tokens，开始编码实现',
      linked_session_id: 'sess-dev-checkout'
    });

    // 6. Dev relays dev session back to PM & QA
    const devRelay = await mcpCall(instance.url, devAuth.pat, 8, 'share_session', {
      session_id: 'sess-dev-checkout',
      stage: 'dev',
      title: '新版收银台前端已提测',
      handoff_note: '分支 feat/checkout-v2，单测全部通过，请产品和 QA 验收',
      parent_share_id: share2.id,
      recipients: ['林产品', 'qa@nebula.test']
    });
    assert.equal(devRelay.isError, false);
    const share3 = devRelay.data;

    // QA reads share3 -> sees full 3-step relay chain (product -> design -> dev)
    const qaRead = await mcpCall(instance.url, qaAuth.pat, 9, 'get_shared_session', {
      share_id: share3.id
    });
    assert.equal(qaRead.isError, false);
    assert.equal(qaRead.data.relay_chain.length, 3);
    assert.deepEqual(
      qaRead.data.relay_chain.map((s) => s.stage),
      ['product', 'design', 'dev']
    );
    assert.deepEqual(
      qaRead.data.relay_chain.map((s) => s.round_number),
      [1, 2, 3]
    );
    assert.deepEqual(qaRead.data.relay_chain[0].children_ids, [share2.id]);
    assert.deepEqual(qaRead.data.relay_chain[1].children_ids, [share3.id]);
    assert.equal(qaRead.data.relay_chain[0].elapsed_since_parent_ms, null);
    assert.equal(typeof qaRead.data.relay_chain[1].elapsed_since_parent_ms, 'number');
    assert.ok(qaRead.data.relay_chain[1].elapsed_since_parent_ms >= 0);
    assert.equal(
      qaRead.data.relay_chain[1].latest_memory_note,
      '已读取设计 tokens，开始编码实现'
    );
    assert.equal(qaRead.data.relay_chain[1].absorption_notes.length, 1);
    assert.ok(qaRead.data.relay_chain[1].receipt_summary.handed_off_count >= 1);
    assert.ok(Array.isArray(qaRead.data.relay_chain[1].agent_types));
    assert.ok(Array.isArray(qaRead.data.relay_chain[1].targets));
    assert.equal(qaRead.data.relay_chain[1].artifact_count, 0);
    assert.equal(qaRead.data.events[0].event_uid, 'evt-dev-1');

    // Parallel branch from share1 directly to QA gives round_number=2 and multiple children on root
    const branchRelay = await mcpCall(instance.url, designAuth.pat, 10, 'share_session', {
      session_id: 'sess-design-checkout',
      stage: 'qa',
      title: '并行测试分支',
      handoff_note: '同步给 QA 预检',
      parent_share_id: share1.id,
      recipients: ['qa@nebula.test']
    });
    assert.equal(branchRelay.isError, false);
    const branchRead = await mcpCall(instance.url, qaAuth.pat, 11, 'get_shared_session', {
      share_id: branchRelay.data.id
    });
    assert.equal(branchRead.isError, false);
    const rootNode = branchRead.data.relay_chain.find((s) => s.id === share1.id);
    const branchNode = branchRead.data.relay_chain.find((s) => s.id === branchRelay.data.id);
    assert.equal(rootNode.children_ids.length, 2);
    assert.equal(branchNode.round_number, 2);
    assert.equal(branchNode.depth, 2);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Session sharing enforces RBAC, cross-tenant isolation, edit/revoke permissions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-shares-rbac-'));
  const dbPath = path.join(dir, 'shares-rbac.db');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    authEnabled: true,
    adminPassword: 'AdminPassword1!'
  });

  try {
    const ctx = setupOrgAndUsers(instance.repo);

    const pmAuth = await loginAs(instance.url, 'pm_lin', 'Password1!');
    const designAuth = await loginAs(instance.url, 'design_su', 'Password1!');
    const bystanderAuth = await loginAs(instance.url, 'other_wu', 'Password1!');
    const extBAuth = await loginAs(instance.url, 'user_b', 'Password1!');
    const adminAAuth = await loginAs(instance.url, 'admin_a', 'Password1!');

    // Employee cannot share someone else's session outside their RBAC scope
    const hijackRes = await apiJson(instance.url, '/api/v1/shares', {
      method: 'POST',
      cookie: bystanderAuth.cookie,
      body: {
        session_id: 'sess-pm-checkout',
        user_ids: [ctx.designUser.id]
      }
    });
    assert.equal(hijackRes.status, 404);

    // Cross-enterprise target rejection
    const crossTargetRes = await apiJson(instance.url, '/api/v1/shares', {
      method: 'POST',
      cookie: pmAuth.cookie,
      body: {
        session_id: 'sess-pm-checkout',
        user_ids: [ctx.extUserB.id]
      }
    });
    assert.equal(crossTargetRes.status, 403);

    // PM creates valid share to Designer
    const createdRes = await apiJson(instance.url, '/api/v1/shares', {
      method: 'POST',
      cookie: pmAuth.cookie,
      body: {
        session_id: 'sess-pm-checkout',
        stage: 'product',
        title: '收银台需求',
        user_ids: [ctx.designUser.id]
      }
    });
    assert.equal(createdRes.status, 201);
    const shareId = createdRes.body.share.id;

    // Unrelated colleague in same enterprise cannot view
    const bystanderGet = await apiJson(instance.url, `/api/v1/shares/${shareId}`, {
      cookie: bystanderAuth.cookie
    });
    assert.equal(bystanderGet.status, 403);

    // External enterprise user cannot view via REST or MCP
    const extGet = await apiJson(instance.url, `/api/v1/shares/${shareId}`, {
      cookie: extBAuth.cookie
    });
    assert.equal(extGet.status, 403);
    const extMcpGet = await mcpCall(instance.url, extBAuth.pat, 1, 'get_shared_session', {
      share_id: shareId
    });
    assert.equal(extMcpGet.isError, true);

    // Recipient cannot PATCH or DELETE someone else's share
    const designPatch = await apiJson(instance.url, `/api/v1/shares/${shareId}`, {
      method: 'PATCH',
      cookie: designAuth.cookie,
      body: { title: '篡改标题' }
    });
    assert.equal(designPatch.status, 403);

    const designDelete = await apiJson(instance.url, `/api/v1/shares/${shareId}`, {
      method: 'DELETE',
      cookie: designAuth.cookie
    });
    assert.equal(designDelete.status, 403);

    // Sharer can update share
    const pmPatch = await apiJson(instance.url, `/api/v1/shares/${shareId}`, {
      method: 'PATCH',
      cookie: pmAuth.cookie,
      body: { title: '收银台需求 v2', handoff_note: '更新说明' }
    });
    assert.equal(pmPatch.status, 200);
    assert.equal(pmPatch.body.share.title, '收银台需求 v2');

    // Org admin can inspect & revoke share
    const adminDel = await apiJson(instance.url, `/api/v1/shares/${shareId}`, {
      method: 'DELETE',
      cookie: adminAAuth.cookie
    });
    assert.equal(adminDel.status, 200);
    assert.equal(adminDel.body.status, 'revoked');

    // After revocation, recipient sees 404 on REST and isError on MCP, and inbox is empty
    const designAfterRevoke = await apiJson(instance.url, `/api/v1/shares/${shareId}`, {
      cookie: designAuth.cookie
    });
    assert.equal(designAfterRevoke.status, 404);

    const designMcpAfterRevoke = await mcpCall(instance.url, designAuth.pat, 2, 'get_shared_session', {
      share_id: shareId
    });
    assert.equal(designMcpAfterRevoke.isError, true);

    const designListAfterRevoke = await mcpCall(instance.url, designAuth.pat, 3, 'list_shared_sessions', {
      box: 'received'
    });
    assert.equal(designListAfterRevoke.data.total, 0);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp-stdio.js supports session sharing tools in remote SERVER_URL mode with personal PAT', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-shares-stdio-'));
  const dbPath = path.join(dir, 'shares-stdio.db');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    authEnabled: true,
    adminPassword: 'AdminPassword1!'
  });

  try {
    setupOrgAndUsers(instance.repo);
    const pmAuth = await loginAs(instance.url, 'pm_lin', 'Password1!');
    const designAuth = await loginAs(instance.url, 'design_su', 'Password1!');

    // PM shares via stdio MCP
    const pmStdio = await runStdioMcpSession(
      { SERVER_URL: instance.url, ADMIN_API_KEY: pmAuth.pat },
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'share_session',
            arguments: {
              session_id: 'sess-pm-checkout',
              stage: 'product',
              title: 'Stdio 分享测试',
              handoff_note: '来自 stdio MCP 的接力',
              recipients: ['苏设计']
            }
          }
        }
      ]
    );
    assert.equal(pmStdio.responses.length, 2);
    assert.equal(pmStdio.responses[1].result.isError, false);
    const shareObj = pmStdio.responses[1].result.structuredContent;
    assert.ok(shareObj.id.startsWith('shr_'));

    // PM attaches a local artifact onto shareObj before Designer reads via stdio MCP
    const stdioArtText = 'Stdio artifact markdown body';
    const upStdioArt = await fetch(
      `${instance.url}/api/v1/shares/${encodeURIComponent(shareObj.id)}/artifacts?filename=stdio-notes.md&mime_type=text%2Fmarkdown`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${pmAuth.pat}`, 'Content-Type': 'text/markdown' },
        body: Buffer.from(stdioArtText, 'utf8')
      }
    );
    assert.equal(upStdioArt.status, 201);
    const stdioArtId = (await upStdioArt.json()).artifact.id;

    // Designer lists, reads session & artifact, and acknowledges via stdio MCP
    const designStdio = await runStdioMcpSession(
      { SERVER_URL: instance.url, ADMIN_API_KEY: designAuth.pat },
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_shared_sessions', arguments: {} } },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'get_shared_session', arguments: { share_id: shareObj.id } }
        },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'get_shared_artifact', arguments: { share_id: shareObj.id, artifact_id: stdioArtId } }
        },
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'acknowledge_shared_session',
            arguments: { share_id: shareObj.id, memory_note: 'stdio 记忆确认' }
          }
        }
      ]
    );
    assert.equal(designStdio.responses.length, 5);
    assert.equal(designStdio.responses[1].result.structuredContent.total, 1);
    assert.equal(designStdio.responses[2].result.structuredContent.events.length, 2);
    assert.ok(designStdio.responses[2].result.structuredContent.artifacts[0].download_url.startsWith(`${instance.url}/api/v1/shares/`));
    assert.equal(designStdio.responses[3].result.structuredContent.is_text, true);
    assert.equal(designStdio.responses[3].result.structuredContent.content, stdioArtText);
    assert.equal(designStdio.responses[4].result.structuredContent.receipt.status, 'acknowledged');
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Relay status transitions: pending, ignored, acknowledged, and handed_off with downstream_count', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-shares-status-'));
  const dbPath = path.join(dir, 'shares-status.db');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    authEnabled: true,
    adminPassword: 'AdminPassword1!'
  });

  try {
    setupOrgAndUsers(instance.repo);
    const pmAuth = await loginAs(instance.url, 'pm_lin', 'Password1!');
    const designAuth = await loginAs(instance.url, 'design_su', 'Password1!');

    const createRes = await apiJson(instance.url, '/api/v1/shares', {
      method: 'POST',
      token: pmAuth.pat,
      body: {
        session_id: 'sess-pm-checkout',
        stage: 'product',
        title: '收银台状态流转测试',
        user_ids: [designAuth.user.id]
      }
    });
    assert.equal(createRes.status, 201);
    const share1 = createRes.body.share;

    // 1. Ignore -> my_status=ignored, unacknowledged_count=0
    const ignoreRes = await apiJson(instance.url, `/api/v1/shares/${encodeURIComponent(share1.id)}/ack`, {
      method: 'POST',
      token: designAuth.pat,
      body: { status: 'ignored' }
    });
    assert.equal(ignoreRes.status, 200);
    assert.equal(ignoreRes.body.receipt.status, 'ignored');

    let recvList = await apiJson(instance.url, '/api/v1/shares?box=received', { token: designAuth.pat });
    assert.equal(recvList.status, 200);
    assert.equal(recvList.body.unacknowledged_count, 0);
    assert.equal(recvList.body.shares[0].my_status, 'ignored');

    // 2. Restore to pending -> my_status=pending, unacknowledged_count=1
    const restoreRes = await apiJson(instance.url, `/api/v1/shares/${encodeURIComponent(share1.id)}/ack`, {
      method: 'POST',
      token: designAuth.pat,
      body: { status: 'pending' }
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.body.receipt.status, 'pending');

    recvList = await apiJson(instance.url, '/api/v1/shares?box=received', { token: designAuth.pat });
    assert.equal(recvList.body.unacknowledged_count, 1);
    assert.equal(recvList.body.shares[0].my_status, 'pending');

    // 3. Acknowledge -> my_status=acknowledged, unacknowledged_count=0
    const ackRes = await apiJson(instance.url, `/api/v1/shares/${encodeURIComponent(share1.id)}/ack`, {
      method: 'POST',
      token: designAuth.pat,
      body: { status: 'acknowledged' }
    });
    assert.equal(ackRes.status, 200);
    assert.equal(ackRes.body.receipt.status, 'acknowledged');

    recvList = await apiJson(instance.url, '/api/v1/shares?box=received', { token: designAuth.pat });
    assert.equal(recvList.body.unacknowledged_count, 0);
    assert.equal(recvList.body.shares[0].my_status, 'acknowledged');

    // 4. Create downstream share -> parent automatically gets my_status=handed_off & downstream_count=1
    const childRes = await apiJson(instance.url, '/api/v1/shares', {
      method: 'POST',
      token: designAuth.pat,
      body: {
        session_id: 'sess-design-checkout',
        parent_share_id: share1.id,
        stage: 'design',
        title: '下游设计稿移交',
        departments: ['研发中心']
      }
    });
    assert.equal(childRes.status, 201);

    recvList = await apiJson(instance.url, '/api/v1/shares?box=received', { token: designAuth.pat });
    assert.equal(recvList.body.shares[0].my_status, 'handed_off');
    assert.equal(recvList.body.shares[0].downstream_count, 1);

    const pmSent = await apiJson(instance.url, '/api/v1/shares?box=sent', { token: pmAuth.pat });
    assert.equal(pmSent.status, 200);
    assert.equal(pmSent.body.shares[0].downstream_count, 1);
    assert.equal(pmSent.body.shares[0].handed_off_count, 1);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Branching relay DAG redacts unauthorized sibling branch metadata and blocks sibling artifacts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-shares-branch-sec-'));
  const dbPath = path.join(dir, 'shares-branch-sec.db');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    authEnabled: true,
    adminPassword: 'AdminPassword1!'
  });

  try {
    const repo = instance.repo;
    const ent = repo.createEnterprise({ slug: 'branchsec', name: 'BranchSec Inc' });
    const dept = repo.createDepartment({ enterprise_id: ent.id, name: 'Product' });

    repo.createOrgUser({ username: 'alice', password: 'Password1!', display_name: 'Alice', role: 'employee', employee_id: 'alice', enterprise_id: ent.id, department_id: dept.id });
    repo.createOrgUser({ username: 'bob', password: 'Password1!', display_name: 'Bob', role: 'employee', employee_id: 'bob', enterprise_id: ent.id, department_id: dept.id });
    repo.createOrgUser({ username: 'legal', password: 'Password1!', display_name: 'Legal', role: 'employee', employee_id: 'legal', enterprise_id: ent.id, department_id: dept.id });
    repo.createOrgUser({ username: 'qa', password: 'Password1!', display_name: 'QA', role: 'employee', employee_id: 'qa', enterprise_id: ent.id, department_id: dept.id });

    const now = new Date().toISOString();
    repo.ingestEvents([
      {
        event_uid: 'evt-br-1',
        agent_type: 'claude-code',
        hook_event: 'Stop',
        session_id: 'sess-br-1',
        timestamp: now,
        enterprise_id: ent.id,
        department_id: dept.id,
        employee_id: 'alice',
        employee_name: 'Alice',
        project_key: 'branchsec/app',
        project_name: 'App',
        prompt: 'Root session',
        response_summary: 'Root done'
      },
      {
        event_uid: 'evt-br-2',
        agent_type: 'codex',
        hook_event: 'Stop',
        session_id: 'sess-br-2',
        timestamp: now,
        enterprise_id: ent.id,
        department_id: dept.id,
        employee_id: 'bob',
        employee_name: 'Bob',
        project_key: 'branchsec/app',
        project_name: 'App',
        prompt: 'Dev branch',
        response_summary: 'Dev done'
      }
    ], { enterpriseId: ent.id });

    const alice = await loginAs(instance.url, 'alice', 'Password1!');
    const bob = await loginAs(instance.url, 'bob', 'Password1!');
    const legal = await loginAs(instance.url, 'legal', 'Password1!');
    const qa = await loginAs(instance.url, 'qa', 'Password1!');

    // Round 1: Alice -> Bob
    const r1Res = await apiJson(instance.url, '/api/v1/shares', {
      method: 'POST',
      token: alice.pat,
      body: { session_id: 'sess-br-1', stage: 'product', title: 'Round1 Public Spec', handoff_note: 'Public root note', user_ids: [bob.user.id] }
    });
    assert.equal(r1Res.status, 201);
    const r1 = r1Res.body.share;

    // Upload Round 1 artifact (should be visible to downstream ancestor QA)
    const r1ArtRes = await fetch(`${instance.url}/api/v1/shares/${encodeURIComponent(r1.id)}/artifacts?filename=public-prd.md`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${alice.pat}`,
        'Content-Type': 'text/markdown'
      },
      body: '# Public PRD\nShared root spec.'
    });
    assert.equal(r1ArtRes.status, 201);
    const r1Art = (await r1ArtRes.json()).artifact;

    // Branch 2A: Alice -> Legal ONLY (confidential sibling branch)
    const b2aRes = await apiJson(instance.url, '/api/v1/shares', {
      method: 'POST',
      token: alice.pat,
      body: {
        session_id: 'sess-br-1',
        parent_share_id: r1.id,
        stage: 'review',
        title: 'TOP_SECRET_M_AND_A_TITLE',
        handoff_note: 'CONFIDENTIAL_LEGAL_CLAUSE',
        user_ids: [legal.user.id]
      }
    });
    assert.equal(b2aRes.status, 201);
    const b2a = b2aRes.body.share;

    // Legal records an absorption note on Branch 2A
    await apiJson(instance.url, `/api/v1/shares/${encodeURIComponent(b2a.id)}/ack`, {
      method: 'POST',
      token: legal.pat,
      body: { status: 'acknowledged', memory_note: 'SECRET_LEGAL_MEMORY_NOTE' }
    });

    // Alice uploads confidential artifact on Branch 2A
    const legalArtRes = await fetch(`${instance.url}/api/v1/shares/${encodeURIComponent(b2a.id)}/artifacts?filename=legal-secret.md`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${alice.pat}`,
        'Content-Type': 'text/markdown'
      },
      body: 'CONFIDENTIAL_LEGAL_BODY'
    });
    assert.equal(legalArtRes.status, 201);
    const legalArt = (await legalArtRes.json()).artifact;

    // Branch 2B: Bob -> QA
    const b2bRes = await apiJson(instance.url, '/api/v1/shares', {
      method: 'POST',
      token: bob.pat,
      body: {
        session_id: 'sess-br-2',
        parent_share_id: r1.id,
        stage: 'dev',
        title: 'QA Handoff Branch',
        handoff_note: 'Please test build',
        user_ids: [qa.user.id]
      }
    });
    assert.equal(b2bRes.status, 201);
    const b2b = b2bRes.body.share;

    // QA reads Branch 2B detail
    const qaDetail = await apiJson(instance.url, `/api/v1/shares/${encodeURIComponent(b2b.id)}`, {
      token: qa.pat
    });
    assert.equal(qaDetail.status, 200);

    // Round 1 ancestor is readable, including public-prd.md
    const rootNode = qaDetail.body.relay_chain.find((n) => n.id === r1.id);
    assert.ok(rootNode);
    assert.equal(rootNode.is_restricted, false);
    assert.equal(rootNode.title, 'Round1 Public Spec');
    assert.equal(qaDetail.body.chain_artifacts.some((a) => a.id === r1Art.id), true);

    // Branch 2A sibling is REDACTED
    const sibNode = qaDetail.body.relay_chain.find((n) => n.id === b2a.id);
    assert.ok(sibNode);
    assert.equal(sibNode.is_restricted, true);
    assert.equal(sibNode.can_view_detail, false);
    assert.notEqual(sibNode.title, 'TOP_SECRET_M_AND_A_TITLE');
    assert.equal(sibNode.handoff_note, '');
    assert.equal(sibNode.shared_by_name, '');
    assert.deepEqual(sibNode.targets, []);
    assert.deepEqual(sibNode.absorption_notes, []);
    assert.equal(sibNode.latest_memory_note, '');
    assert.deepEqual(sibNode.artifacts, []);
    assert.equal(sibNode.artifact_count, 0);

    // Confidential sibling artifact MUST NOT appear in chain_artifacts, memory_brief, mcp_prompt, or share list count
    assert.equal(qaDetail.body.chain_artifacts.some((a) => a.id === legalArt.id), false);
    assert.equal(qaDetail.body.share.chain_artifact_count, 1);
    const serialized = JSON.stringify(qaDetail.body);
    assert.equal(serialized.includes('TOP_SECRET_M_AND_A_TITLE'), false);
    assert.equal(serialized.includes('CONFIDENTIAL_LEGAL_CLAUSE'), false);
    assert.equal(serialized.includes('SECRET_LEGAL_MEMORY_NOTE'), false);
    assert.equal(serialized.includes('CONFIDENTIAL_LEGAL_BODY'), false);
    assert.equal(serialized.includes('legal-secret.md'), false);

    // QA direct download attempt against sibling artifact via Branch 2B returns 403
    const dlDenied = await fetch(
      `${instance.url}/api/v1/shares/${encodeURIComponent(b2b.id)}/artifacts/${encodeURIComponent(legalArt.id)}/download`,
      { headers: { Authorization: `Bearer ${qa.pat}` } }
    );
    assert.equal(dlDenied.status, 403);

    // QA inbox list also excludes sibling artifact count and filename from mcp_prompt
    const qaList = await apiJson(instance.url, '/api/v1/shares?box=received', { token: qa.pat });
    assert.equal(qaList.status, 200);
    const qaCard = qaList.body.shares.find((s) => s.id === b2b.id);
    assert.ok(qaCard);
    assert.equal(qaCard.chain_artifact_count, 1);
    assert.equal(String(qaCard.mcp_prompt || '').includes('legal-secret.md'), false);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
