import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startServer } from '../src/server.js';
import { buildDemoEvents } from '../scripts/seed-demo.js';

function setupTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-api-test-'));
  const publicDir = path.join(dir, 'public');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><html><body>OK</body></html>', 'utf8');
  return {
    dir,
    dbPath: path.join(dir, 'api.db'),
    publicDir
  };
}

test('REST API endpoints, auth enforcement, ingestion, and static serving', async () => {
  const { dir, dbPath, publicDir } = setupTempEnv();
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir,
    ingestApiKey: 'ingest-secret-key',
    adminApiKey: 'admin-secret-key'
  });

  try {
    const base = instance.url;

    // 1. Public health check
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.version, '0.2.32');
    assert.equal(health.db_events, 0);
    assert.equal(health.auth_required, true);
    assert.equal(health.ingest_auth_required, true);
    assert.equal(health.admin_auth_required, true);
    assert.equal(health.demo_sandbox_enabled, false);

    // 1.1 Public release notes
    const rnRes = await fetch(`${base}/api/release-notes`);
    assert.equal(rnRes.status, 200);
    const rnPayload = await rnRes.json();
    assert.equal(rnPayload.latest_version, '0.2.32');
    assert.ok(Array.isArray(rnPayload.releases) && rnPayload.releases.length > 0);
    const v0229 = rnPayload.releases.find((item) => item.version === '0.2.32');
    assert.ok(v0229);
    assert.ok(typeof v0229.summary === 'string' && v0229.summary.length > 0);
    assert.ok(Array.isArray(v0229.highlights) && v0229.highlights.length > 0);

    // 2. Auth enforcement on ingest & admin endpoints
    const unauthIngest = await fetch(`${base}/api/v1/events/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [] })
    });
    assert.equal(unauthIngest.status, 401);

    const unauthAdmin = await fetch(`${base}/api/v1/dashboard/overview`);
    assert.equal(unauthAdmin.status, 401);

    // 3. Batch ingestion + single event ingestion + idempotency
    const demoEvents = buildDemoEvents();
    const batchRes = await fetch(`${base}/api/v1/events/batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ingest-secret-key'
      },
      body: JSON.stringify({ events: demoEvents })
    });
    assert.equal(batchRes.status, 200);
    assert.deepEqual(await batchRes.json(), { accepted: demoEvents.length, deduplicated: 0 });

    const singleRes = await fetch(`${base}/api/v1/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'ingest-secret-key'
      },
      body: JSON.stringify(demoEvents[0])
    });
    assert.equal(singleRes.status, 200);
    assert.deepEqual(await singleRes.json(), { accepted: 0, deduplicated: 1 });

    // 4. Dashboard overview
    const adminHeaders = { Authorization: 'Bearer admin-secret-key' };
    const overviewRes = await fetch(`${base}/api/v1/dashboard/overview?days=7`, {
      headers: adminHeaders
    });
    assert.equal(overviewRes.status, 200);
    const overview = await overviewRes.json();
    assert.equal(overview.days, 7);
    assert.equal(overview.summary.total_events, demoEvents.length);
    assert.equal(overview.by_agent.length, 5);
    assert.ok(overview.daily_trend.length >= 7);
    assert.deepEqual(overview.available_departments, ['产品部', '研发部', '运营部']);
    assert.ok(overview.available_models.length >= 5);

    // 4.1 Dashboard overview, projects, employees & search with department + model filters
    const filteredOverviewRes = await fetch(
      `${base}/api/v1/dashboard/overview?days=7&department=${encodeURIComponent('研发部')}&model=${encodeURIComponent('claude-sonnet-4-20250514')}`,
      { headers: adminHeaders }
    );
    assert.equal(filteredOverviewRes.status, 200);
    const filteredOverview = await filteredOverviewRes.json();
    assert.equal(filteredOverview.department, '研发部');
    assert.equal(filteredOverview.model, 'claude-sonnet-4-20250514');
    assert.equal(filteredOverview.summary.total_events, 4);
    assert.equal(filteredOverview.by_model.length, 1);
    assert.equal(filteredOverview.by_model[0].model, 'claude-sonnet-4-20250514');
    assert.deepEqual(filteredOverview.available_departments, ['产品部', '研发部', '运营部']);
    assert.ok(filteredOverview.available_models.length > 1);

    const filteredProjectsRes = await fetch(
      `${base}/api/v1/projects?days=7&department=${encodeURIComponent('研发部')}&model=${encodeURIComponent('claude-sonnet-4-20250514')}`,
      { headers: adminHeaders }
    );
    assert.equal(filteredProjectsRes.status, 200);
    const filteredProjects = await filteredProjectsRes.json();
    assert.ok(filteredProjects.projects.length >= 1);
    const filteredProjectsEvents = filteredProjects.projects.reduce((sum, p) => sum + p.total_events, 0);
    assert.equal(filteredProjectsEvents, 4);

    const filteredEmpRes = await fetch(
      `${base}/api/v1/employees?days=7&department=${encodeURIComponent('研发部')}&model=${encodeURIComponent('claude-sonnet-4-20250514')}`,
      { headers: adminHeaders }
    );
    assert.equal(filteredEmpRes.status, 200);
    const filteredEmpBody = await filteredEmpRes.json();
    assert.equal(
      filteredEmpBody.employees.reduce((sum, emp) => sum + emp.total_events, 0),
      4
    );

    const filteredSearchRes = await fetch(
      `${base}/api/v1/events/search?days=7&department=${encodeURIComponent('研发部')}&model=${encodeURIComponent('claude-sonnet-4-20250514')}`,
      { headers: adminHeaders }
    );
    assert.equal(filteredSearchRes.status, 200);
    const filteredSearchBody = await filteredSearchRes.json();
    assert.equal(filteredSearchBody.total, 4);

    // 5. Projects + timeline (200 & 404)
    const projectsRes = await fetch(`${base}/api/v1/projects?days=7`, { headers: adminHeaders });
    assert.equal(projectsRes.status, 200);
    const projectsBody = await projectsRes.json();
    assert.equal(projectsBody.projects.length, 4);

    const timelineRes = await fetch(`${base}/api/v1/projects/order-center/timeline?days=7&limit=5`, {
      headers: adminHeaders
    });
    assert.equal(timelineRes.status, 200);
    const timeline = await timelineRes.json();
    assert.equal(timeline.project.project_key, 'order-center');
    assert.equal(timeline.events.length, 5);
    assert.ok(Array.isArray(timeline.sessions) && timeline.sessions.length >= 1);
    assert.ok(timeline.contributors.length >= 2);
    assert.ok(timeline.files_touched.length > 0);

    const firstSid = timeline.sessions[0].session_id;
    const sessTlRes = await fetch(
      `${base}/api/v1/projects/order-center/timeline?days=7&session_id=${encodeURIComponent(firstSid)}`,
      { headers: adminHeaders }
    );
    assert.equal(sessTlRes.status, 200);
    const sessTl = await sessTlRes.json();
    assert.equal(sessTl.selected_session.session_id, firstSid);
    assert.ok(sessTl.events.length >= 1 && sessTl.events.every((e) => e.session_id === firstSid));

    const missingProj = await fetch(`${base}/api/v1/projects/missing-proj/timeline`, {
      headers: adminHeaders
    });
    assert.equal(missingProj.status, 404);

    // 6. Employees + activity (200 & 404)
    const empRes = await fetch(`${base}/api/v1/employees?days=7&department=${encodeURIComponent('研发部')}`, {
      headers: adminHeaders
    });
    assert.equal(empRes.status, 200);
    const empBody = await empRes.json();
    assert.equal(empBody.employees.length, 4);

    const actRes = await fetch(`${base}/api/v1/employees/emp-001/activity?days=7`, {
      headers: adminHeaders
    });
    assert.equal(actRes.status, 200);
    const actBody = await actRes.json();
    assert.equal(actBody.employee.employee_name, '张伟');
    assert.ok(actBody.projects.length >= 1);

    const missingEmp = await fetch(`${base}/api/v1/employees/emp-999/activity`, {
      headers: adminHeaders
    });
    assert.equal(missingEmp.status, 404);

    // 7. Token usage + search
    const tokenRes = await fetch(`${base}/api/v1/tokens/usage?days=7&group_by=agent`, {
      headers: adminHeaders
    });
    assert.equal(tokenRes.status, 200);
    const tokenBody = await tokenRes.json();
    assert.equal(tokenBody.group_by, 'agent');
    assert.equal(tokenBody.items.length, 5);

    const searchRes = await fetch(
      `${base}/api/v1/events/search?q=${encodeURIComponent('死锁')}&agent=claude-code&days=7`,
      { headers: adminHeaders }
    );
    assert.equal(searchRes.status, 200);
    const searchBody = await searchRes.json();
    assert.equal(searchBody.total, 1);

    // 8. MCP config template
    const mcpCfgRes = await fetch(`${base}/api/v1/mcp/config`, { headers: adminHeaders });
    assert.equal(mcpCfgRes.status, 200);
    const mcpCfg = await mcpCfgRes.json();
    assert.ok(mcpCfg.http.url.endsWith('/mcp'));
    for (const client of ['claude-code', 'antigravity', 'codex', 'cursor', 'workbuddy']) {
      assert.ok(mcpCfg.clients[client], `missing client template: ${client}`);
    }

    // 9. Static UI serving + path traversal guard + gzip + ETag
    const staticRes = await fetch(`${base}/`);
    assert.equal(staticRes.status, 200);
    assert.match(await staticRes.text(), /OK/);

    // Explicit gzip static + ETag 304 check
    const bigStaticPath = path.join(publicDir, 'bundle.js');
    fs.writeFileSync(bigStaticPath, 'console.log("hello world");\n'.repeat(120), 'utf8');
    const gzStaticRes = await fetch(`${base}/bundle.js`, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(gzStaticRes.status, 200);
    assert.equal(gzStaticRes.headers.get('content-encoding'), 'gzip');
    const etag = gzStaticRes.headers.get('etag');
    assert.ok(etag);
    const notModRes = await fetch(`${base}/bundle.js`, { headers: { 'If-None-Match': etag } });
    assert.equal(notModRes.status, 304);

    // Explicit gzip JSON check (timeline >= 1KB)
    const gzJsonRes = await fetch(`${base}/api/v1/projects/order-center/timeline?days=7`, {
      headers: { ...adminHeaders, 'Accept-Encoding': 'gzip' }
    });
    assert.equal(gzJsonRes.status, 200);
    assert.equal(gzJsonRes.headers.get('content-encoding'), 'gzip');
    const gzTimeline = await gzJsonRes.json();
    assert.equal(gzTimeline.project.project_key, 'order-center');

    const traversalRes = await fetch(`${base}/../package.json`);
    assert.ok(traversalRes.status === 403 || traversalRes.status === 404);

    // 10. Binary downloads (/downloads/:filename)
    const dlDir = path.join(dir, 'downloads');
    fs.mkdirSync(dlDir, { recursive: true });
    // Also test via fresh server with downloadsDir or direct config override
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /downloads/:filename serves binaries safely and guards path traversal', async () => {
  const { dir, dbPath, publicDir } = setupTempEnv();
  const downloadsDir = path.join(dir, 'downloads');
  fs.mkdirSync(downloadsDir, { recursive: true });
  const linuxBytes = Buffer.from('linux-binary-payload-v1');
  const dmgBytes = Buffer.from('macos-dmg-payload-v1');
  fs.writeFileSync(path.join(downloadsDir, 'agent-flow-linux-amd64'), linuxBytes);
  fs.writeFileSync(path.join(downloadsDir, 'AgentFlow-macos.dmg'), dmgBytes);

  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir,
    downloadsDir
  });

  try {
    const okRes = await fetch(`${instance.url}/downloads/agent-flow-linux-amd64`);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('content-type'), 'application/octet-stream');
    assert.equal(Number(okRes.headers.get('content-length')), linuxBytes.length);
    const bodyBuf = Buffer.from(await okRes.arrayBuffer());
    assert.deepEqual(bodyBuf, linuxBytes);

    const dmgRes = await fetch(`${instance.url}/downloads/AgentFlow-macos.dmg`);
    assert.equal(dmgRes.status, 200);
    assert.equal(dmgRes.headers.get('content-type'), 'application/x-apple-diskimage');
    assert.equal(Number(dmgRes.headers.get('content-length')), dmgBytes.length);

    // Legacy filename aliases should continue resolving cleanly
    const legacyDmgRes = await fetch(`${instance.url}/downloads/AgentReporter-macos.dmg`);
    assert.equal(legacyDmgRes.status, 200);
    assert.equal(Number(legacyDmgRes.headers.get('content-length')), dmgBytes.length);

    const headRes = await fetch(`${instance.url}/downloads/agent-flow-linux-amd64`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(Number(headRes.headers.get('content-length')), linuxBytes.length);

    const manifestRes = await fetch(`${instance.url}/downloads/manifest.json`);
    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();
    assert.equal(manifest.version, '0.2.32');
    assert.equal(manifest.binaries['linux-amd64'].filename, 'agent-flow-linux-amd64');
    assert.equal(manifest.binaries['linux-amd64'].size, linuxBytes.length);
    assert.match(manifest.binaries['linux-amd64'].sha256, /^[a-f0-9]{64}$/);
    assert.equal(manifest.binaries['macos-dmg'].filename, 'AgentFlow-macos.dmg');
    assert.equal(manifest.binaries['macos-dmg'].size, dmgBytes.length);

    const missingRes = await fetch(`${instance.url}/downloads/non-existent-file`);
    assert.equal(missingRes.status, 404);

    const traversalRes = await fetch(`${instance.url}/downloads/..%2Fpackage.json`);
    assert.equal(traversalRes.status, 403);
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Overview analytics support start_date/end_date with tz_offset, department_id subtree, and employee_id filters', async () => {
  const { dir, dbPath, publicDir } = setupTempEnv();
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir,
    ingestApiKey: 'ingest-secret-key',
    adminApiKey: 'admin-secret-key'
  });

  try {
    const base = instance.url;
    const adminHeaders = {
      Authorization: 'Bearer admin-secret-key',
      'Content-Type': 'application/json'
    };

    // Create parent department + child department + another sibling department
    const rootDeptRes = await fetch(`${base}/api/v1/org/departments`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ enterprise_id: 'ent-default', name: '技术中心', code: 'TECH' })
    });
    assert.equal(rootDeptRes.status, 201);
    const rootDept = (await rootDeptRes.json()).department;

    const childDeptRes = await fetch(`${base}/api/v1/org/departments`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        enterprise_id: 'ent-default',
        parent_id: rootDept.id,
        name: '基础架构组',
        code: 'ARCH'
      })
    });
    assert.equal(childDeptRes.status, 201);
    const childDept = (await childDeptRes.json()).department;

    const opsDeptRes = await fetch(`${base}/api/v1/org/departments`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ enterprise_id: 'ent-default', name: '市场部', code: 'MKT' })
    });
    assert.equal(opsDeptRes.status, 201);
    const opsDept = (await opsDeptRes.json()).department;

    // Ingest events across two UTC days (2026-11-30T17:00:00Z = 2026-12-01 01:00+08:00; 2026-11-29T17:00:00Z = 2026-11-30 01:00+08:00)
    const sampleEvents = [
      {
        event_uid: 'ev-tree-1',
        agent_type: 'codex',
        hook_event: 'turn_complete',
        timestamp: '2026-11-30T17:00:00.000Z',
        employee: { id: 'e-parent', name: '王总', department: '技术中心', department_id: rootDept.id },
        project: { key: 'core-api', name: 'Core API' },
        model: 'gpt-5-codex',
        tokens: { input_tokens: 100, output_tokens: 50, total_tokens: 150 }
      },
      {
        event_uid: 'ev-tree-2',
        agent_type: 'claude-code',
        hook_event: 'turn_complete',
        timestamp: '2026-11-30T18:00:00.000Z',
        employee: { id: 'e-child', name: '李工', department: '基础架构组', department_id: childDept.id },
        project: { key: 'core-api', name: 'Core API' },
        model: 'claude-sonnet-4-20250514',
        tokens: { input_tokens: 200, output_tokens: 100, total_tokens: 300 }
      },
      {
        event_uid: 'ev-tree-3',
        agent_type: 'cursor',
        hook_event: 'turn_complete',
        timestamp: '2026-11-29T17:00:00.000Z',
        employee: { id: 'e-mkt', name: '赵六', department: '市场部', department_id: opsDept.id },
        project: { key: 'landing-web', name: 'Landing Web' },
        model: 'gpt-4.1',
        tokens: { input_tokens: 400, output_tokens: 100, total_tokens: 500 }
      }
    ];

    const ingestRes = await fetch(`${base}/api/v1/events/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ingest-secret-key' },
      body: JSON.stringify({ events: sampleEvents })
    });
    assert.equal(ingestRes.status, 200);

    // 1. Date range filter with tz_offset=-480 (UTC+8): 2026-12-01 should catch ev-tree-1 and ev-tree-2 (total 450 tokens)
    const rangeRes = await fetch(
      `${base}/api/v1/dashboard/overview?start_date=2026-12-01&end_date=2026-12-01&tz_offset=-480`,
      { headers: { Authorization: 'Bearer admin-secret-key' } }
    );
    assert.equal(rangeRes.status, 200);
    const rangeData = await rangeRes.json();
    assert.equal(rangeData.start_date, '2026-12-01');
    assert.equal(rangeData.end_date, '2026-12-01');
    assert.equal(rangeData.summary.total_events, 2);
    assert.equal(rangeData.summary.total_tokens, 450);
    assert.equal(rangeData.daily_trend.length, 1);
    assert.equal(rangeData.daily_trend[0].date, '2026-12-01');
    assert.equal(rangeData.daily_trend[0].total_tokens, 450);

    // 2. Parent department_id subtree filter across 2026-11-30..2026-12-01 includes root + child (2 events), excludes 市场部
    const deptTreeRes = await fetch(
      `${base}/api/v1/dashboard/overview?start_date=2026-11-30&end_date=2026-12-01&tz_offset=-480&department_id=${encodeURIComponent(rootDept.id)}`,
      { headers: { Authorization: 'Bearer admin-secret-key' } }
    );
    assert.equal(deptTreeRes.status, 200);
    const deptTreeData = await deptTreeRes.json();
    assert.equal(deptTreeData.summary.total_events, 2);
    assert.equal(deptTreeData.summary.total_tokens, 450);

    // 3. Single employee_id filter on overview, projects, employees
    const empFilterRes = await fetch(
      `${base}/api/v1/dashboard/overview?start_date=2026-11-30&end_date=2026-12-01&tz_offset=-480&employee_id=e-child`,
      { headers: { Authorization: 'Bearer admin-secret-key' } }
    );
    assert.equal(empFilterRes.status, 200);
    const empFilterData = await empFilterRes.json();
    assert.equal(empFilterData.summary.total_events, 1);
    assert.equal(empFilterData.summary.total_tokens, 300);

    const empProjRes = await fetch(
      `${base}/api/v1/projects?start_date=2026-11-30&end_date=2026-12-01&tz_offset=-480&employee_id=e-child`,
      { headers: { Authorization: 'Bearer admin-secret-key' } }
    );
    assert.equal(empProjRes.status, 200);
    const empProjData = await empProjRes.json();
    assert.equal(empProjData.projects.length, 1);
    assert.equal(empProjData.projects[0].project_key, 'core-api');

    const empListRes = await fetch(
      `${base}/api/v1/employees?start_date=2026-11-30&end_date=2026-12-01&tz_offset=-480&department_id=${encodeURIComponent(childDept.id)}`,
      { headers: { Authorization: 'Bearer admin-secret-key' } }
    );
    assert.equal(empListRes.status, 200);
    const empListData = await empListRes.json();
    assert.equal(empListData.employees.length, 1);
    assert.equal(empListData.employees[0].employee_id, 'e-child');

    // 4. project_tree_rows breakdown & timeline agent filter
    const treeProjRes = await fetch(
      `${base}/api/v1/projects?start_date=2026-11-30&end_date=2026-12-01&tz_offset=-480`,
      { headers: { Authorization: 'Bearer admin-secret-key' } }
    );
    assert.equal(treeProjRes.status, 200);
    const treeProjData = await treeProjRes.json();
    assert.equal(treeProjData.project_tree_rows.length, 3);
    assert.ok(treeProjData.project_tree_rows.some((r) => r.department === '技术中心' && r.employee_id === 'e-parent' && r.agent_type === 'codex' && r.total_tokens === 150));

    const timelineAgentRes = await fetch(
      `${base}/api/v1/projects/core-api/timeline?start_date=2026-11-30&end_date=2026-12-01&tz_offset=-480&agent=codex`,
      { headers: { Authorization: 'Bearer admin-secret-key' } }
    );
    assert.equal(timelineAgentRes.status, 200);
    const timelineAgentData = await timelineAgentRes.json();
    assert.equal(timelineAgentData.project.total_events, 1);
    assert.equal(timelineAgentData.events[0].agent_type, 'codex');

    // 5. Project alias rename & restore default
    const renameRes = await fetch(`${base}/api/v1/projects/core-api`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ display_name: '核心支付引擎' })
    });
    assert.equal(renameRes.status, 200);
    const renameBody = await renameRes.json();
    assert.equal(renameBody.display_name, '核心支付引擎');

    const aliasedProjRes = await fetch(
      `${base}/api/v1/projects?start_date=2026-11-30&end_date=2026-12-01&tz_offset=-480`,
      { headers: { Authorization: 'Bearer admin-secret-key' } }
    );
    const aliasedProjData = await aliasedProjRes.json();
    assert.equal(
      aliasedProjData.projects.find((p) => p.project_key === 'core-api')?.project_name,
      '核心支付引擎'
    );
    assert.ok(
      aliasedProjData.project_tree_rows.every((r) =>
        r.project_key === 'core-api' ? r.project_name === '核心支付引擎' : true
      )
    );

    const aliasedTimelineRes = await fetch(
      `${base}/api/v1/projects/core-api/timeline?start_date=2026-11-30&end_date=2026-12-01&tz_offset=-480`,
      { headers: { Authorization: 'Bearer admin-secret-key' } }
    );
    assert.equal((await aliasedTimelineRes.json()).project.project_name, '核心支付引擎');

    const resetAliasRes = await fetch(`${base}/api/v1/projects/core-api`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ display_name: '' })
    });
    assert.equal(resetAliasRes.status, 200);
    const restoredProjRes = await fetch(
      `${base}/api/v1/projects?start_date=2026-11-30&end_date=2026-12-01&tz_offset=-480`,
      { headers: { Authorization: 'Bearer admin-secret-key' } }
    );
    assert.equal(
      (await restoredProjRes.json()).projects.find((p) => p.project_key === 'core-api')?.project_name,
      'Core API'
    );
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
