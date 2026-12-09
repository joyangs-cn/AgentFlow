import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { estimateCostUsd } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { buildDemoEvents } from '../scripts/seed-demo.js';

function createTempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-db-test-'));
  return {
    dir,
    dbPath: path.join(dir, 'test.db')
  };
}

test('estimateCostUsd computes positive cost across model families', () => {
  const claudeCost = estimateCostUsd('claude-sonnet-4-20250514', {
    input_tokens: 100_000,
    output_tokens: 20_000,
    cache_read_tokens: 200_000
  });
  // 0.1*3 + 0.02*15 + 0.2*0.3 = 0.3 + 0.3 + 0.06 = 0.66
  assert.equal(claudeCost, 0.66);

  const hunyuanCost = estimateCostUsd('hunyuan-turbos', {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000
  });
  assert.equal(hunyuanCost, 0.42);
});

test('ingestEvents is idempotent and normalizes nested + flat payloads', () => {
  const { dir, dbPath } = createTempDbPath();
  const repo = openDatabase(dbPath);
  try {
    const nowIso = new Date().toISOString();
    const events = [
      {
        event_uid: 'evt-1',
        agent_type: 'claude-code',
        hook_event: 'turn_complete',
        session_id: 's1',
        turn_id: '1',
        timestamp: nowIso,
        employee: { id: 'e1', name: '张伟', email: 'zw@example.com', department: '研发部' },
        project: { key: 'order-center', name: '订单中心重构', git_branch: 'main' },
        model: 'claude-sonnet-4-20250514',
        prompt: '实现订单拆单服务',
        response_summary: '已完成拆单服务',
        tokens: { input_tokens: 1000, output_tokens: 500 },
        tools_used: ['Read', 'Edit'],
        files_touched: ['src/order.ts']
      },
      {
        event_uid: 'evt-2',
        agent_type: 'codex',
        hook_event: 'turn_complete',
        session_id: 's2',
        timestamp: nowIso,
        employee_id: 'e2',
        employee_name: '李娜',
        department: '产品部',
        project_key: 'ai-gateway',
        project_name: 'AI 客服网关',
        model: 'gpt-5-codex',
        prompt: '补充网关文档',
        input_tokens: 2000,
        output_tokens: 800
      }
    ];

    const first = repo.ingestEvents(events);
    assert.deepEqual(first, { accepted: 2, deduplicated: 0 });

    const second = repo.ingestEvents(events);
    assert.deepEqual(second, { accepted: 0, deduplicated: 2 });
    assert.equal(repo.getEventCount(), 2);

    const overview = repo.getDashboardOverview({ days: 7 });
    assert.equal(overview.summary.total_events, 2);
    assert.equal(overview.summary.total_sessions, 2);
    assert.equal(overview.summary.active_employees, 2);
    assert.equal(overview.summary.active_projects, 2);
    assert.equal(overview.summary.total_tokens, 4300);
    assert.ok(overview.summary.estimated_cost_usd > 0);
    assert.equal(overview.daily_trend.length, 7);
    assert.equal(overview.by_agent.length, 2);
    assert.equal(overview.by_model.length, 2);
  } finally {
    repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('project, employee, token usage, and search queries work on demo dataset', () => {
  const { dir, dbPath } = createTempDbPath();
  const repo = openDatabase(dbPath);
  try {
    const demoEvents = buildDemoEvents();
    // Add an old event outside 7-day window
    demoEvents.push({
      event_uid: 'old-evt-99',
      agent_type: 'cursor',
      hook_event: 'stop',
      session_id: 's-old',
      timestamp: new Date(Date.now() - 20 * 86_400_000).toISOString(),
      employee: { id: 'emp-old', name: '历史用户', department: '研发部' },
      project: { key: 'legacy-proj', name: '老项目' },
      model: 'gpt-4o',
      prompt: '历史记录',
      tokens: { input_tokens: 500, output_tokens: 100 }
    });

    const ingestRes = repo.ingestEvents(demoEvents);
    assert.equal(ingestRes.accepted, demoEvents.length);

    // List projects in 7 days (excludes legacy-proj)
    const projList = repo.listProjects({ days: 7 });
    assert.equal(projList.projects.length, 4);
    assert.ok(projList.projects.every((p) => p.project_key !== 'legacy-proj'));

    // Fuzzy project lookup by Chinese name
    const timeline = repo.getProjectTimeline('订单中心', { days: 7, limit: 10 });
    assert.ok(timeline);
    assert.equal(timeline.project.project_key, 'order-center');
    assert.ok(timeline.contributors.length >= 2);
    assert.ok(timeline.files_touched.length > 0);
    assert.ok(timeline.events.length > 0);
    assert.ok(Array.isArray(timeline.events[0].files_touched));

    assert.equal(repo.getProjectTimeline('non-existent-xyz', { days: 7 }), null);

    // Employees + department filter
    const allEmps = repo.listEmployees({ days: 7 });
    assert.equal(allEmps.employees.length, 6);
    assert.ok(allEmps.departments.includes('研发部'));
    assert.ok(allEmps.departments.includes('产品部'));
    assert.ok(allEmps.departments.includes('运营部'));

    const prodEmps = repo.listEmployees({ days: 7, department: '产品部' });
    assert.equal(prodEmps.employees.length, 1);
    assert.equal(prodEmps.employees[0].employee_name, '陈思琪');

    // Employee activity by name & email
    const zwActivity = repo.getEmployeeActivity('张伟', { days: 7 });
    assert.ok(zwActivity);
    assert.equal(zwActivity.employee.employee_id, 'emp-001');
    assert.ok(zwActivity.projects.length >= 1);
    assert.ok(zwActivity.events.length >= 4);

    const byEmail = repo.getEmployeeActivity('lina@company.com', { days: 7 });
    assert.ok(byEmail);
    assert.equal(byEmail.employee.employee_name, '李娜');

    assert.equal(repo.getEmployeeActivity('不存在的人', { days: 7 }), null);

    // Search
    const searchRes = repo.searchEvents({ q: '死锁', agent: 'claude-code', days: 7 });
    assert.equal(searchRes.total, 1);
    assert.equal(searchRes.events[0].employee_name, '张伟');

    // Token usage across all 5 group_by modes
    for (const groupBy of ['day', 'employee', 'project', 'agent', 'model']) {
      const usage = repo.getTokenUsage({ days: 7, group_by: groupBy });
      assert.equal(usage.group_by, groupBy);
      assert.ok(usage.items.length > 0);
      assert.ok(usage.summary.total_tokens > 0);
    }

    // 30-day window includes legacy event
    const monthProjects = repo.listProjects({ days: 30 });
    assert.equal(monthProjects.projects.length, 5);
  } finally {
    repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('general temporary sessions are split per session on ingest and legacy migration', () => {
  const { dir, dbPath } = createTempDbPath();
  const repo = openDatabase(dbPath);
  try {
    const now = Date.now();
    repo.ingestEvents([
      {
        event_uid: 'temp-s1-t1',
        agent_type: 'codex',
        hook_event: 'stop',
        session_id: 'sess-alpha',
        timestamp: new Date(now - 30_000).toISOString(),
        employee: { id: 'emp-1', name: '张伟', department: '研发部' },
        project: { key: 'general', name: 'general' },
        model: 'gpt-5',
        prompt: '帮我写一个 Nginx 反向代理配置',
        tokens: { input_tokens: 100, output_tokens: 50 }
      },
      {
        event_uid: 'temp-s1-t2',
        agent_type: 'codex',
        hook_event: 'stop',
        session_id: 'sess-alpha',
        timestamp: new Date(now - 20_000).toISOString(),
        employee: { id: 'emp-1', name: '张伟', department: '研发部' },
        project: { key: 'general', name: 'general' },
        model: 'gpt-5',
        prompt: '再补充 WebSocket 转发头',
        tokens: { input_tokens: 120, output_tokens: 60 }
      },
      {
        event_uid: 'temp-s2-t1',
        agent_type: 'claude-code',
        hook_event: 'stop',
        session_id: 'sess-beta/sub',
        timestamp: new Date(now - 10_000).toISOString(),
        employee: { id: 'emp-1', name: '张伟', department: '研发部' },
        project: { key: 'general', name: 'general' },
        model: 'claude-sonnet-4',
        prompt: '解释一下 SQLite WAL 模式原理',
        tokens: { input_tokens: 80, output_tokens: 40 }
      },
      {
        event_uid: 'temp-no-sid-1',
        agent_type: 'cursor',
        hook_event: 'stop',
        session_id: '',
        timestamp: new Date(now - 5_000).toISOString(),
        employee: { id: 'emp-1', name: '张伟', department: '研发部' },
        project: { key: 'general', name: 'general' },
        model: 'gpt-4o',
        prompt: '一次性问答一',
        tokens: { input_tokens: 50, output_tokens: 20 }
      },
      {
        event_uid: 'temp-no-sid-2',
        agent_type: 'cursor',
        hook_event: 'stop',
        session_id: '',
        timestamp: new Date(now - 2_000).toISOString(),
        employee: { id: 'emp-1', name: '张伟', department: '研发部' },
        project: { key: 'general', name: 'general' },
        model: 'gpt-4o',
        prompt: '一次性问答二',
        tokens: { input_tokens: 60, output_tokens: 30 }
      }
    ]);

    const { projects } = repo.listProjects({ days: 7 });
    assert.equal(projects.length, 4);
    assert.ok(projects.every((p) => p.project_key !== 'general'));

    const alpha = projects.find((p) => p.project_key === 'general:sess-alpha');
    assert.ok(alpha);
    assert.equal(alpha.total_events, 2);
    assert.equal(alpha.project_name, '临时会话 · 帮我写一个 Nginx 反向代理配置');

    const beta = projects.find((p) => p.project_key === 'general:sess-beta_sub');
    assert.ok(beta);
    assert.equal(beta.total_events, 1);
    assert.equal(beta.project_name, '临时会话 · 解释一下 SQLite WAL 模式原理');

    const noSid1 = projects.find((p) => p.project_key === 'general:event:temp-no-sid-1');
    const noSid2 = projects.find((p) => p.project_key === 'general:event:temp-no-sid-2');
    assert.ok(noSid1);
    assert.ok(noSid2);
    assert.equal(noSid1.project_name, '临时会话 · 一次性问答一');
    assert.equal(noSid2.project_name, '临时会话 · 一次性问答二');
  } finally {
    repo.close();
  }

  // Verify legacy general rows already stored in SQLite are migrated on reopen
  const rawDb = new DatabaseSync(dbPath);
  try {
    const legacyNow = new Date().toISOString();
    rawDb
      .prepare(
        `
      INSERT INTO events (
        event_uid, agent_type, hook_event, session_id, turn_id, timestamp,
        enterprise_id, department_id, employee_id, employee_name, department,
        project_key, project_name, model, prompt, total_tokens, created_at
      ) VALUES (?, 'codex', 'stop', ?, '', ?, 'ent-default', '', 'emp-1', '张伟', '研发部', 'general', 'general', 'gpt-5', ?, 100, ?)
    `
      )
      .run('legacy-gen-1', 'legacy-sess-1', legacyNow, '旧版临时会话问题一', legacyNow);
    rawDb
      .prepare(
        `
      INSERT INTO events (
        event_uid, agent_type, hook_event, session_id, turn_id, timestamp,
        enterprise_id, department_id, employee_id, employee_name, department,
        project_key, project_name, model, prompt, total_tokens, created_at
      ) VALUES (?, 'codex', 'stop', ?, '', ?, 'ent-default', '', 'emp-1', '张伟', '研发部', 'general', 'general', 'gpt-5', ?, 100, ?)
    `
      )
      .run('legacy-gen-2', 'legacy-sess-2', legacyNow, '旧版临时会话问题二', legacyNow);
  } finally {
    rawDb.close();
  }

  const migratedRepo = openDatabase(dbPath);
  try {
    const { projects } = migratedRepo.listProjects({ days: 7 });
    assert.ok(projects.every((p) => p.project_key !== 'general'));
    const leg1 = projects.find((p) => p.project_key === 'general:legacy-sess-1');
    const leg2 = projects.find((p) => p.project_key === 'general:legacy-sess-2');
    assert.ok(leg1);
    assert.ok(leg2);
    assert.equal(leg1.project_name, '临时会话 · 旧版临时会话问题一');
    assert.equal(leg2.project_name, '临时会话 · 旧版临时会话问题二');
  } finally {
    migratedRepo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('re-ingesting existing sync event_uid upgrades stale general:* rows to real project in place', () => {
  const { dir, dbPath } = createTempDbPath();
  const repo = openDatabase(dbPath);
  try {
    const nowIso = new Date().toISOString();

    // 1. Previously ingested as general (saved as general:<session_id>)
    const first = repo.ingestEvents([
      {
        event_uid: 'sync_repair_test_001',
        agent_type: 'antigravity',
        hook_event: 'turn_complete',
        session_id: 'conv-abc-123',
        timestamp: nowIso,
        employee: { id: 'emp-1', name: '张伟', department: '研发部' },
        project: { key: 'general', name: 'general', workspace_path: '' },
        model: 'gemini-4-neon',
        prompt: '排查高铁下单状态',
        tokens: { input_tokens: 100, output_tokens: 50 }
      }
    ]);
    assert.deepEqual(first, { accepted: 1, deduplicated: 0 });

    let listed = repo.listProjects({ days: 7 }).projects;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].project_key, 'general:conv-abc-123');

    // 2. Re-sync same event_uid with resolved real project
    const second = repo.ingestEvents([
      {
        event_uid: 'sync_repair_test_001',
        agent_type: 'antigravity',
        hook_event: 'turn_complete',
        session_id: 'conv-abc-123',
        timestamp: nowIso,
        employee: { id: 'emp-1', name: '张伟', department: '研发部' },
        project: {
          key: 'antigravity:proj-srv',
          name: '高铁服务端项目',
          workspace_path: '/workspace/train-server/traincomm',
          git_repo: 'git.example.com/train/traincomm',
          git_branch: 'main'
        },
        model: 'gemini-4-neon',
        prompt: '排查高铁下单状态',
        tokens: { input_tokens: 100, output_tokens: 50 }
      }
    ]);
    assert.deepEqual(second, { accepted: 0, deduplicated: 1 });
    assert.equal(repo.getEventCount(), 1);

    listed = repo.listProjects({ days: 7 }).projects;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].project_key, 'antigravity:proj-srv');
    assert.equal(listed[0].project_name, '高铁服务端项目');

    // 3. Re-ingesting a non-general sync_ event also updates project_name, cleaned prompt, and deduplicated tokens
    const claudeFirst = repo.ingestEvents([
      {
        event_uid: 'sync_claude_repair_001',
        agent_type: 'claude-code',
        hook_event: 'turn_complete',
        session_id: 'claude-sess-1',
        timestamp: nowIso,
        employee: { id: 'emp-1', name: '张伟', department: '研发部' },
        project: { key: 'gtgj_main', name: 'gtgj_main', workspace_path: '/code/gtgj_main' },
        model: 'claude-sonnet-4-20250514',
        prompt: '<local-command-caveat>noise</local-command-caveat>\n修复支付逻辑',
        response_summary: '已修复',
        tokens: { input_tokens: 2000, output_tokens: 1000, total_tokens: 3000 }
      }
    ]);
    assert.deepEqual(claudeFirst, { accepted: 1, deduplicated: 0 });

    const claudeSecond = repo.ingestEvents([
      {
        event_uid: 'sync_claude_repair_001',
        agent_type: 'claude-code',
        hook_event: 'turn_complete',
        session_id: 'claude-sess-1',
        timestamp: nowIso,
        employee: { id: 'emp-1', name: '张伟', department: '研发部' },
        project: { key: 'gtgj_main', name: '高铁管家Android', workspace_path: '/code/gtgj_main' },
        model: 'claude-sonnet-4-20250514',
        prompt: '修复支付逻辑',
        response_summary: '已修复',
        tokens: { input_tokens: 1000, output_tokens: 500, total_tokens: 1500 },
        raw_meta: { conversation_title: '支付逻辑修复' }
      }
    ]);
    assert.deepEqual(claudeSecond, { accepted: 0, deduplicated: 1 });

    const search = repo.searchEvents({ q: '修复支付逻辑', days: 7 });
    assert.equal(search.total, 1);
    assert.equal(search.events[0].project_name, '高铁管家Android');
    assert.equal(search.events[0].prompt, '修复支付逻辑');
    assert.equal(search.events[0].total_tokens, 1500);
  } finally {
    repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('listProjects returns project_session_rows and getProjectTimeline filters cleanly by sessionId', () => {
  const { dir, dbPath } = createTempDbPath();
  const repo = openDatabase(dbPath);
  try {
    const baseMs = Date.now();
    repo.ingestEvents([
      {
        event_uid: 'proj-s1-t1',
        agent_type: 'codex',
        hook_event: 'turn_complete',
        session_id: 'sess-fold-1',
        timestamp: new Date(baseMs - 60_000).toISOString(),
        employee: { id: 'emp-1', name: '罗剑', department: '研发部' },
        project: { key: 'gtgj_main', name: '高铁管家Android' },
        model: 'gpt-6.1-terra',
        prompt: '排查折叠屏分屏布局错位',
        response_summary: '已定位 SplitActivity 问题',
        tokens: { input_tokens: 1000, output_tokens: 400 },
        files_touched: ['SplitActivity.kt'],
        raw_meta: { conversation_title: 'Android | 折叠屏适配' }
      },
      {
        event_uid: 'proj-s1-t2',
        agent_type: 'codex',
        hook_event: 'turn_complete',
        session_id: 'sess-fold-1',
        timestamp: new Date(baseMs - 40_000).toISOString(),
        employee: { id: 'emp-1', name: '罗剑', department: '研发部' },
        project: { key: 'gtgj_main', name: '高铁管家Android' },
        model: 'gpt-6.1-terra',
        prompt: '补充横屏测试用例',
        response_summary: '已补充测试',
        tokens: { input_tokens: 600, output_tokens: 200 },
        files_touched: ['SplitActivityTest.kt'],
        raw_meta: { conversation_title: 'Android | 折叠屏适配' }
      },
      {
        event_uid: 'proj-s2-t1',
        agent_type: 'codex',
        hook_event: 'turn_complete',
        session_id: 'sess-splash-2',
        timestamp: new Date(baseMs - 10_000).toISOString(),
        employee: { id: 'emp-1', name: '罗剑', department: '研发部' },
        project: { key: 'gtgj_main', name: '高铁管家Android' },
        model: 'deepseek/deepseek-flash',
        prompt: '排查切换应用时重复显示启动页',
        response_summary: '修复了 launchMode 配置',
        tokens: { input_tokens: 300, output_tokens: 100 },
        files_touched: ['AndroidManifest.xml']
      }
    ]);

    const projRes = repo.listProjects({ days: 7 });
    assert.equal(projRes.project_tree_rows.length, 1);
    assert.equal(projRes.project_tree_rows[0].total_sessions, 2);
    assert.equal(projRes.project_session_rows.length, 2);

    const s2 = projRes.project_session_rows[0];
    const s1 = projRes.project_session_rows[1];
    assert.equal(s2.session_id, 'sess-splash-2');
    assert.equal(s2.session_title, '排查切换应用时重复显示启动页');
    assert.equal(s1.session_id, 'sess-fold-1');
    assert.equal(s1.session_title, 'Android | 折叠屏适配');
    assert.equal(s1.total_events, 2);
    assert.equal(s1.total_tokens, 2200);

    // Full project timeline returns both sessions in summary and 3 events
    const fullTl = repo.getProjectTimeline('gtgj_main', { days: 7 });
    assert.equal(fullTl.sessions.length, 2);
    assert.equal(fullTl.events.length, 3);
    assert.equal(fullTl.selected_session, null);

    // Filtered by sessionId returns only sess-fold-1 events & scoped stats, while retaining sessions list
    const sessTl = repo.getProjectTimeline('gtgj_main', { days: 7, sessionId: 'sess-fold-1' });
    assert.equal(sessTl.sessions.length, 2);
    assert.ok(sessTl.selected_session);
    assert.equal(sessTl.selected_session.session_id, 'sess-fold-1');
    assert.equal(sessTl.selected_session.title, 'Android | 折叠屏适配');
    assert.equal(sessTl.project.total_events, 2);
    assert.equal(sessTl.project.total_tokens, 2200);
    assert.equal(sessTl.project.total_sessions, 2);
    assert.equal(sessTl.events.length, 2);
    assert.ok(sessTl.events.every((e) => e.session_id === 'sess-fold-1'));
  } finally {
    repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('subagent sessions fold into parent conversation across listProjects and getProjectTimeline', () => {
  const { dir, dbPath } = createTempDbPath();
  const repo = openDatabase(dbPath);
  try {
    const baseMs = Date.now();
    repo.ingestEvents([
      {
        event_uid: 'ag-parent-1',
        agent_type: 'antigravity',
        hook_event: 'turn_complete',
        session_id: 'parent-conv-1',
        timestamp: new Date(baseMs - 50_000).toISOString(),
        employee: { id: 'emp-1', name: '罗剑', department: '研发' },
        project: { key: 'ModelReporter', name: 'ModelReporter' },
        model: 'gemini-4-neon',
        prompt: '设计首页架构',
        response_summary: '已设计完成',
        tokens: { input_tokens: 1000, output_tokens: 500 },
        raw_meta: { conversation_title: '首页重塑任务' }
      },
      {
        event_uid: 'ag-child-1',
        agent_type: 'antigravity',
        hook_event: 'turn_complete',
        session_id: 'child-conv-a',
        timestamp: new Date(baseMs - 30_000).toISOString(),
        employee: { id: 'emp-1', name: '罗剑', department: '研发' },
        project: { key: 'ModelReporter', name: 'ModelReporter' },
        model: 'gemini-4-neon',
        prompt: 'Inspect styles',
        response_summary: 'Checked styles',
        tokens: { input_tokens: 400, output_tokens: 100 },
        raw_meta: { parent_conversation_id: 'parent-conv-1', conversation_title: '首页重塑任务' }
      },
      {
        event_uid: 'ag-child-2',
        agent_type: 'antigravity',
        hook_event: 'turn_complete',
        session_id: 'child-conv-b',
        timestamp: new Date(baseMs - 10_000).toISOString(),
        employee: { id: 'emp-1', name: '罗剑', department: '研发' },
        project: { key: 'ModelReporter', name: 'ModelReporter' },
        model: 'gemini-4-neon',
        prompt: 'Inspect tests',
        response_summary: 'Checked tests',
        tokens: { input_tokens: 200, output_tokens: 100 },
        raw_meta: { parent_conversation_id: 'child-conv-a' }
      }
    ]);

    const projRes = repo.listProjects({ days: 7 });
    assert.equal(projRes.projects.length, 1);
    assert.equal(projRes.projects[0].total_sessions, 1);
    assert.equal(projRes.project_tree_rows[0].total_sessions, 1);
    assert.equal(projRes.project_session_rows.length, 1);
    assert.equal(projRes.project_session_rows[0].session_id, 'parent-conv-1');
    assert.equal(projRes.project_session_rows[0].session_title, '首页重塑任务');
    assert.equal(projRes.project_session_rows[0].total_events, 3);
    assert.equal(projRes.project_session_rows[0].total_tokens, 2300);

    const tl = repo.getProjectTimeline('ModelReporter', { days: 7 });
    assert.equal(tl.sessions.length, 1);
    assert.equal(tl.sessions[0].session_id, 'parent-conv-1');
    assert.equal(tl.sessions[0].total_events, 3);

    const scoped = repo.getProjectTimeline('ModelReporter', { days: 7, sessionId: 'parent-conv-1' });
    assert.equal(scoped.events.length, 3);
  } finally {
    repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('generic "CLI Project" name resolves to real project on ingest and lossless migration repairs history', () => {
  const { dir, dbPath } = createTempDbPath();
  const repo = openDatabase(dbPath);
  try {
    const now = Date.now();
    // 1. Ingest a real project event + legacy "CLI Project" events (with & without prior history)
    repo.ingestEvents([
      {
        event_uid: 'real-mr-1',
        agent_type: 'antigravity',
        hook_event: 'turn_complete',
        session_id: 'sess-mr-ide',
        timestamp: new Date(now - 60_000).toISOString(),
        employee: { id: 'emp-1', name: '罗剑', department: '研发' },
        project: {
          key: 'github.com/yueying0083/AgentReporter',
          name: 'AgentReporter',
          workspace_path: '/Users/luojian/Documents/git_repo/ModelReporter'
        },
        model: 'gemini-4-neon',
        prompt: 'IDE task',
        tokens: { input_tokens: 100, output_tokens: 50 }
      },
      {
        event_uid: 'cli-mr-2',
        agent_type: 'antigravity',
        hook_event: 'turn_complete',
        session_id: 'sess-mr-cli',
        timestamp: new Date(now - 30_000).toISOString(),
        employee: { id: 'emp-1', name: '罗剑', department: '研发' },
        project: {
          key: 'github.com/yueying0083/AgentReporter',
          name: 'CLI Project',
          workspace_path: '/Users/luojian/Documents/git_repo/ModelReporter'
        },
        model: 'gemini-4-neon',
        prompt: 'CLI task under ModelReporter',
        tokens: { input_tokens: 120, output_tokens: 60 }
      },
      {
        event_uid: 'cli-win-1',
        agent_type: 'antigravity',
        hook_event: 'turn_complete',
        session_id: 'sess-win-agy',
        timestamp: new Date(now - 10_000).toISOString(),
        employee: { id: 'emp-1', name: '罗剑', department: '研发' },
        project: {
          key: 'test-agy',
          name: 'CLI Project',
          workspace_path: 'C:\\Users\\luoj\\test-agy'
        },
        model: 'gemini-4-neon',
        prompt: 'Windows CLI task',
        tokens: { input_tokens: 80, output_tokens: 40 }
      }
    ]);

    const listed = repo.listProjects({ days: 7 });
    const mrProj = listed.projects.find((p) => p.project_key === 'github.com/yueying0083/AgentReporter');
    const winProj = listed.projects.find((p) => p.project_key === 'test-agy');
    assert.ok(mrProj);
    assert.equal(mrProj.project_name, 'AgentReporter');
    assert.ok(winProj);
    assert.equal(winProj.project_name, 'test-agy');
  } finally {
    repo.close();
  }

  // 2. Insert legacy "CLI Project" rows directly into SQLite and reopen to verify lossless migration
  const rawDb = new DatabaseSync(dbPath);
  try {
    const legacyIso = new Date().toISOString();
    rawDb
      .prepare(
        `
      INSERT INTO events (
        event_uid, agent_type, hook_event, session_id, turn_id, timestamp,
        enterprise_id, department_id, employee_id, employee_name, department,
        project_key, project_name, workspace_path, model, prompt, total_tokens, created_at
      ) VALUES (?, 'antigravity', 'turn_complete', ?, '', ?, 'ent-default', '', 'emp-1', '罗剑', '研发', ?, 'CLI Project', ?, 'gemini-4-neon', 'legacy cli prompt', 150, ?)
    `
      )
      .run(
        'legacy-cli-mr',
        'sess-mr-cli-legacy',
        legacyIso,
        'github.com/yueying0083/AgentReporter',
        '/Users/luojian/Documents/git_repo/ModelReporter',
        legacyIso
      );
    rawDb
      .prepare(
        `
      INSERT INTO events (
        event_uid, agent_type, hook_event, session_id, turn_id, timestamp,
        enterprise_id, department_id, employee_id, employee_name, department,
        project_key, project_name, workspace_path, model, prompt, total_tokens, created_at
      ) VALUES (?, 'antigravity', 'turn_complete', ?, '', ?, 'ent-default', '', 'emp-1', '罗剑', '研发', ?, 'CLI Project', ?, 'gemini-4-neon', 'legacy win prompt', 100, ?)
    `
      )
      .run('legacy-cli-win', 'sess-win-legacy', legacyIso, 'test-claude', 'C:\\Users\\luoj\\test-claude', legacyIso);
  } finally {
    rawDb.close();
  }

  const migratedRepo = openDatabase(dbPath);
  try {
    const { projects } = migratedRepo.listProjects({ days: 7 });
    const mrProj = projects.find((p) => p.project_key === 'github.com/yueying0083/AgentReporter');
    const winClaude = projects.find((p) => p.project_key === 'test-claude');
    assert.ok(mrProj);
    assert.equal(mrProj.project_name, 'AgentReporter');
    assert.equal(mrProj.total_events, 3);
    assert.ok(winClaude);
    assert.equal(winClaude.project_name, 'test-claude');
    assert.equal(winClaude.total_events, 1);

    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const remaining = checkDb
        .prepare("SELECT COUNT(*) AS cnt FROM events WHERE lower(trim(project_name)) = 'cli project'")
        .get();
      assert.equal(Number(remaining?.cnt || 0), 0);
    } finally {
      checkDb.close();
    }
  } finally {
    migratedRepo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
