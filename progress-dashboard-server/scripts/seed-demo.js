import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';

const EMPLOYEES = [
  { id: 'emp-001', name: '张伟', email: 'zhangwei@company.com', department: '研发部' },
  { id: 'emp-002', name: '李娜', email: 'lina@company.com', department: '研发部' },
  { id: 'emp-003', name: '王浩', email: 'wanghao@company.com', department: '研发部' },
  { id: 'emp-004', name: '陈思琪', email: 'chensiqi@company.com', department: '产品部' },
  { id: 'emp-005', name: '刘洋', email: 'liuyang@company.com', department: '运营部' },
  { id: 'emp-006', name: '周敏', email: 'zhoumin@company.com', department: '研发部' }
];

const PROJECTS = {
  orderCenter: {
    key: 'order-center',
    name: '订单中心重构',
    workspace_path: '/workspace/order-center',
    git_repo: 'git@git.company.com:commerce/order-center.git',
    git_branch: 'feat/split-settlement'
  },
  aiGateway: {
    key: 'ai-copilot-gateway',
    name: 'AI 智能客服网关',
    workspace_path: '/workspace/ai-copilot-gateway',
    git_repo: 'git@git.company.com:platform/ai-copilot-gateway.git',
    git_branch: 'feat/streaming-fallback'
  },
  opsConsole: {
    key: 'ops-growth-console',
    name: '运营增长活动后台',
    workspace_path: '/workspace/ops-growth-console',
    git_repo: 'git@git.company.com:growth/ops-growth-console.git',
    git_branch: 'main'
  },
  checkoutSdk: {
    key: 'mobile-checkout-sdk',
    name: '移动端收银台 SDK',
    workspace_path: '/workspace/mobile-checkout-sdk',
    git_repo: 'git@git.company.com:pay/mobile-checkout-sdk.git',
    git_branch: 'feat/apple-pay-bridge'
  }
};

/**
 * Generate realistic Chinese demo events spanning the last 7 days across 5 agents and 3 departments.
 */
export function buildDemoEvents(nowMs = Date.now()) {
  const hour = 3_600_000;
  const day = 24 * hour;

  const specs = [
    // Day -6
    {
      uid: 'demo-evt-01',
      offsetMs: -(6 * day + 4 * hour),
      agent: 'claude-code',
      hook: 'turn_complete',
      session: 'sess-cc-101',
      turn: '1',
      emp: EMPLOYEES[0],
      proj: PROJECTS.orderCenter,
      model: 'claude-sonnet-4-20250514',
      prompt: '梳理订单中心拆单与清分状态机，给出核心表结构与幂等校验设计。',
      response: '已完成订单主表、子单分账表及状态机流转图，新增 idempotency_key 唯一索引防止重复清分。',
      summary: '设计订单中心拆单清分表结构与状态机幂等校验方案',
      tokens: { input_tokens: 18500, output_tokens: 4200, cache_read_tokens: 42000, cache_creation_tokens: 6500 },
      tools: ['Read', 'Write', 'Bash'],
      files: ['docs/order-split-design.md', 'migrations/0012_order_split.sql'],
      duration: 14200
    },
    {
      uid: 'demo-evt-02',
      offsetMs: -(6 * day + 2 * hour),
      agent: 'workbuddy',
      hook: 'turn_complete',
      session: 'sess-wb-102',
      turn: '1',
      emp: EMPLOYEES[3],
      proj: PROJECTS.orderCenter,
      model: 'hunyuan-turbos',
      prompt: '基于订单拆单需求撰写 PRD 验收标准与异常退款边界用例。',
      response: '输出 14 条核心验收标准，覆盖部分退货、优惠券分摊回滚及跨境税费重算场景。',
      summary: '编写订单拆单 PRD 验收标准与部分退款边界用例',
      tokens: { input_tokens: 9200, output_tokens: 3100, cache_read_tokens: 12000 },
      tools: ['Read', 'Edit'],
      files: ['prd/order-split-acceptance.md'],
      duration: 9800
    },

    // Day -5
    {
      uid: 'demo-evt-03',
      offsetMs: -(5 * day + 6 * hour),
      agent: 'codex',
      hook: 'turn_complete',
      session: 'sess-cx-201',
      turn: '1',
      emp: EMPLOYEES[1],
      proj: PROJECTS.aiGateway,
      model: 'gpt-5-codex',
      prompt: '为客服网关 SSE 流式响应增加多模型自动降级熔断器与重试策略。',
      response: '实现 CircuitBreaker 与上游健康探测，主模型超时 2.5s 自动切换备用线路并保留上下文。',
      summary: '实现 AI 客服网关流式熔断器与自动降级切换逻辑',
      tokens: { input_tokens: 15400, output_tokens: 3800, cache_read_tokens: 28000, reasoning_tokens: 2400 },
      tools: ['shell', 'apply_patch'],
      files: ['internal/gateway/breaker.go', 'internal/gateway/stream_proxy.go'],
      duration: 18500
    },
    {
      uid: 'demo-evt-04',
      offsetMs: -(5 * day + 3 * hour),
      agent: 'cursor',
      hook: 'afterAgentResponse',
      session: 'sess-cur-202',
      turn: '1',
      emp: EMPLOYEES[4],
      proj: PROJECTS.opsConsole,
      model: 'gpt-4.1',
      prompt: '生成双十二拉新活动配置 JSON Schema 与运营投放效果归因 SQL。',
      response: '完成活动规则 Schema 校验及按渠道/券批次统计 ROI 的分析 SQL。',
      summary: '产出拉新活动配置 Schema 与渠道 ROI 归因 SQL',
      tokens: { input_tokens: 7600, output_tokens: 2150 },
      tools: ['edit_file'],
      files: ['config/campaigns/double12-schema.json', 'analytics/roi_attribution.sql'],
      duration: 7400
    },

    // Day -4
    {
      uid: 'demo-evt-05',
      offsetMs: -(4 * day + 7 * hour),
      agent: 'claude-code',
      hook: 'turn_complete',
      session: 'sess-cc-301',
      turn: '1',
      emp: EMPLOYEES[0],
      proj: PROJECTS.orderCenter,
      model: 'claude-sonnet-4-20250514',
      prompt: '实现拆单结算核心 Service 与分布式事务补偿任务，并补充单元测试。',
      response: '完成 SettlementService.SplitAndFreeze 与定时补偿扫表逻辑，12 个单测用例全部通过。',
      summary: '完成订单拆单冻结服务与事务补偿单测（12/12 通过）',
      tokens: { input_tokens: 24300, output_tokens: 6100, cache_read_tokens: 68000, cache_creation_tokens: 9200 },
      tools: ['Read', 'Edit', 'Bash'],
      files: ['src/service/settlement.ts', 'src/jobs/compensate.ts', 'test/settlement.test.ts'],
      duration: 21400
    },
    {
      uid: 'demo-evt-06',
      offsetMs: -(4 * day + 4 * hour),
      agent: 'antigravity',
      hook: 'turn_complete',
      session: 'sess-agy-302',
      turn: '1',
      emp: EMPLOYEES[2],
      proj: PROJECTS.checkoutSdk,
      model: 'gemini-2.5-pro',
      prompt: '封装 iOS / Android 混合容器收银台桥接协议，支持 Apple Pay 与微信支付回调。',
      response: '实现统一 JSBridge 事件总线及验签回调适配器，解决 WebView 冷启动回调丢失问题。',
      summary: '实现移动端收银台 JSBridge 支付桥接与回调验签适配',
      tokens: { input_tokens: 21000, output_tokens: 5200, cache_read_tokens: 46000, reasoning_tokens: 1800 },
      tools: ['read_file', 'write_file', 'run_command'],
      files: ['src/bridge/pay-bridge.ts', 'src/adapters/apple-pay.ts', 'src/adapters/wechat-pay.ts'],
      duration: 16300
    },
    {
      uid: 'demo-evt-07',
      offsetMs: -(4 * day + 1 * hour),
      agent: 'workbuddy',
      hook: 'turn_complete',
      session: 'sess-wb-303',
      turn: '1',
      emp: EMPLOYEES[4],
      proj: PROJECTS.opsConsole,
      model: 'hunyuan-coder',
      prompt: '优化运营活动预览页与优惠券批量发券 CSV 校验脚本。',
      response: '增加千行级 CSV 流式校验与错误行号定位提示，避免大文件上传卡顿。',
      summary: '优化运营批量发券 CSV 流式校验与错误行定位提示',
      tokens: { input_tokens: 11200, output_tokens: 2800, cache_read_tokens: 15000 },
      tools: ['Read', 'Edit'],
      files: ['src/utils/csv-validator.js', 'src/pages/CouponBatchImport.vue'],
      duration: 8900
    },

    // Day -3
    {
      uid: 'demo-evt-08',
      offsetMs: -(3 * day + 6 * hour),
      agent: 'codex',
      hook: 'turn_complete',
      session: 'sess-cx-401',
      turn: '1',
      emp: EMPLOYEES[1],
      proj: PROJECTS.aiGateway,
      model: 'gpt-5-codex',
      prompt: '增加客服知识库向量检索缓存与敏感词实时脱敏过滤器。',
      response: '基于 LRU + Redis 双级缓存命中率提升至 74%，响应延迟降低 190ms。',
      summary: '上线 AI 客服知识库双级缓存与敏感词实时脱敏过滤器',
      tokens: { input_tokens: 19800, output_tokens: 4600, cache_read_tokens: 52000, reasoning_tokens: 3100 },
      tools: ['shell', 'apply_patch'],
      files: ['internal/rag/cache.go', 'internal/redact/pii_filter.go'],
      duration: 19200
    },
    {
      uid: 'demo-evt-09',
      offsetMs: -(3 * day + 3 * hour),
      agent: 'cursor',
      hook: 'afterAgentResponse',
      session: 'sess-cur-402',
      turn: '1',
      emp: EMPLOYEES[5],
      proj: PROJECTS.opsConsole,
      model: 'claude-3-7-sonnet',
      prompt: '重构活动数据看板漏斗图与实时转化率趋势组件，消除重复渲染。',
      response: '抽离 useFunnelMetrics hook 并采用虚拟列表渲染，长列表 FPS 稳定在 60。',
      summary: '重构运营活动漏斗图组件并修复大列表渲染卡顿',
      tokens: { input_tokens: 16200, output_tokens: 3900, cache_read_tokens: 31000 },
      tools: ['edit_file', 'run_terminal_cmd'],
      files: ['src/components/FunnelChart.tsx', 'src/hooks/useFunnelMetrics.ts'],
      duration: 12700
    },
    {
      uid: 'demo-evt-10',
      offsetMs: -(3 * day + 1 * hour),
      agent: 'antigravity',
      hook: 'turn_complete',
      session: 'sess-agy-403',
      turn: '1',
      emp: EMPLOYEES[3],
      proj: PROJECTS.checkoutSdk,
      model: 'gemini-2.5-flash',
      prompt: '整理移动端收银台埋点事件字典与转化漏斗指标定义文档。',
      response: '完成支付拉起、指纹确认、通道跳转、结果页 11 个核心埋点字段规范。',
      summary: '制定移动端收银台 11 个关键转化埋点规范文档',
      tokens: { input_tokens: 8400, output_tokens: 2400, cache_read_tokens: 9000 },
      tools: ['write_file'],
      files: ['docs/checkout-tracking-spec.md'],
      duration: 5600
    },

    // Day -2
    {
      uid: 'demo-evt-11',
      offsetMs: -(2 * day + 8 * hour),
      agent: 'claude-code',
      hook: 'turn_complete',
      session: 'sess-cc-501',
      turn: '1',
      emp: EMPLOYEES[0],
      proj: PROJECTS.orderCenter,
      model: 'claude-sonnet-4-20250514',
      prompt: '排查订单中心压测下 MySQL 死锁问题，优化行锁获取顺序与联合索引。',
      response: '定位到并发退款与清分更新顺序相反导致死锁，统一按 sub_order_id 升序加锁并增加覆盖索引。',
      summary: '修复订单中心高并发退款与清分更新 MySQL 死锁问题',
      tokens: { input_tokens: 28900, output_tokens: 5800, cache_read_tokens: 84000, cache_creation_tokens: 7800 },
      tools: ['Read', 'Edit', 'Bash'],
      files: ['src/repository/order-lock.ts', 'migrations/0013_order_covering_idx.sql'],
      duration: 24500
    },
    {
      uid: 'demo-evt-12',
      offsetMs: -(2 * day + 5 * hour),
      agent: 'antigravity',
      hook: 'turn_complete',
      session: 'sess-agy-502',
      turn: '1',
      emp: EMPLOYEES[2],
      proj: PROJECTS.checkoutSdk,
      model: 'gemini-2.5-pro',
      prompt: '编写收银台 SDK 弱网断网重连与幂等查单状态轮询器。',
      response: '实现指数退避轮询与本地未决订单恢复机制，弱网支付成功率模拟测试提升 6.2%。',
      summary: '完成收银台弱网指数退避查单与未决订单恢复机制',
      tokens: { input_tokens: 17500, output_tokens: 4300, cache_read_tokens: 39000, reasoning_tokens: 2100 },
      tools: ['read_file', 'edit_file', 'run_command'],
      files: ['src/core/polling.ts', 'src/core/pending-recovery.ts', 'test/polling.test.ts'],
      duration: 15100
    },
    {
      uid: 'demo-evt-13',
      offsetMs: -(2 * day + 2 * hour),
      agent: 'workbuddy',
      hook: 'turn_complete',
      session: 'sess-wb-503',
      turn: '1',
      emp: EMPLOYEES[5],
      proj: PROJECTS.orderCenter,
      model: 'hunyuan-turbos',
      prompt: '开发订单管理后台分账明细导出与异常告警列表页面。',
      response: '新增分账流水多维筛选、异步导出任务轮询与重试操作按钮。',
      summary: '开发订单后台分账明细异步导出与异常重试界面',
      tokens: { input_tokens: 13100, output_tokens: 3400, cache_read_tokens: 21000 },
      tools: ['Read', 'Write'],
      files: ['admin-web/src/views/SplitLedger.tsx', 'admin-web/src/api/order.ts'],
      duration: 11200
    },

    // Day -1 (yesterday)
    {
      uid: 'demo-evt-14',
      offsetMs: -(1 * day + 7 * hour),
      agent: 'codex',
      hook: 'turn_complete',
      session: 'sess-cx-601',
      turn: '1',
      emp: EMPLOYEES[1],
      proj: PROJECTS.aiGateway,
      model: 'gpt-5-codex',
      prompt: '对接工单系统 Webhook 回调，支持客服对话自动生成工单摘要与标签分类。',
      response: '新增异步队列消费与结构化 JSON 提取，工单自动建单准确率达 93%。',
      summary: '对接客服对话自动生成工单摘要与分类 Webhook',
      tokens: { input_tokens: 22400, output_tokens: 5100, cache_read_tokens: 61000, reasoning_tokens: 2900 },
      tools: ['shell', 'apply_patch'],
      files: ['internal/webhook/ticket_sync.go', 'internal/classifier/intent.go'],
      duration: 17800
    },
    {
      uid: 'demo-evt-15',
      offsetMs: -(1 * day + 4 * hour),
      agent: 'claude-code',
      hook: 'turn_complete',
      session: 'sess-cc-602',
      turn: '1',
      emp: EMPLOYEES[0],
      proj: PROJECTS.orderCenter,
      model: 'claude-opus-4-20250514',
      prompt: '进行订单中心全链路灰度和对账脚本联调，核对清分金额精度（分/厘舍入）。',
      response: '发现银行家舍入法尾差累计 1 分问题，统一采用最大余数法分摊并验证 10 万笔压测账平。',
      summary: '修复订单分账尾差并完成 10 万笔灰度对账联调',
      tokens: { input_tokens: 31200, output_tokens: 7400, cache_read_tokens: 96000, cache_creation_tokens: 11000 },
      tools: ['Read', 'Edit', 'Bash'],
      files: ['src/utils/money-allocate.ts', 'scripts/reconcile-check.ts', 'test/reconcile.test.ts'],
      duration: 28900
    },
    {
      uid: 'demo-evt-16',
      offsetMs: -(1 * day + 2 * hour),
      agent: 'cursor',
      hook: 'afterAgentResponse',
      session: 'sess-cur-603',
      turn: '1',
      emp: EMPLOYEES[4],
      proj: PROJECTS.opsConsole,
      model: 'gpt-4.1-mini',
      prompt: '配置新人首单立减活动灰度白名单和运营日报自动推送文案模板。',
      response: '完成白名单校验接口与飞书/企微日报卡片模板，支持按转化率标红预警。',
      summary: '完成新人立减活动灰度白名单与运营日报卡片模板',
      tokens: { input_tokens: 9600, output_tokens: 2700, cache_read_tokens: 14000 },
      tools: ['edit_file'],
      files: ['src/campaigns/whitelist.ts', 'templates/daily-ops-card.json'],
      duration: 6900
    },

    // Today (last 12 hours)
    {
      uid: 'demo-evt-17',
      offsetMs: -(8 * hour),
      agent: 'claude-code',
      hook: 'turn_complete',
      session: 'sess-cc-701',
      turn: '1',
      emp: EMPLOYEES[0],
      proj: PROJECTS.orderCenter,
      model: 'claude-sonnet-4-20250514',
      prompt: '补充订单中心 OpenAPI 文档、Prometheus 关键指标埋点与上线回滚 Checklist。',
      response: '新增拆单耗时 P99、对账差异告警指标及灰度切流回滚脚本，准备今晚 10% 放量。',
      summary: '补充订单中心监控指标埋点与灰度放量回滚脚本',
      tokens: { input_tokens: 19400, output_tokens: 4500, cache_read_tokens: 55000, cache_creation_tokens: 4800 },
      tools: ['Read', 'Write', 'Bash'],
      files: ['src/metrics/order-prom.ts', 'docs/release-checklist.md', 'scripts/rollback-gray.sh'],
      duration: 13800
    },
    {
      uid: 'demo-evt-18',
      offsetMs: -(5 * hour),
      agent: 'antigravity',
      hook: 'turn_complete',
      session: 'sess-agy-702',
      turn: '1',
      emp: EMPLOYEES[2],
      proj: PROJECTS.checkoutSdk,
      model: 'gemini-2.5-pro',
      prompt: '验证收银台 SDK v2.4 在 iOS 18 WebKit 下的键盘遮挡与安全区适配问题。',
      response: '改用 visualViewport 动态计算底部弹窗偏移并补充 E2E 回归用例。',
      summary: '修复收银台 SDK iOS 18 安全区键盘遮挡与 E2E 回归',
      tokens: { input_tokens: 14800, output_tokens: 3600, cache_read_tokens: 33000, reasoning_tokens: 1500 },
      tools: ['read_file', 'edit_file', 'run_command'],
      files: ['src/ui/sheet-layout.css', 'src/ui/viewport-adapter.ts', 'e2e/ios-keyboard.spec.ts'],
      duration: 12400
    },
    {
      uid: 'demo-evt-19',
      offsetMs: -(3 * hour),
      agent: 'codex',
      hook: 'turn_complete',
      session: 'sess-cx-703',
      turn: '1',
      emp: EMPLOYEES[1],
      proj: PROJECTS.aiGateway,
      model: 'gpt-5-codex',
      prompt: '为客服网关新增按租户维度统计 Token 配额限流中间件与告警通知。',
      response: '实现令牌桶限流与 80% 配额阈值预警事件，集成测试全部通过。',
      summary: '实现 AI 客服网关多租户 Token 配额限流与阈值告警',
      tokens: { input_tokens: 16900, output_tokens: 4100, cache_read_tokens: 44000, reasoning_tokens: 2200 },
      tools: ['shell', 'apply_patch'],
      files: ['internal/ratelimit/tenant_quota.go', 'internal/ratelimit/tenant_quota_test.go'],
      duration: 14900
    },
    {
      uid: 'demo-evt-20',
      offsetMs: -(2 * hour),
      agent: 'workbuddy',
      hook: 'turn_complete',
      session: 'sess-wb-704',
      turn: '1',
      emp: EMPLOYEES[3],
      proj: PROJECTS.aiGateway,
      model: 'hunyuan-turbos',
      prompt: '总结本周智能客服命中率提升实验结果并规划下周多轮澄清引导策略。',
      response: '梳理 A/B 实验数据：首轮解决率由 61% 提升至 72%，下周聚焦售后退换货多轮引导。',
      summary: '复盘智能客服 A/B 实验（解决率升至 72%）并规划下周策略',
      tokens: { input_tokens: 10500, output_tokens: 2950, cache_read_tokens: 18000 },
      tools: ['Read', 'Write'],
      files: ['docs/copilot-ab-review.md'],
      duration: 8200
    },
    {
      uid: 'demo-evt-21',
      offsetMs: -(1 * hour),
      agent: 'cursor',
      hook: 'afterAgentResponse',
      session: 'sess-cur-705',
      turn: '1',
      emp: EMPLOYEES[5],
      proj: PROJECTS.opsConsole,
      model: 'claude-3-7-sonnet',
      prompt: '修复运营活动后台导出报表时区偏差及表格固定列样式错位问题。',
      response: '统一服务端输出 ISO8601 +8 时区并在前端格式化，修复 Safari 下 sticky 阴影闪烁。',
      summary: '修复运营后台导出报表时区偏差与固定列样式错位',
      tokens: { input_tokens: 11800, output_tokens: 2850, cache_read_tokens: 26000 },
      tools: ['edit_file'],
      files: ['src/utils/datetime.ts', 'src/styles/table-sticky.css'],
      duration: 7800
    }
  ];

  return specs.map((s) => ({
    event_uid: s.uid,
    agent_type: s.agent,
    hook_event: s.hook,
    session_id: s.session,
    turn_id: s.turn,
    timestamp: new Date(nowMs + s.offsetMs).toISOString(),
    employee: s.emp,
    project: s.proj,
    model: s.model,
    prompt: s.prompt,
    response_summary: s.response,
    work_summary: s.summary,
    tokens: s.tokens,
    tools_used: s.tools,
    files_touched: s.files,
    duration_ms: s.duration,
    status: 'ok',
    raw_meta: { seeded: true }
  }));
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

/**
 * Seed a dual-enterprise, tree-department, 4-tier RBAC demo dataset idempotently.
 */
export function seedMultiTenantDemo(repo, { nowMs = Date.now(), password = 'admin123' } = {}) {
  const hour = 3_600_000;
  const day = 24 * hour;

  function ensureEnterprise(spec) {
    const existing = repo.getEnterpriseById(spec.id) || repo.getEnterpriseBySlug(spec.slug);
    if (existing) {
      return existing;
    }
    return repo.createEnterprise(spec);
  }

  function ensureDepartment(spec) {
    const existing = repo.getDepartmentById(spec.id);
    if (existing) {
      return existing;
    }
    return repo.createDepartment(spec);
  }

  function ensureUser(spec) {
    const existing = repo.db
      .prepare('SELECT id FROM admin_users WHERE username = ? LIMIT 1')
      .get(spec.username);
    if (existing) {
      return repo.getUserById(existing.id);
    }
    return repo.createOrgUser({ ...spec, password, must_change_password: false });
  }

  // 1. Platform super_admin
  ensureUser({
    username: 'admin',
    display_name: '平台超级管理员',
    role: 'super_admin',
    enterprise_id: null,
    department_id: null,
    employee_id: '',
    email: 'admin@modelreporter.local'
  });

  // 2. Enterprise A: 极客云科技
  const geekcloud = ensureEnterprise({
    id: 'ent-geekcloud',
    slug: 'geekcloud',
    name: '极客云科技'
  });

  ensureDepartment({ id: 'dept-gc-root', enterprise_id: geekcloud.id, parent_id: null, name: '极客云科技', code: 'GC', sort_order: 0 });
  ensureDepartment({ id: 'dept-gc-rd', enterprise_id: geekcloud.id, parent_id: 'dept-gc-root', name: '研发中心', code: 'RD', sort_order: 1 });
  ensureDepartment({ id: 'dept-gc-arch', enterprise_id: geekcloud.id, parent_id: 'dept-gc-rd', name: '平台架构组', code: 'ARCH', sort_order: 1 });
  ensureDepartment({ id: 'dept-gc-biz', enterprise_id: geekcloud.id, parent_id: 'dept-gc-rd', name: '业务研发组', code: 'BIZ', sort_order: 2 });
  ensureDepartment({ id: 'dept-gc-prod', enterprise_id: geekcloud.id, parent_id: 'dept-gc-root', name: '产品设计部', code: 'PROD', sort_order: 2 });
  ensureDepartment({ id: 'dept-gc-ops', enterprise_id: geekcloud.id, parent_id: 'dept-gc-root', name: '增长运营部', code: 'OPS', sort_order: 3 });

  ensureUser({
    username: 'gc_admin',
    display_name: '极客云管理员',
    role: 'org_admin',
    enterprise_id: geekcloud.id,
    department_id: 'dept-gc-root',
    employee_id: '',
    email: 'gc_admin@geekcloud.cn'
  });
  ensureUser({
    username: 'gc_rd_lead',
    display_name: '研发中心负责人',
    role: 'dept_admin',
    enterprise_id: geekcloud.id,
    department_id: 'dept-gc-rd',
    employee_id: '',
    email: 'rd_lead@geekcloud.cn'
  });
  ensureUser({
    username: 'gc_arch_lead',
    display_name: '平台架构组长',
    role: 'dept_admin',
    enterprise_id: geekcloud.id,
    department_id: 'dept-gc-arch',
    employee_id: '',
    email: 'arch_lead@geekcloud.cn'
  });
  ensureUser({
    username: 'zhangwei',
    display_name: '张伟',
    role: 'employee',
    enterprise_id: geekcloud.id,
    department_id: 'dept-gc-arch',
    employee_id: 'emp-001',
    email: 'zhangwei@geekcloud.cn'
  });
  ensureUser({
    username: 'lina',
    display_name: '李娜',
    role: 'employee',
    enterprise_id: geekcloud.id,
    department_id: 'dept-gc-biz',
    employee_id: 'emp-002',
    email: 'lina@geekcloud.cn'
  });

  // 3. Enterprise B: 星辰智造
  const starfab = ensureEnterprise({
    id: 'ent-starfab',
    slug: 'starfab',
    name: '星辰智造'
  });

  ensureDepartment({ id: 'dept-sf-root', enterprise_id: starfab.id, parent_id: null, name: '星辰智造', code: 'SF', sort_order: 0 });
  ensureDepartment({ id: 'dept-sf-ai', enterprise_id: starfab.id, parent_id: 'dept-sf-root', name: 'AI 算法部', code: 'AI', sort_order: 1 });
  ensureDepartment({ id: 'dept-sf-mfg', enterprise_id: starfab.id, parent_id: 'dept-sf-root', name: '智能制造交付部', code: 'MFG', sort_order: 2 });

  ensureUser({
    username: 'sf_admin',
    display_name: '星辰智造管理员',
    role: 'org_admin',
    enterprise_id: starfab.id,
    department_id: 'dept-sf-root',
    employee_id: '',
    email: 'sf_admin@starfab.cn'
  });
  ensureUser({
    username: 'sf_ai_lead',
    display_name: 'AI 算法部主管',
    role: 'dept_admin',
    enterprise_id: starfab.id,
    department_id: 'dept-sf-ai',
    employee_id: '',
    email: 'ai_lead@starfab.cn'
  });

  // 4. Multi-enterprise events across all 5 agents & departments
  const multiEvents = [
    // GeekCloud: 平台架构组 (emp-001 张伟, emp-003 王浩)
    {
      event_uid: 'demo-gc-evt-01',
      enterprise_id: geekcloud.id,
      department_id: 'dept-gc-arch',
      agent_type: 'claude-code',
      hook_event: 'turn_complete',
      session_id: 'sess-gc-101',
      turn_id: '1',
      timestamp: new Date(nowMs - (5 * day + 4 * hour)).toISOString(),
      employee: { id: 'emp-001', name: '张伟', email: 'zhangwei@geekcloud.cn', department: '平台架构组' },
      project: PROJECTS.orderCenter,
      model: 'claude-sonnet-4-20250514',
      prompt: '设计订单中心多租户清分表结构与幂等状态机。',
      response_summary: '完成子单分账表结构与 idempotency_key 唯一索引设计。',
      work_summary: '设计订单中心拆单清分表结构与幂等状态机',
      tokens: { input_tokens: 18500, output_tokens: 4200, cache_read_tokens: 42000, cache_creation_tokens: 6500 },
      tools_used: ['Read', 'Write', 'Bash'],
      files_touched: ['docs/order-split-design.md', 'migrations/0012_order_split.sql'],
      duration_ms: 14200
    },
    {
      event_uid: 'demo-gc-evt-02',
      enterprise_id: geekcloud.id,
      department_id: 'dept-gc-arch',
      agent_type: 'claude-code',
      hook_event: 'turn_complete',
      session_id: 'sess-gc-102',
      turn_id: '1',
      timestamp: new Date(nowMs - (2 * day + 6 * hour)).toISOString(),
      employee: { id: 'emp-001', name: '张伟', email: 'zhangwei@geekcloud.cn', department: '平台架构组' },
      project: PROJECTS.orderCenter,
      model: 'claude-opus-4-20250514',
      prompt: '排查订单中心高并发退款与清分更新 MySQL 死锁问题。',
      response_summary: '统一按 sub_order_id 升序加锁并增加覆盖索引，压测无死锁。',
      work_summary: '修复订单中心并发退款与清分 MySQL 死锁问题',
      tokens: { input_tokens: 28900, output_tokens: 5800, cache_read_tokens: 84000, cache_creation_tokens: 7800 },
      tools_used: ['Read', 'Edit', 'Bash'],
      files_touched: ['src/repository/order-lock.ts', 'migrations/0013_order_covering_idx.sql'],
      duration_ms: 24500
    },
    {
      event_uid: 'demo-gc-evt-03',
      enterprise_id: geekcloud.id,
      department_id: 'dept-gc-arch',
      agent_type: 'antigravity',
      hook_event: 'turn_complete',
      session_id: 'sess-gc-103',
      turn_id: '1',
      timestamp: new Date(nowMs - (1 * day + 5 * hour)).toISOString(),
      employee: { id: 'emp-003', name: '王浩', email: 'wanghao@geekcloud.cn', department: '平台架构组' },
      project: PROJECTS.checkoutSdk,
      model: 'gemini-2.5-pro',
      prompt: '封装 iOS / Android 混合容器收银台 JSBridge 与支付回调验签。',
      response_summary: '实现统一 JSBridge 事件总线并修复冷启动回调丢失。',
      work_summary: '实现移动端收银台 JSBridge 支付桥接与验签适配',
      tokens: { input_tokens: 21000, output_tokens: 5200, cache_read_tokens: 46000, reasoning_tokens: 1800 },
      tools_used: ['read_file', 'write_file', 'run_command'],
      files_touched: ['src/bridge/pay-bridge.ts', 'src/adapters/apple-pay.ts'],
      duration_ms: 16300
    },

    // GeekCloud: 业务研发组 (emp-002 李娜)
    {
      event_uid: 'demo-gc-evt-04',
      enterprise_id: geekcloud.id,
      department_id: 'dept-gc-biz',
      agent_type: 'codex',
      hook_event: 'turn_complete',
      session_id: 'sess-gc-201',
      turn_id: '1',
      timestamp: new Date(nowMs - (3 * day + 4 * hour)).toISOString(),
      employee: { id: 'emp-002', name: '李娜', email: 'lina@geekcloud.cn', department: '业务研发组' },
      project: PROJECTS.aiGateway,
      model: 'gpt-5-codex',
      prompt: '为客服网关 SSE 流式响应增加多模型自动降级熔断器。',
      response_summary: '实现 CircuitBreaker 与上游健康探测，超时 2.5s 自动切换备用线路。',
      work_summary: '实现 AI 客服网关流式熔断器与自动降级切换逻辑',
      tokens: { input_tokens: 15400, output_tokens: 3800, cache_read_tokens: 28000, reasoning_tokens: 2400 },
      tools_used: ['shell', 'apply_patch'],
      files_touched: ['internal/gateway/breaker.go', 'internal/gateway/stream_proxy.go'],
      duration_ms: 18500
    },
    {
      event_uid: 'demo-gc-evt-05',
      enterprise_id: geekcloud.id,
      department_id: 'dept-gc-biz',
      agent_type: 'codex',
      hook_event: 'turn_complete',
      session_id: 'sess-gc-202',
      turn_id: '1',
      timestamp: new Date(nowMs - (6 * hour)).toISOString(),
      employee: { id: 'emp-002', name: '李娜', email: 'lina@geekcloud.cn', department: '业务研发组' },
      project: PROJECTS.aiGateway,
      model: 'gpt-5-codex',
      prompt: '增加按租户维度统计 Token 配额限流中间件与告警事件。',
      response_summary: '完成令牌桶限流与 80% 配额阈值预警，单测全过。',
      work_summary: '实现 AI 客服网关租户 Token 配额限流与预警',
      tokens: { input_tokens: 16900, output_tokens: 4100, cache_read_tokens: 44000, reasoning_tokens: 2200 },
      tools_used: ['shell', 'apply_patch'],
      files_touched: ['internal/ratelimit/tenant_quota.go'],
      duration_ms: 14900
    },

    // GeekCloud: 产品设计部 (emp-004 陈思琪)
    {
      event_uid: 'demo-gc-evt-06',
      enterprise_id: geekcloud.id,
      department_id: 'dept-gc-prod',
      agent_type: 'workbuddy',
      hook_event: 'turn_complete',
      session_id: 'sess-gc-301',
      turn_id: '1',
      timestamp: new Date(nowMs - (4 * day + 2 * hour)).toISOString(),
      employee: { id: 'emp-004', name: '陈思琪', email: 'chensiqi@geekcloud.cn', department: '产品设计部' },
      project: PROJECTS.orderCenter,
      model: 'hunyuan-turbos',
      prompt: '基于订单拆单需求撰写 PRD 验收标准与异常退款边界用例。',
      response_summary: '输出 14 条核心验收标准，覆盖部分退货与优惠券分摊回滚场景。',
      work_summary: '编写订单拆单 PRD 验收标准与退款边界用例',
      tokens: { input_tokens: 9200, output_tokens: 3100, cache_read_tokens: 12000 },
      tools_used: ['Read', 'Edit'],
      files_touched: ['prd/order-split-acceptance.md'],
      duration_ms: 9800
    },

    // GeekCloud: 增长运营部 (emp-005 刘洋)
    {
      event_uid: 'demo-gc-evt-07',
      enterprise_id: geekcloud.id,
      department_id: 'dept-gc-ops',
      agent_type: 'cursor',
      hook_event: 'afterAgentResponse',
      session_id: 'sess-gc-401',
      turn_id: '1',
      timestamp: new Date(nowMs - (1 * day + 3 * hour)).toISOString(),
      employee: { id: 'emp-005', name: '刘洋', email: 'liuyang@geekcloud.cn', department: '增长运营部' },
      project: PROJECTS.opsConsole,
      model: 'gpt-4.1',
      prompt: '生成拉新活动配置 JSON Schema 与运营渠道 ROI 归因 SQL。',
      response_summary: '完成活动规则校验 Schema 与按渠道统计 ROI 分析 SQL。',
      work_summary: '产出拉新活动配置 Schema 与渠道 ROI 归因 SQL',
      tokens: { input_tokens: 7600, output_tokens: 2150 },
      tools_used: ['edit_file'],
      files_touched: ['config/campaigns/schema.json', 'analytics/roi_attribution.sql'],
      duration_ms: 7400
    },

    // StarFab: AI 算法部 (emp-sf-001 陈明)
    {
      event_uid: 'demo-sf-evt-01',
      enterprise_id: starfab.id,
      department_id: 'dept-sf-ai',
      agent_type: 'claude-code',
      hook_event: 'turn_complete',
      session_id: 'sess-sf-101',
      turn_id: '1',
      timestamp: new Date(nowMs - (2 * day + 3 * hour)).toISOString(),
      employee: { id: 'emp-sf-001', name: '陈明', email: 'chenming@starfab.cn', department: 'AI 算法部' },
      project: {
        key: 'vision-defect-detector',
        name: '工业视觉质检系统',
        workspace_path: '/workspace/vision-defect-detector',
        git_repo: 'git@git.starfab.cn:ai/vision-defect-detector.git',
        git_branch: 'feat/tensorrt-int8'
      },
      model: 'claude-sonnet-4-20250514',
      prompt: '优化 PCB 焊点缺陷检测模型 TensorRT INT8 量化校准流水线。',
      response_summary: '完成动态范围校准脚本与推理延迟压测，单帧推理降至 4.2ms。',
      work_summary: '完成工业视觉质检 TensorRT INT8 量化流水线优化',
      tokens: { input_tokens: 22400, output_tokens: 5100, cache_read_tokens: 51000 },
      tools_used: ['Read', 'Write', 'Bash'],
      files_touched: ['src/trt/int8_calibrator.py', 'benchmarks/pcb_latency.py'],
      duration_ms: 19400
    },

    // StarFab: 智能制造交付部 (emp-sf-002 赵磊)
    {
      event_uid: 'demo-sf-evt-02',
      enterprise_id: starfab.id,
      department_id: 'dept-sf-mfg',
      agent_type: 'antigravity',
      hook_event: 'turn_complete',
      session_id: 'sess-sf-201',
      turn_id: '1',
      timestamp: new Date(nowMs - (8 * hour)).toISOString(),
      employee: { id: 'emp-sf-002', name: '赵磊', email: 'zhaolei@starfab.cn', department: '智能制造交付部' },
      project: {
        key: 'mes-edge-gateway',
        name: '产线 MES 边缘网关',
        workspace_path: '/workspace/mes-edge-gateway',
        git_repo: 'git@git.starfab.cn:mfg/mes-edge-gateway.git',
        git_branch: 'main'
      },
      model: 'gemini-2.5-pro',
      prompt: '实现产线 PLC OPC-UA 断网本地环形缓冲与恢复补传服务。',
      response_summary: '新增 SQLite 本地断点续传队列与 Modbus TCP 异常重连器。',
      work_summary: '实现产线 MES 边缘网关断网缓冲与恢复补传机制',
      tokens: { input_tokens: 16200, output_tokens: 3900, cache_read_tokens: 32000, reasoning_tokens: 1400 },
      tools_used: ['read_file', 'edit_file', 'run_command'],
      files_touched: ['edge/opcua/ring_buffer.go', 'edge/sync/replay.go'],
      duration_ms: 13200
    }
  ];

  const ingestRes = repo.ingestEvents(multiEvents);
  return {
    enterprises: [geekcloud, starfab],
    ingest: ingestRes
  };
}

if (isMain) {
  const config = loadConfig();
  const repo = openDatabase(config.dbPath);
  const reset = process.argv.includes('--reset');

  try {
    if (reset) {
      repo.db.exec("DELETE FROM events WHERE event_uid LIKE 'demo-%';");
      repo.db.exec("DELETE FROM admin_sessions WHERE user_id IN (SELECT id FROM admin_users WHERE username IN ('gc_admin','gc_rd_lead','gc_arch_lead','zhangwei','lina','sf_admin','sf_ai_lead'));");
      repo.db.exec("DELETE FROM admin_users WHERE username IN ('gc_admin','gc_rd_lead','gc_arch_lead','zhangwei','lina','sf_admin','sf_ai_lead');");
      repo.db.exec("DELETE FROM departments WHERE enterprise_id IN ('ent-geekcloud', 'ent-starfab');");
      repo.db.exec("DELETE FROM enterprises WHERE id IN ('ent-geekcloud', 'ent-starfab');");
    }
    const result = seedMultiTenantDemo(repo);
    console.log(
      `[seed-demo] db=${config.dbPath} enterprises=${result.enterprises.map((e) => e.slug).join(',')} accepted=${result.ingest.accepted} deduplicated=${result.ingest.deduplicated} total=${repo.getEventCount()}`
    );
  } finally {
    repo.close();
  }
}
