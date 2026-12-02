import { VERSION } from './config.js';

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
  }
];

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
          return toolTextResponse('参数 project 不能为空', true);
        }
        const data = await service.getProjectTimeline(project, {
          days: args.days,
          limit: args.limit,
          scope
        });
        if (!data) {
          return toolTextResponse(`在最近 ${args.days ?? 7} 天内未找到匹配项目: ${project}`, true);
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
          return toolTextResponse('参数 employee 不能为空', true);
        }
        const data = await service.getEmployeeActivity(employee, {
          days: args.days,
          limit: args.limit,
          scope
        });
        if (!data) {
          return toolTextResponse(`在最近 ${args.days ?? 7} 天内未找到匹配员工: ${employee}`, true);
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
          name: 'model-reporter-mcp',
          version: VERSION
        }
      });
    }

    if (method === 'ping') {
      return isNotification ? null : jsonRpcResult(id, {});
    }

    if (method === 'tools/list') {
      return jsonRpcResult(id, { tools: MCP_TOOLS });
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
