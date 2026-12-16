package assistant

import (
	"strings"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/i18n"
	"modelreporter/agent-flow/internal/remote"
)

// NormalizeRole normalizes server RBAC roles to super_admin | org_admin | dept_admin | employee.
func NormalizeRole(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "admin", "super_admin":
		return "super_admin"
	case "org_admin", "dept_admin", "employee":
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		return "employee"
	}
}

// RoleContextFromAuth constructs a RoleContext from /api/auth/me and local config fallback.
func RoleContextFromAuth(authMe *remote.AuthMeResponse, cfg config.Config) RoleContext {
	rc := RoleContext{
		Role:           "employee",
		IsAdmin:        false,
		EmployeeID:     strings.TrimSpace(cfg.Employee.ID),
		EmployeeName:   strings.TrimSpace(cfg.Employee.Name),
		EmployeeEmail:  strings.TrimSpace(cfg.Employee.Email),
		DepartmentName: strings.TrimSpace(cfg.Employee.Department),
		EnterpriseName: strings.TrimSpace(cfg.Org),
	}

	if authMe != nil && authMe.User != nil {
		u := authMe.User
		rc.Role = NormalizeRole(u.Role)
		rc.IsAdmin = rc.Role != "employee"
		if strings.TrimSpace(u.EmployeeID) != "" {
			rc.EmployeeID = strings.TrimSpace(u.EmployeeID)
		}
		if strings.TrimSpace(u.DisplayName) != "" {
			rc.EmployeeName = strings.TrimSpace(u.DisplayName)
		} else if strings.TrimSpace(u.Username) != "" && rc.EmployeeName == "" {
			rc.EmployeeName = strings.TrimSpace(u.Username)
		}
		if strings.TrimSpace(u.Email) != "" {
			rc.EmployeeEmail = strings.TrimSpace(u.Email)
		}
		if strings.TrimSpace(u.DepartmentName) != "" {
			rc.DepartmentName = strings.TrimSpace(u.DepartmentName)
		}
		if strings.TrimSpace(u.EnterpriseName) != "" {
			rc.EnterpriseName = strings.TrimSpace(u.EnterpriseName)
		} else if strings.TrimSpace(u.EnterpriseSlug) != "" {
			rc.EnterpriseName = strings.TrimSpace(u.EnterpriseSlug)
		}
	}

	entLabel := rc.EnterpriseName
	if entLabel == "" {
		entLabel = i18n.Pick("所属企业", "Enterprise")
	}
	switch rc.Role {
	case "super_admin":
		rc.ScopeLabel = i18n.Pick("全平台 · 全部企业", "All Platforms · All Enterprises")
	case "org_admin":
		rc.ScopeLabel = entLabel + i18n.Pick(" · 全部门与成员", " · All Departments & Members")
	case "dept_admin":
		dept := rc.DepartmentName
		if dept == "" {
			dept = i18n.Pick("指定部门", "Department")
		}
		rc.ScopeLabel = i18n.Pickf("%s · 仅%s及下级部门", "%s · %s & Sub-departments Only", entLabel, dept)
	default:
		rc.ScopeLabel = entLabel + i18n.Pick(" · 仅个人数据", " · Personal Data Only")
	}
	return rc
}

// BuiltinTemplates returns role-aware preset prompt templates for the chat workbench.
func BuiltinTemplates(rc RoleContext) []PromptTemplate {
	items := []PromptTemplate{
		{
			ID:          "builtin-daily-personal",
			Name:        i18n.Pick("生成我的今日日报", "Generate Today's Daily Report"),
			Description: i18n.Pick("通过 AgentFlow MCP 查询个人今日工作日志并整理为结构化日报", "Query today's personal work logs via AgentFlow MCP and format into a structured daily report"),
			Category:    "daily",
			Builtin:     true,
			Prompt: i18n.Pick(
				"请通过 AgentFlow MCP 查询我今天的工作动态与会话记录（days=1），按「今日完成事项、关键产出与涉及项目、遇到的问题与明日计划」输出一份精炼清晰的 Markdown 今日工作日报。",
				"Please query my work activity and sessions for today (days=1) using AgentFlow MCP and generate a concise, well-structured Markdown daily report covering: Completed Today, Key Deliverables & Projects, and Blockers / Tomorrow's Plan.",
			),
		},
		{
			ID:          "builtin-weekly-personal",
			Name:        i18n.Pick("生成我的本周周报", "Generate Weekly Report"),
			Description: i18n.Pick("汇总近 7 天个人开发任务、项目贡献与下周计划", "Summarize personal development tasks, project contributions, and next-week plans over the past 7 days"),
			Category:    "weekly",
			Builtin:     true,
			Prompt: i18n.Pick(
				"请通过 AgentFlow MCP 查询我近 7 天的工作记录与参与项目（days=7），汇总本周主要成果、交付细节、耗时/Token 分布及下周工作计划，输出为结构化 Markdown 周报。",
				"Please query my work logs and active projects over the past 7 days (days=7) using AgentFlow MCP, and output a structured Markdown weekly report summarizing key achievements, deliverables, time/token breakdown, and next week's plan.",
			),
		},
	}

	if rc.IsAdmin {
		items = append(items,
			PromptTemplate{
				ID:          "builtin-daily-admin",
				Name:        i18n.Pick("今日日/周报（个人 + 团队整体）", "Today's Report (Personal + Team Overview)"),
				Description: i18n.Pick("管理员专属：同时汇总个人进展与可见范围内的部门/团队今日整体动态", "Admin only: summarize both personal progress and visible department/team activity today"),
				Category:    "daily",
				AdminOnly:   true,
				Builtin:     true,
				Prompt:      DefaultReportPrompt("daily", rc),
			},
			PromptTemplate{
				ID:          "builtin-weekly-admin",
				Name:        i18n.Pick("本周周报（个人 + 团队整体）", "Weekly Report (Personal + Team Overview)"),
				Description: i18n.Pick("管理员专属：汇总个人与可见范围内全部项目、成员动态与成本分布", "Admin only: summarize personal and visible team projects, member activity, and cost breakdown"),
				Category:    "weekly",
				AdminOnly:   true,
				Builtin:     true,
				Prompt:      DefaultReportPrompt("weekly", rc),
			},
			PromptTemplate{
				ID:          "builtin-dept-progress",
				Name:        i18n.Pick("查询部门/团队今日进展", "Check Team / Department Progress"),
				Description: i18n.Pick("调用 MCP 检索可见范围内的活跃项目、成员动态与风险阻塞", "Use MCP to query active projects, member activity, and risks within your visible scope"),
				Category:    "query",
				AdminOnly:   true,
				Builtin:     true,
				Prompt: i18n.Pickf(
					"请通过 AgentFlow MCP（get_team_overview、list_projects、list_employees、search_work_logs）查询当前可见范围（%s）最近 1~3 天的整体研发进展，列出各项目推进状态、活跃成员贡献以及需要关注的阻塞项。",
					"Please use AgentFlow MCP (`get_team_overview`, `list_projects`, `list_employees`, `search_work_logs`) to inspect overall engineering progress across your visible scope (%s) over the past 1-3 days, listing project status, active contributors, and blockers.",
					rc.ScopeLabel,
				),
			},
		)
	}

	items = append(items,
		PromptTemplate{
			ID:          "builtin-project-progress",
			Name:        i18n.Pick("梳理近期项目进展", "Summarize Recent Project Progress"),
			Description: i18n.Pick("列出活跃项目清单并总结各项目的阶段性成果", "List active projects and summarize recent milestones"),
			Category:    "query",
			Builtin:     true,
			Prompt: i18n.Pick(
				"请通过 AgentFlow MCP 的 list_projects 和 get_project_progress 查询最近 7 天活跃项目的推进情况，帮我梳理每个项目的阶段进展、关键修改文件与下一步建议。",
				"Please use AgentFlow MCP `list_projects` and `get_project_progress` to inspect active projects over the past 7 days and summarize milestone progress, key changed files, and next steps for each project.",
			),
		},
		PromptTemplate{
			ID:          "builtin-shared-inbox",
			Name:        i18n.Pick("整理待处理协作接力", "Organize Pending Team Relays"),
			Description: i18n.Pick("查看同事分享给我的会话与交接上下文", "Inspect sessions and handoff context shared by teammates"),
			Category:    "share",
			Builtin:     true,
			Prompt: i18n.Pick(
				"请通过 AgentFlow MCP 的 list_shared_sessions（box=received）查看我收到的协作分享，优先列出尚未确认（unacknowledged_only）的接力会话并总结交接重点。",
				"Please use AgentFlow MCP `list_shared_sessions` (`box=received`) to check sessions shared with me, prioritizing unacknowledged (`unacknowledged_only`) relay sessions and summarizing handoff highlights.",
			),
		},
	)

	return items
}

// DefaultReportPrompt returns the built-in fixed prompt for daily or weekly scheduled reports.
func DefaultReportPrompt(kind string, rc RoleContext) string {
	isWeekly := strings.EqualFold(strings.TrimSpace(kind), "weekly")
	periodLabel := i18n.Pick("今日（days=1）", "today (days=1)")
	reportWord := i18n.Pick("日报", "daily report")
	nextWord := i18n.Pick("明日计划", "tomorrow's plan")
	if isWeekly {
		periodLabel = i18n.Pick("本周（days=7）", "this week (days=7)")
		reportWord = i18n.Pick("周报", "weekly report")
		nextWord = i18n.Pick("下周计划", "next week's plan")
	}

	empHint := rc.EmployeeName
	if rc.EmployeeID != "" {
		if empHint != "" {
			empHint += " / " + rc.EmployeeID
		} else {
			empHint = rc.EmployeeID
		}
	}
	if empHint == "" {
		empHint = i18n.Pick("当前登录员工", "the current user")
	}

	if rc.IsAdmin {
		return i18n.Pickf(
			"请通过 AgentFlow MCP 工具查询%s的工作数据，生成一份合并版 Markdown %s，严格包含以下两个一级结构章节：\n"+
				"## 一、个人工作进展\n"+
				"请查询员工「%s」的个人工作动态（get_employee_activity / search_work_logs），总结个人已完成事项、涉及项目与关键产出、遇到的问题与%s。\n\n"+
				"## 二、团队/部门整体进展（%s）\n"+
				"请调用 get_team_overview、list_projects、list_employees、get_token_usage 及 search_work_logs 统计当前管理员可见范围内的整体情况，包含：\n"+
				"1. 整体概览（活跃成员数、活跃项目数、会话与 Token/费用概况）\n"+
				"2. 重点项目推进摘要与关键产出\n"+
				"3. 成员工作动态亮点与协同情况\n"+
				"4. 风险、卡点与%s重点",
			"Please query work data for %s using AgentFlow MCP tools and generate a combined Markdown %s strictly following these two sections:\n"+
				"## I. Personal Work Progress\n"+
				"Query employee \"%s\" personal work activity (`get_employee_activity` / `search_work_logs`), summarizing completed items, involved projects and key deliverables, issues encountered, and %s.\n\n"+
				"## II. Team / Department Overview (%s)\n"+
				"Call `get_team_overview`, `list_projects`, `list_employees`, `get_token_usage`, and `search_work_logs` to summarize activity within your admin scope, including:\n"+
				"1. Overall Summary (active members, active projects, sessions, and token/cost overview)\n"+
				"2. Key Project Progress & Deliverables\n"+
				"3. Member Highlights & Collaboration\n"+
				"4. Risks, Blockers & Focus for %s",
			periodLabel, reportWord, empHint, nextWord, rc.ScopeLabel, nextWord,
		)
	}

	return i18n.Pickf(
		"请通过 AgentFlow MCP 工具（get_employee_activity、search_work_logs、list_projects）查询员工「%s」在%s的工作动态，生成一份结构清晰、精炼专业的 Markdown %s，包含：\n"+
			"1. 核心工作成果（按项目分组说明完成内容与关键修改）\n"+
			"2. 协作与接力情况（如有分享/承接任务可简要提及）\n"+
			"3. 遇到的问题与风险\n"+
			"4. %s",
		"Please query work activity for employee \"%s\" for %s via AgentFlow MCP (`get_employee_activity`, `search_work_logs`, `list_projects`) and generate a clear, concise Markdown %s containing:\n"+
			"1. Key Deliverables (grouped by project with key modifications)\n"+
			"2. Collaboration & Team Relays (if any shared/received tasks)\n"+
			"3. Blockers & Risks\n"+
			"4. %s",
		empHint, periodLabel, reportWord, nextWord,
	)
}

// BuildReportPrompt interpolates placeholders and adds runtime date/role/MCP context for report runs.
func BuildReportPrompt(kind, customPrompt string, rc RoleContext, now time.Time) string {
	localNow := now.In(time.Local)
	dateStr := localNow.Format("2006-01-02")
	weekRange := isoWeekRange(localNow)
	isWeekly := strings.EqualFold(strings.TrimSpace(kind), "weekly")
	period := dateStr
	daysHint := "1"
	if isWeekly {
		period = weekRange
		daysHint = "7"
	}

	body := strings.TrimSpace(customPrompt)
	if body == "" {
		body = DefaultReportPrompt(kind, rc)
	}

	replacer := strings.NewReplacer(
		"{{date}}", dateStr,
		"{{week_range}}", weekRange,
		"{{period}}", period,
		"{{employee_name}}", fallbackStr(rc.EmployeeName, i18n.Pick("当前员工", "Current Employee")),
		"{{employee_id}}", fallbackStr(rc.EmployeeID, "-"),
		"{{department}}", fallbackStr(rc.DepartmentName, "-"),
		"{{enterprise}}", fallbackStr(rc.EnterpriseName, "-"),
		"{{scope_label}}", fallbackStr(rc.ScopeLabel, "-"),
	)
	body = replacer.Replace(body)

	var sb strings.Builder
	sb.WriteString(i18n.Pick("【任务上下文】\n", "[Task Context]\n"))
	sb.WriteString(i18n.Pick("- 当前日期: ", "- Current Date: ") + dateStr + "\n")
	if isWeekly {
		sb.WriteString(i18n.Pick("- 本周周期: ", "- Week Range: ") + weekRange + "\n")
	}
	sb.WriteString(i18n.Pick("- 统计建议窗口: days=", "- Suggested Window: days=") + daysHint + "\n")
	if rc.EmployeeName != "" || rc.EmployeeID != "" {
		sb.WriteString(i18n.Pickf("- 当前用户: %s (%s)\n", "- Current User: %s (%s)\n", fallbackStr(rc.EmployeeName, i18n.Pick("未命名", "Unnamed")), fallbackStr(rc.EmployeeID, "-")))
	}
	sb.WriteString(i18n.Pickf("- 权限角色: %s（数据可见范围：%s）\n", "- Role: %s (Visible Scope: %s)\n", rc.Role, rc.ScopeLabel))
	sb.WriteString(i18n.Pick(
		"- 请务必先调用 `agentflow` MCP 工具获取真实工作记录，再基于查询结果输出干净的 Markdown 报告正文（不要伪造未查到的数据；若某部分暂无记录请如实说明）。\n",
		"- Always query real work logs via `agentflow` MCP tools first, and generate clean Markdown based strictly on retrieved data (do not fabricate missing records; state explicitly if a section has no data).\n",
	))
	if rc.IsAdmin {
		sb.WriteString(i18n.Pick(
			"- 当前账号具备管理员视角，请确保报告中同时包含「个人工作进展」与「可见范围整体进展」两部分内容。\n",
			"- Current account has admin permissions; ensure the report covers both Personal Work Progress and Team / Department Overview within your visible scope.\n",
		))
	}
	sb.WriteString(i18n.Pick("\n【用户指令】\n", "\n[User Instructions]\n"))
	sb.WriteString(body)
	return sb.String()
}

// BuildChatSystemPreamble prepends lightweight AgentFlow MCP & permission context on the first turn of a chat.
func BuildChatSystemPreamble(rc RoleContext, mode PermissionMode, mcpCfg MCPConfig) string {
	var sb strings.Builder
	sb.WriteString(i18n.Pick("你是 AgentFlow 桌面客户端内置的 AI 协作助手。\n", "You are the built-in AI collaboration assistant in AgentFlow Desktop.\n"))
	if mcpCfg.Configured {
		sb.WriteString(i18n.Pick(
			"已内置连接 AgentFlow MCP 服务（`agentflow`），当用户询问工作进展、项目状态、团队动态、Token 消耗、日/周报或协作分享时，请优先调用 AgentFlow MCP 工具查询实时数据，不要编造结果。\n",
			"AgentFlow MCP (`agentflow`) is connected. When asked about work progress, project status, team updates, token usage, daily/weekly reports, or shared relays, call AgentFlow MCP tools first for live data instead of guessing.\n",
		))
	}
	sb.WriteString(i18n.Pickf(
		"当前登录用户：%s（工号：%s，角色：%s，可见范围：%s）。\n",
		"Signed-in user: %s (Employee ID: %s, Role: %s, Scope: %s).\n",
		fallbackStr(rc.EmployeeName, i18n.Pick("当前用户", "Current User")),
		fallbackStr(rc.EmployeeID, "-"),
		rc.Role,
		rc.ScopeLabel,
	))
	if mode == ModeReadOnly {
		sb.WriteString(i18n.Pick(
			"当前处于【只读 + MCP 查询模式】：请勿修改本地文件或执行变更命令，仅进行只读分析与回答。\n",
			"Current mode is [Read-Only + MCP Query Mode]: do not modify local files or run mutating commands; perform read-only analysis only.\n",
		))
	}
	return sb.String()
}

func isoWeekRange(localNow time.Time) string {
	offsetFromMon := (int(localNow.Weekday()) + 6) % 7
	monday := time.Date(localNow.Year(), localNow.Month(), localNow.Day()-offsetFromMon, 0, 0, 0, 0, localNow.Location())
	sunday := monday.AddDate(0, 0, 6)
	return monday.Format("2006-01-02") + " ~ " + sunday.Format("2006-01-02")
}

func fallbackStr(v, def string) string {
	if strings.TrimSpace(v) == "" {
		return def
	}
	return strings.TrimSpace(v)
}
