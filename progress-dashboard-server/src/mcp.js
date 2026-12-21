import { VERSION } from './config.js';
import { getCurrentLang, tr } from './i18n.js';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];
export const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

export const MCP_TOOLS = [
  {
    name: 'get_team_overview',
    description:
      '获取团队 AI 编程效能总览，包括总 Token 消耗、预估费用、活跃项目/员工数、每日趋势以及各智能体与模型分布。',
    inputSchema: {
      type: 'object',
      properties: {
        days: {
          type: 'integer',
          description: '统计最近多少天（默认 7，范围 1-365）',
          minimum: 1,
          maximum: 365
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'list_projects',
    description: '列出近期有 AI 编程活动的项目清单，含参与成员、Token 消耗、最新工作进展摘要。',
    inputSchema: {
      type: 'object',
      properties: {
        days: {
          type: 'integer',
          description: '统计最近多少天（默认 7，范围 1-365）',
          minimum: 1,
          maximum: 365
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'get_project_progress',
    description:
      '按项目名或 project_key（支持模糊匹配）查询项目详细进展：阶段总结、各成员分工贡献、修改文件清单与近期工作时间线。',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: '项目名称、project_key 或仓库关键字，例如 "order-center" 或 "订单中心"'
        },
        days: {
          type: 'integer',
          description: '统计最近多少天（默认 7，范围 1-365）',
          minimum: 1,
          maximum: 365
        },
        limit: {
          type: 'integer',
          description: '返回时间线事件条数上限（默认 50，范围 1-500）',
          minimum: 1,
          maximum: 500
        }
      },
      required: ['project'],
      additionalProperties: false
    }
  },
  {
    name: 'list_employees',
    description: '列出近期活跃员工清单，支持按部门过滤，返回常用智能体、参与项目数、Token 消耗与最新动态。',
    inputSchema: {
      type: 'object',
      properties: {
        days: {
          type: 'integer',
          description: '统计最近多少天（默认 7，范围 1-365）',
          minimum: 1,
          maximum: 365
        },
        department: {
          type: 'string',
          description: '可选部门名称过滤，例如 "研发部"、"产品部"'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'get_employee_activity',
    description:
      '按员工姓名、邮箱或员工 ID（支持模糊匹配）查询该员工近期在做什么项目、使用哪些 AI 工具以及具体工作记录。',
    inputSchema: {
      type: 'object',
      properties: {
        employee: {
          type: 'string',
          description: '员工姓名、邮箱或 ID，例如 "张伟" 或 "emp-001"'
        },
        days: {
          type: 'integer',
          description: '统计最近多少天（默认 7，范围 1-365）',
          minimum: 1,
          maximum: 365
        },
        limit: {
          type: 'integer',
          description: '返回工作记录条数上限（默认 50，范围 1-500）',
          minimum: 1,
          maximum: 500
        }
      },
      required: ['employee'],
      additionalProperties: false
    }
  },
  {
    name: 'get_token_usage',
    description: '按维度聚合统计 Token 消耗与预估费用，支持按天、员工、项目、智能体或模型分组。',
    inputSchema: {
      type: 'object',
      properties: {
        days: {
          type: 'integer',
          description: '统计最近多少天（默认 7，范围 1-365）',
          minimum: 1,
          maximum: 365
        },
        group_by: {
          type: 'string',
          enum: ['day', 'employee', 'project', 'agent', 'model'],
          description: '聚合维度：day | employee | project | agent | model（默认 day）'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'search_work_logs',
    description: '按关键字、项目、员工或智能体类型检索工作日志（prompt、回复摘要、工作总结、修改文件）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '全文模糊搜索关键词'
        },
        project: {
          type: 'string',
          description: '项目名或 project_key 过滤'
        },
        employee: {
          type: 'string',
          description: '员工姓名、邮箱或 ID 过滤'
        },
        agent: {
          type: 'string',
          description: '智能体类型过滤：claude-code | codex | antigravity | workbuddy | cursor'
        },
        days: {
          type: 'integer',
          description: '统计最近多少天（默认 7，范围 1-365）',
          minimum: 1,
          maximum: 365
        },
        limit: {
          type: 'integer',
          description: '返回条数上限（默认 50，范围 1-500）',
          minimum: 1,
          maximum: 500
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'get_org_tree',
    description: '获取当前权限范围内的企业组织架构树与成员分布。',
    inputSchema: {
      type: 'object',
      properties: {
        enterprise_id: {
          type: 'string',
          description: '可选企业 ID 或 slug（仅平台超管生效，其他角色自动锁定所属企业）'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'list_shared_sessions',
    description:
      '查看组织内同事分享给我的 AI 会话（以及我分享出的会话），用于跨角色接力（产品规划 → 设计出图 → 开发实现 → 产品/测试验收）。',
    inputSchema: {
      type: 'object',
      properties: {
        box: {
          type: 'string',
          enum: ['received', 'sent', 'all'],
          description: '筛选箱子：received（分享给我的，默认）| sent（我分享的）| all（全部可见）'
        },
        stage: {
          type: 'string',
          enum: ['product', 'design', 'dev', 'qa', 'ops', 'general'],
          description: '可选接力阶段过滤：product | design | dev | qa | ops | general'
        },
        query: {
          type: 'string',
          description: '按标题、交接说明、项目名、分享人或 session_id 模糊过滤'
        },
        unacknowledged_only: {
          type: 'boolean',
          description: '是否仅返回我尚未形成记忆/确认的分享（默认 false）'
        },
        limit: {
          type: 'integer',
          description: '返回条数上限（默认 20，范围 1-100）',
          minimum: 1,
          maximum: 100
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'get_shared_session',
    description:
      '读取指定会话分享的完整上下文：包括交接说明、协作接力链、交付产物清单（artifacts / chain_artifacts）、结构化记忆简报（memory_brief）、涉及文件与完整对话脉络，便于在本机 AI 助手中直接吸收形成记忆并接力下游工作。',
    inputSchema: {
      type: 'object',
      properties: {
        share_id: {
          type: 'string',
          description: '分享 ID（例如 shr_xxxxxxxx），可通过 list_shared_sessions 获取'
        },
        limit: {
          type: 'integer',
          description: '返回的对话轮次上限（默认 200，范围 1-500）',
          minimum: 1,
          maximum: 500
        },
        include_events: {
          type: 'boolean',
          description: '是否附带完整原始对话事件数组（默认 true）'
        }
      },
      required: ['share_id'],
      additionalProperties: false
    }
  },
  {
    name: 'acknowledge_shared_session',
    description:
      '确认已读取并吸收某个分享会话的上下文记忆，回传接力记忆摘要（memory_note）并可关联当前接力会话 ID，让上游同事和团队看到接力状态。',
    inputSchema: {
      type: 'object',
      properties: {
        share_id: {
          type: 'string',
          description: '分享 ID（例如 shr_xxxxxxxx）'
        },
        memory_note: {
          type: 'string',
          description: '本轮吸收后提炼的关键记忆摘要、确认的约束或下一步计划'
        },
        linked_session_id: {
          type: 'string',
          description: '可选：当前用于承接该任务的本地会话 ID'
        }
      },
      required: ['share_id'],
      additionalProperties: false
    }
  },
  {
    name: 'share_session',
    description:
      '将当前权限范围内的某个 AI 会话分享给同组织内的同事或部门，支持填写接力阶段、交接说明，以及基于已有分享（parent_share_id）继续向下游接力。',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: '要分享的会话 ID'
        },
        recipients: {
          type: 'array',
          items: { type: 'string' },
          description: '接收同事列表（支持姓名、用户名、邮箱、工号或用户 ID）'
        },
        departments: {
          type: 'array',
          items: { type: 'string' },
          description: '接收部门列表（支持部门名称、编码或部门 ID，会自动覆盖下级子部门）'
        },
        title: {
          type: 'string',
          description: '分享标题（可选，未填时自动从会话首轮提问或标题提取）'
        },
        stage: {
          type: 'string',
          enum: ['product', 'design', 'dev', 'qa', 'ops', 'general'],
          description: '接力阶段：product（产品规划）| design（设计出图）| dev（开发实现）| qa（测试验收）| ops（发布运维）| general（通用协作）'
        },
        handoff_note: {
          type: 'string',
          description: '交接说明（写明重点结论、设计稿/接口约束、下游需关注的事项）'
        },
        parent_share_id: {
          type: 'string',
          description: '可选：上游分享 ID，用于串联接力链（例如设计承接产品后继续分享给开发）'
        }
      },
      required: ['session_id'],
      additionalProperties: false
    }
  },
  {
    name: 'get_shared_artifact',
    description:
      '读取会话分享中随附的交付产物内容：文本/文档/代码类产物返回完整正文（支持 offset 分段读取），图片产物返回图像与下载信息，二进制大文件返回元数据与带鉴权的 download_url。',
    inputSchema: {
      type: 'object',
      properties: {
        share_id: {
          type: 'string',
          description: '分享 ID（例如 shr_xxxxxxxx）'
        },
        artifact_id: {
          type: 'string',
          description: '交付产物 ID（例如 art_xxxxxxxx），可在 get_shared_session 返回的 artifacts / chain_artifacts 或交接提示词中查看'
        },
        offset: {
          type: 'integer',
          description: '可选：文本内容读取起始字符偏移（默认 0）',
          minimum: 0
        },
        max_chars: {
          type: 'integer',
          description: '可选：单次读取最大字符数（默认 65536，范围 1000-200000）',
          minimum: 1000,
          maximum: 200000
        },
        include_image: {
          type: 'boolean',
          description: '可选：若产物为图片（≤ 4MB），是否在 MCP 结果中直接内联返回图像内容（默认 true）'
        }
      },
      required: ['share_id', 'artifact_id'],
      additionalProperties: false
    }
  },
  {
    name: 'global_search',
    description: '基于 SQLite FTS5 全局检索：同时跨团队知识库（Team Memory）、历史工作会话日志与可访问的协作接力返回高亮摘要结果。',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '检索关键词（支持中英文、文件名、报错信息等）'
        },
        types: {
          type: 'string',
          description: '可选：逗号分隔的检索范围，如 knowledge,events,shares（默认全部）'
        },
        project: {
          type: 'string',
          description: '可选：项目名或 project_key 过滤'
        },
        agent: {
          type: 'string',
          description: '可选：AI 工具过滤（claude-code | codex | antigravity | workbuddy | cursor）'
        },
        category: {
          type: 'string',
          description: '可选：知识分类过滤（decision | sop | troubleshooting | pattern | note）'
        },
        days: {
          type: 'integer',
          description: '可选：会话日志时间范围（默认 30 天，1-365）',
          minimum: 1,
          maximum: 365
        },
        limit: {
          type: 'integer',
          description: '可选：每类返回条数上限（默认 20，1-100）',
          minimum: 1,
          maximum: 100
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'search_team_knowledge',
    description: '检索团队知识库（Team Memory / ADR / 排查 SOP / 故障复盘 / 最佳实践），用于开工前吸收团队历史决策与踩坑经验。',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '搜索关键词'
        },
        project: {
          type: 'string',
          description: '可选：按项目名或 project_key 过滤'
        },
        category: {
          type: 'string',
          description: '可选：分类过滤（decision | sop | troubleshooting | pattern | note）'
        },
        tag: {
          type: 'string',
          description: '可选：按标签过滤'
        },
        limit: {
          type: 'integer',
          description: '可选：返回条数上限（默认 20，1-100）',
          minimum: 1,
          maximum: 100
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'save_knowledge_note',
    description: '将架构决策（ADR）、排查 SOP、故障复盘或经验笔记沉淀到团队知识库（Team Memory），支持关联来源会话或接力分享。',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: '知识标题（必填）'
        },
        content: {
          type: 'string',
          description: '正文内容（支持 Markdown）'
        },
        summary: {
          type: 'string',
          description: '可选：一句话摘要'
        },
        category: {
          type: 'string',
          description: '可选：decision | sop | troubleshooting | pattern | note（默认 note）'
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：标签列表'
        },
        project_key: {
          type: 'string',
          description: '可选：关联项目 project_key'
        },
        project_name: {
          type: 'string',
          description: '可选：关联项目名'
        },
        source_session_id: {
          type: 'string',
          description: '可选：来源会话 ID'
        },
        source_share_id: {
          type: 'string',
          description: '可选：来源接力分享 ID'
        },
        visibility: {
          type: 'string',
          description: '可选：enterprise（全企业可见）| department（仅本部门）| share（仅关联接力参与人，关联 source_share_id 时默认）| private（仅自己）'
        },
        is_pinned: {
          type: 'boolean',
          description: '可选：是否置顶'
        }
      },
      required: ['title'],
      additionalProperties: false
    }
  }
];

export const MCP_TOOLS_EN = [
  {
    name: 'get_team_overview',
    description:
      'Get an overview of team AI coding productivity, including total token usage, estimated cost, active projects/employees, daily trends, and agent/model breakdowns.',
    inputSchema: {
      type: 'object',
      properties: {
        days: {
          type: 'integer',
          description: 'Number of recent days to summarize (default 7, range 1-365)',
          minimum: 1,
          maximum: 365
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'list_projects',
    description: 'List projects with recent AI coding activity, including contributors, token usage, and latest progress summaries.',
    inputSchema: {
      type: 'object',
      properties: {
        days: {
          type: 'integer',
          description: 'Number of recent days to summarize (default 7, range 1-365)',
          minimum: 1,
          maximum: 365
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'get_project_progress',
    description:
      'Query detailed project progress by name or project_key (fuzzy match supported): phase summary, member contributions, touched files, and recent work timeline.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project name, project_key, or repository keyword, e.g. "order-center"'
        },
        days: {
          type: 'integer',
          description: 'Number of recent days to summarize (default 7, range 1-365)',
          minimum: 1,
          maximum: 365
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of timeline events to return (default 50, range 1-500)',
          minimum: 1,
          maximum: 500
        }
      },
      required: ['project'],
      additionalProperties: false
    }
  },
  {
    name: 'list_employees',
    description: 'List recently active employees, optionally filtered by department, with top agents, projects, token usage, and latest activity.',
    inputSchema: {
      type: 'object',
      properties: {
        days: {
          type: 'integer',
          description: 'Number of recent days to summarize (default 7, range 1-365)',
          minimum: 1,
          maximum: 365
        },
        department: {
          type: 'string',
          description: 'Optional department name filter, e.g. "Engineering" or "Product"'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'get_employee_activity',
    description:
      'Query an employee\'s recent projects, AI tools used, and detailed work logs by name, email, or employee ID (fuzzy match supported).',
    inputSchema: {
      type: 'object',
      properties: {
        employee: {
          type: 'string',
          description: 'Employee name, email, or ID, e.g. "Alice" or "emp-001"'
        },
        days: {
          type: 'integer',
          description: 'Number of recent days to summarize (default 7, range 1-365)',
          minimum: 1,
          maximum: 365
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of work logs to return (default 50, range 1-500)',
          minimum: 1,
          maximum: 500
        }
      },
      required: ['employee'],
      additionalProperties: false
    }
  },
  {
    name: 'get_token_usage',
    description: 'Aggregate token consumption and estimated cost grouped by day, employee, project, agent, or model.',
    inputSchema: {
      type: 'object',
      properties: {
        days: {
          type: 'integer',
          description: 'Number of recent days to summarize (default 7, range 1-365)',
          minimum: 1,
          maximum: 365
        },
        group_by: {
          type: 'string',
          enum: ['day', 'employee', 'project', 'agent', 'model'],
          description: 'Grouping dimension: day | employee | project | agent | model (default: day)'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'search_work_logs',
    description: 'Search work logs (prompts, reply summaries, work summaries, touched files) by keyword, project, employee, or agent.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Full-text fuzzy search keyword'
        },
        project: {
          type: 'string',
          description: 'Filter by project name or project_key'
        },
        employee: {
          type: 'string',
          description: 'Filter by employee name, email, or ID'
        },
        agent: {
          type: 'string',
          description: 'Filter by agent: claude-code | codex | antigravity | workbuddy | cursor'
        },
        days: {
          type: 'integer',
          description: 'Number of recent days to search (default 7, range 1-365)',
          minimum: 1,
          maximum: 365
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of records to return (default 50, range 1-500)',
          minimum: 1,
          maximum: 500
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'get_org_tree',
    description: 'Get the enterprise organization tree and member distribution within the caller\'s permission scope.',
    inputSchema: {
      type: 'object',
      properties: {
        enterprise_id: {
          type: 'string',
          description: 'Optional enterprise ID or slug (effective only for super_admin; other roles are scoped to their own enterprise)'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'list_shared_sessions',
    description:
      'List AI sessions shared with me (or sent by me) within the organization for cross-role handoffs (Product -> Design -> Dev -> QA).',
    inputSchema: {
      type: 'object',
      properties: {
        box: {
          type: 'string',
          enum: ['received', 'sent', 'all'],
          description: 'Mailbox filter: received (default) | sent | all'
        },
        stage: {
          type: 'string',
          enum: ['product', 'design', 'dev', 'qa', 'ops', 'general'],
          description: 'Optional handoff stage filter: product | design | dev | qa | ops | general'
        },
        query: {
          type: 'string',
          description: 'Fuzzy search by title, handoff note, project name, sender, or session_id'
        },
        unacknowledged_only: {
          type: 'boolean',
          description: 'Return only shares not yet acknowledged (default: false)'
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of shares to return (default 20, range 1-100)',
          minimum: 1,
          maximum: 100
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'get_shared_session',
    description:
      'Read the full context of a shared session: handoff notes, relay chain, deliverable artifacts (artifacts / chain_artifacts), structured memory brief (memory_brief), touched files, and full conversation turns.',
    inputSchema: {
      type: 'object',
      properties: {
        share_id: {
          type: 'string',
          description: 'Share ID (e.g. shr_xxxxxxxx), obtainable via list_shared_sessions'
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of conversation turns to return (default 200, range 1-500)',
          minimum: 1,
          maximum: 500
        },
        include_events: {
          type: 'boolean',
          description: 'Whether to include raw conversation turn events (default: true)'
        }
      },
      required: ['share_id'],
      additionalProperties: false
    }
  },
  {
    name: 'acknowledge_shared_session',
    description:
      'Acknowledge reading and absorbing a shared session, recording a handoff memory note (memory_note) and optional linked_session_id for upstream visibility.',
    inputSchema: {
      type: 'object',
      properties: {
        share_id: {
          type: 'string',
          description: 'Share ID (e.g. shr_xxxxxxxx)'
        },
        memory_note: {
          type: 'string',
          description: 'Key takeaways, confirmed constraints, or next steps absorbed from the handoff'
        },
        linked_session_id: {
          type: 'string',
          description: 'Optional local session ID continuing this task'
        }
      },
      required: ['share_id'],
      additionalProperties: false
    }
  },
  {
    name: 'share_session',
    description:
      'Share an accessible AI session with colleagues or departments in the same enterprise, specifying handoff stage, notes, and optional parent_share_id to extend a relay chain.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Session ID to share'
        },
        recipients: {
          type: 'array',
          items: { type: 'string' },
          description: 'Recipient colleagues (by name, username, email, employee ID, or user ID)'
        },
        departments: {
          type: 'array',
          items: { type: 'string' },
          description: 'Recipient departments (by name, code, or department ID; includes sub-departments)'
        },
        title: {
          type: 'string',
          description: 'Optional share title (auto-derived from first prompt or session title if omitted)'
        },
        stage: {
          type: 'string',
          enum: ['product', 'design', 'dev', 'qa', 'ops', 'general'],
          description: 'Handoff stage: product | design | dev | qa | ops | general'
        },
        handoff_note: {
          type: 'string',
          description: 'Handoff notes covering key decisions, API/design constraints, and downstream action items'
        },
        parent_share_id: {
          type: 'string',
          description: 'Optional upstream share ID to link this relay into an existing chain'
        }
      },
      required: ['session_id'],
      additionalProperties: false
    }
  },
  {
    name: 'get_shared_artifact',
    description:
      'Read an attached deliverable artifact from a shared session: returns full text for docs/code (with offset pagination), inline image for images, or metadata and authenticated download_url for large binaries.',
    inputSchema: {
      type: 'object',
      properties: {
        share_id: {
          type: 'string',
          description: 'Share ID (e.g. shr_xxxxxxxx)'
        },
        artifact_id: {
          type: 'string',
          description: 'Artifact ID (e.g. art_xxxxxxxx), listed in artifacts / chain_artifacts or handoff prompt'
        },
        offset: {
          type: 'integer',
          description: 'Optional starting character offset for text content (default: 0)',
          minimum: 0
        },
        max_chars: {
          type: 'integer',
          description: 'Optional max characters per read (default 65536, range 1000-200000)',
          minimum: 1000,
          maximum: 200000
        },
        include_image: {
          type: 'boolean',
          description: 'Optional: inline image content in MCP result if artifact is an image (<= 4MB, default: true)'
        }
      },
      required: ['share_id', 'artifact_id'],
      additionalProperties: false
    }
  },
  {
    name: 'global_search',
    description: 'SQLite FTS5 global search across Team Memory knowledge notes, historical work logs, and accessible shared relays with highlighted snippets.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query (supports English/CJK, filenames, errors, etc.)'
        },
        types: {
          type: 'string',
          description: 'Optional comma-separated scopes: knowledge,events,shares (default: all)'
        },
        project: {
          type: 'string',
          description: 'Optional project name or project_key filter'
        },
        agent: {
          type: 'string',
          description: 'Optional AI tool filter (claude-code | codex | antigravity | workbuddy | cursor)'
        },
        category: {
          type: 'string',
          description: 'Optional knowledge category filter (decision | sop | troubleshooting | pattern | note)'
        },
        days: {
          type: 'integer',
          description: 'Optional lookback days for work logs (default 30, range 1-365)',
          minimum: 1,
          maximum: 365
        },
        limit: {
          type: 'integer',
          description: 'Optional max results per bucket (default 20, range 1-100)',
          minimum: 1,
          maximum: 100
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'search_team_knowledge',
    description: 'Search Team Memory (ADRs, troubleshooting SOPs, postmortems, patterns, notes) to recall team decisions and lessons learned before starting work.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search keyword(s)'
        },
        project: {
          type: 'string',
          description: 'Optional project name or project_key filter'
        },
        category: {
          type: 'string',
          description: 'Optional category filter (decision | sop | troubleshooting | pattern | note)'
        },
        tag: {
          type: 'string',
          description: 'Optional tag filter'
        },
        limit: {
          type: 'integer',
          description: 'Optional max results (default 20, range 1-100)',
          minimum: 1,
          maximum: 100
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'save_knowledge_note',
    description: 'Save an ADR, troubleshooting SOP, postmortem, pattern, or note into Team Memory, optionally linked to a source session or shared relay.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Note title (required)'
        },
        content: {
          type: 'string',
          description: 'Body content (Markdown supported)'
        },
        summary: {
          type: 'string',
          description: 'Optional one-line summary'
        },
        category: {
          type: 'string',
          description: 'Optional: decision | sop | troubleshooting | pattern | note (default: note)'
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of tags'
        },
        project_key: {
          type: 'string',
          description: 'Optional associated project_key'
        },
        project_name: {
          type: 'string',
          description: 'Optional associated project name'
        },
        source_session_id: {
          type: 'string',
          description: 'Optional source session ID'
        },
        source_share_id: {
          type: 'string',
          description: 'Optional source relay share ID'
        },
        visibility: {
          type: 'string',
          description: 'Optional: enterprise | department | share (default when source_share_id is set) | private'
        },
        is_pinned: {
          type: 'boolean',
          description: 'Optional: pin this note to the top'
        }
      },
      required: ['title'],
      additionalProperties: false
    }
  }
];

export function getMcpTools(lang = getCurrentLang()) {
  return lang === 'en' ? MCP_TOOLS_EN : MCP_TOOLS;
}

function jsonRpcError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) {
    err.data = data;
  }
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: err
  };
}

function jsonRpcResult(id, result) {
  return {
    jsonrpc: '2.0',
    id,
    result
  };
}

function toolTextResponse(data, isError = false) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  const res = {
    content: [{ type: 'text', text }],
    isError
  };
  if (!isError && data && typeof data === 'object') {
    res.structuredContent = data;
  }
  return res;
}

function hydrateMcpShareUrls(data, baseUrl) {
  const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
  if (!cleanBase || !data || typeof data !== 'object') {
    return data;
  }
  const mcpUrl = `${cleanBase}/mcp`;
  const patchPrompt = (text) =>
    text
      .replaceAll('<AgentFlow 服务地址>/mcp', mcpUrl)
      .replaceAll('<AgentFlow 服务地址>', cleanBase)
      .replaceAll('<AgentFlow Server URL>/mcp', mcpUrl)
      .replaceAll('<AgentFlow Server URL>', cleanBase)
      .replaceAll('<AgentReporter 服务地址>/mcp', mcpUrl)
      .replaceAll('<AgentReporter 服务地址>', cleanBase);
  const patchArtifact = (art) => {
    if (art && typeof art === 'object' && art.download_path && !art.download_url) {
      art.download_url = `${cleanBase}${art.download_path}`;
    }
  };
  const patchArtifactList = (list) => {
    if (Array.isArray(list)) list.forEach(patchArtifact);
  };
  const patchShare = (share) => {
    if (!share || typeof share !== 'object') return;
    if (typeof share.mcp_prompt === 'string') {
      share.mcp_prompt = patchPrompt(share.mcp_prompt);
    }
    patchArtifactList(share.artifacts);
  };
  if (Array.isArray(data.shares)) {
    data.shares.forEach(patchShare);
  }
  if (data.share) {
    patchShare(data.share);
  }
  if (Array.isArray(data.relay_chain)) {
    data.relay_chain.forEach((step) => patchArtifactList(step?.artifacts));
  }
  patchArtifact(data.artifact);
  patchArtifactList(data.artifacts);
  patchArtifactList(data.chain_artifacts);
  if (typeof data.mcp_prompt === 'string') {
    data.mcp_prompt = patchPrompt(data.mcp_prompt);
  }
  return data;
}

/**
 * Create a JSON-RPC 2.0 MCP server handler bound to a query service (local DB or remote API).
 */
export function createMcpHandler(service) {
  async function executeTool(name, args = {}, context = {}) {
    const scope = context?.scope;
    switch (name) {
      case 'get_team_overview': {
        const data = await service.getDashboardOverview({ days: args.days, scope });
        return toolTextResponse(data);
      }
      case 'list_projects': {
        const data = await service.listProjects({ days: args.days, scope });
        return toolTextResponse(data);
      }
      case 'get_project_progress': {
        const project = String(args.project ?? '').trim();
        if (!project) {
          return toolTextResponse(tr('参数 project 不能为空', 'Parameter project cannot be empty'), true);
        }
        const data = await service.getProjectTimeline(project, {
          days: args.days,
          limit: args.limit,
          scope
        });
        if (!data) {
          const d = args.days ?? 7;
          return toolTextResponse(
            tr(
              `在最近 ${d} 天内未找到匹配项目: ${project}`,
              `No matching project found in the last ${d} days: ${project}`
            ),
            true
          );
        }
        return toolTextResponse(data);
      }
      case 'list_employees': {
        const data = await service.listEmployees({
          days: args.days,
          department: args.department,
          scope
        });
        return toolTextResponse(data);
      }
      case 'get_employee_activity': {
        const employee = String(args.employee ?? '').trim();
        if (!employee) {
          return toolTextResponse(tr('参数 employee 不能为空', 'Parameter employee cannot be empty'), true);
        }
        const data = await service.getEmployeeActivity(employee, {
          days: args.days,
          limit: args.limit,
          scope
        });
        if (!data) {
          const d = args.days ?? 7;
          return toolTextResponse(
            tr(
              `在最近 ${d} 天内未找到匹配员工: ${employee}`,
              `No matching employee found in the last ${d} days: ${employee}`
            ),
            true
          );
        }
        return toolTextResponse(data);
      }
      case 'get_token_usage': {
        const data = await service.getTokenUsage({
          days: args.days,
          group_by: args.group_by,
          scope
        });
        return toolTextResponse(data);
      }
      case 'search_work_logs': {
        const data = await service.searchEvents({
          q: args.query ?? '',
          project: args.project ?? '',
          employee: args.employee ?? '',
          agent: args.agent ?? '',
          days: args.days,
          limit: args.limit,
          scope
        });
        return toolTextResponse(data);
      }
      case 'get_org_tree': {
        const data = await service.getOrgTree({
          enterpriseId: args.enterprise_id ?? '',
          user: context?.user
        });
        return toolTextResponse(data);
      }
      case 'list_shared_sessions': {
        const data = await service.listSharedSessions(
          {
            box: args.box || 'received',
            stage: args.stage || '',
            q: args.query ?? '',
            unacknowledged_only: Boolean(args.unacknowledged_only),
            limit: args.limit ?? 20
          },
          { user: context?.user }
        );
        return toolTextResponse(hydrateMcpShareUrls(data, context?.baseUrl));
      }
      case 'get_shared_session': {
        const shareId = String(args.share_id ?? '').trim();
        if (!shareId) {
          return toolTextResponse(tr('参数 share_id 不能为空', 'Parameter share_id cannot be empty'), true);
        }
        try {
          const data = await service.getSharedSession(
            shareId,
            {
              limit: args.limit ?? 200,
              include_events: args.include_events !== false,
              record_view: true
            },
            { user: context?.user }
          );
          return toolTextResponse(hydrateMcpShareUrls(data, context?.baseUrl));
        } catch (err) {
          if (err?.statusCode && err.statusCode < 500) {
            return toolTextResponse(err.message, true);
          }
          throw err;
        }
      }
      case 'acknowledge_shared_session': {
        const shareId = String(args.share_id ?? '').trim();
        if (!shareId) {
          return toolTextResponse(tr('参数 share_id 不能为空', 'Parameter share_id cannot be empty'), true);
        }
        try {
          const data = await service.acknowledgeSharedSession(
            shareId,
            {
              memory_note: args.memory_note ?? '',
              linked_session_id: args.linked_session_id ?? ''
            },
            { user: context?.user }
          );
          return toolTextResponse(data);
        } catch (err) {
          if (err?.statusCode && err.statusCode < 500) {
            return toolTextResponse(err.message, true);
          }
          throw err;
        }
      }
      case 'share_session': {
        const sessionId = String(args.session_id ?? '').trim();
        if (!sessionId) {
          return toolTextResponse(tr('参数 session_id 不能为空', 'Parameter session_id cannot be empty'), true);
        }
        try {
          const data = await service.createSessionShare(
            {
              session_id: sessionId,
              title: args.title ?? '',
              stage: args.stage ?? 'general',
              handoff_note: args.handoff_note ?? '',
              parent_share_id: args.parent_share_id ?? null,
              recipients: Array.isArray(args.recipients) ? args.recipients : [],
              departments: Array.isArray(args.departments) ? args.departments : []
            },
            { user: context?.user, scope: context?.scope }
          );
          if (data && typeof data === 'object' && context?.baseUrl) {
            hydrateMcpShareUrls({ share: data }, context.baseUrl);
          }
          return toolTextResponse(data);
        } catch (err) {
          if (err?.statusCode && err.statusCode < 500) {
            return toolTextResponse(err.message, true);
          }
          throw err;
        }
      }
      case 'get_shared_artifact': {
        const shareId = String(args.share_id ?? '').trim();
        const artifactId = String(args.artifact_id ?? '').trim();
        if (!shareId || !artifactId) {
          return toolTextResponse(
            tr('参数 share_id 和 artifact_id 不能为空', 'Parameters share_id and artifact_id cannot be empty'),
            true
          );
        }
        try {
          const raw = await service.getShareArtifactContent(
            shareId,
            artifactId,
            {
              offset: args.offset,
              max_chars: args.max_chars,
              include_image: args.include_image !== false
            },
            { user: context?.user }
          );
          const data = hydrateMcpShareUrls(raw, context?.baseUrl);
          if (data && data.image_base64 && data.image_mime_type) {
            const { image_base64, image_mime_type, ...textMeta } = data;
            const res = toolTextResponse(textMeta);
            res.content.push({
              type: 'image',
              data: image_base64,
              mimeType: image_mime_type
            });
            return res;
          }
          return toolTextResponse(data);
        } catch (err) {
          if (err?.statusCode && err.statusCode < 500) {
            return toolTextResponse(err.message, true);
          }
          throw err;
        }
      }
      case 'global_search': {
        const data = await service.globalSearch({
          q: args.query ?? '',
          types: args.types ?? 'events,knowledge,shares',
          project: args.project ?? '',
          agent: args.agent ?? '',
          category: args.category ?? '',
          days: args.days ?? 30,
          limit: args.limit ?? 20,
          scope,
          user: context?.user
        });
        return toolTextResponse(data);
      }
      case 'search_team_knowledge': {
        const data = await service.listKnowledgeNotes({
          q: args.query ?? '',
          project: args.project ?? '',
          category: args.category ?? '',
          tag: args.tag ?? '',
          status: 'active',
          limit: args.limit ?? 20,
          user: context?.user,
          scope
        });
        return toolTextResponse(data);
      }
      case 'save_knowledge_note': {
        const title = String(args.title ?? '').trim();
        if (!title) {
          return toolTextResponse(tr('参数 title 不能为空', 'Parameter title cannot be empty'), true);
        }
        try {
          const data = await service.createKnowledgeNote(
            {
              title,
              content: args.content ?? '',
              summary: args.summary ?? '',
              category: args.category ?? 'note',
              tags: Array.isArray(args.tags) ? args.tags : [],
              project_key: args.project_key ?? '',
              project_name: args.project_name ?? '',
              source_session_id: args.source_session_id ?? '',
              source_share_id: args.source_share_id ?? '',
              visibility: args.visibility ?? 'enterprise',
              is_pinned: Boolean(args.is_pinned)
            },
            { user: context?.user, scope }
          );
          return toolTextResponse(data);
        } catch (err) {
          if (err?.statusCode && err.statusCode < 500) {
            return toolTextResponse(err.message, true);
          }
          throw err;
        }
      }
      default:
        return null;
    }
  }

  async function handleSingleMessage(msg, context = {}) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return jsonRpcError(null, -32600, 'Invalid Request');
    }

    const { jsonrpc, id, method, params } = msg;
    if (jsonrpc !== '2.0' || typeof method !== 'string' || !method) {
      return jsonRpcError(id ?? null, -32600, 'Invalid Request');
    }

    const isNotification = id === undefined || id === null;

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return null;
    }

    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION;
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false }
        },
        serverInfo: {
          name: 'agent-flow-mcp',
          version: VERSION
        }
      });
    }

    if (method === 'ping') {
      return isNotification ? null : jsonRpcResult(id, {});
    }

    if (method === 'tools/list') {
      return jsonRpcResult(id, { tools: getMcpTools() });
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      if (typeof toolName !== 'string' || !toolName) {
        return jsonRpcError(id, -32602, 'Invalid params: missing tool name');
      }
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      try {
        const result = await executeTool(toolName, args, context);
        if (!result) {
          return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
        }
        return jsonRpcResult(id, result);
      } catch (err) {
        return jsonRpcError(id, -32603, err?.message || 'Internal tool error');
      }
    }

    if (isNotification) {
      return null;
    }
    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  /**
   * Handle a single JSON-RPC object or batch array. Returns null when no response is required.
   */
  async function handlePayload(payload, context = {}) {
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        return jsonRpcError(null, -32600, 'Invalid Request');
      }
      const responses = [];
      for (const item of payload) {
        const res = await handleSingleMessage(item, context);
        if (res !== null) {
          responses.push(res);
        }
      }
      return responses.length > 0 ? responses : null;
    }
    return handleSingleMessage(payload, context);
  }

  return {
    handlePayload
  };
}
