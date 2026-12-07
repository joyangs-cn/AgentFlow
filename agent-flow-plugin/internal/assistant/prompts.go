package assistant

import (
	"fmt"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/config"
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
		entLabel = "所属企业"
	}
	switch rc.Role {
	case "super_admin":
		rc.ScopeLabel = "全平台 · 全部企业"
	case "org_admin":
		rc.ScopeLabel = entLabel + " · 全部门与成员"
	case "dept_admin":
		dept := rc.DepartmentName
		if dept == "" {
			dept = "指定部门"
		}
		rc.ScopeLabel = fmt.Sprintf("%s · 仅%s及下级部门", entLabel, dept)
	default:
		rc.ScopeLabel = entLabel + " · 仅个人数据"
	}
	return rc
}

// BuiltinTemplates returns role-aware preset prompt templates for the chat workbench.
func BuiltinTemplates(rc RoleContext) []PromptTemplate {
	items := []PromptTemplate{
		{
			ID:          "builtin-daily-personal",
			Name:        "生成我的今日日报",
			Description: "通过 AgentFlow MCP 查询个人今日工作日志并整理为结构化日报",
			Category:    "daily",
			Builtin:     true,
			Prompt:      "请通过 AgentFlow MCP 查询我今天的工作动态与会话记录（days=1），按「今日完成事项、关键产出与涉及项目、遇到的问题与明日计划」输出一份精炼清晰的 Markdown 今日工作日报。",
		},
		{
			ID:          "builtin-weekly-personal",
			Name:        "生成我的本周周报",
			Description: "汇总近 7 天个人开发任务、项目贡献与下周计划",
			Category:    "weekly",
			Builtin:     true,
			Prompt:      "请通过 AgentFlow MCP 查询我近 7 天的工作记录与参与项目（days=7），汇总本周主要成果、交付细节、耗时/Token 分布及下周工作计划，输出为结构化 Markdown 周报。",
		},
	}

	if rc.IsAdmin {
		items = append(items,
			PromptTemplate{
				ID:          "builtin-daily-admin",
				Name:        "今日日/周报（个人 + 团队整体）",
				Description: "管理员专属：同时汇总个人进展与可见范围内的部门/团队今日整体动态",
				Category:    "daily",
				AdminOnly:   true,
				Builtin:     true,
				Prompt:      DefaultReportPrompt("daily", rc),
			},
			PromptTemplate{
				ID:          "builtin-weekly-admin",
				Name:        "本周周报（个人 + 团队整体）",
				Description: "管理员专属：汇总个人与可见范围内全部项目、成员动态与成本分布",
				Category:    "weekly",
				AdminOnly:   true,
				Builtin:     true,
				Prompt:      DefaultReportPrompt("weekly", rc),
			},
			PromptTemplate{
				ID:          "builtin-dept-progress",
				Name:        "查询部门/团队今日进展",
				Description: "调用 MCP 检索可见范围内的活跃项目、成员动态与风险阻塞",
				Category:    "query",
				AdminOnly:   true,
				Builtin:     true,
				Prompt:      fmt.Sprintf("请通过 AgentFlow MCP（get_team_overview、list_projects、list_employees、search_work_logs）查询当前可见范围（%s）最近 1~3 天的整体研发进展，列出各项目推进状态、活跃成员贡献以及需要关注的阻塞项。", rc.ScopeLabel),
			},
		)
	}

	items = append(items,
		PromptTemplate{
			ID:          "builtin-project-progress",
			Name:        "梳理近期项目进展",
			Description: "列出活跃项目清单并总结各项目的阶段性成果",
			Category:    "query",
			Builtin:     true,
			Prompt:      "请通过 AgentFlow MCP 的 list_projects 和 get_project_progress 查询最近 7 天活跃项目的推进情况，帮我梳理每个项目的阶段进展、关键修改文件与下一步建议。",
		},
		PromptTemplate{
			ID:          "builtin-shared-inbox",
			Name:        "整理待处理协作接力",
			Description: "查看同事分享给我的会话与交接上下文",
			Category:    "share",
			Builtin:     true,
			Prompt:      "请通过 AgentFlow MCP 的 list_shared_sessions（box=received）查看我收到的协作分享，优先列出尚未确认（unacknowledged_only）的接力会话并总结交接重点。",
		},
	)

	return items
}

// DefaultReportPrompt returns the built-in fixed prompt for daily or weekly scheduled reports.
func DefaultReportPrompt(kind string, rc RoleContext) string {
	isWeekly := strings.EqualFold(strings.TrimSpace(kind), "weekly")
	periodLabel := "今日（days=1）"
	reportWord := "日报"
	nextWord := "明日计划"
	if isWeekly {
		periodLabel = "本周（days=7）"
		reportWord = "周报"
		nextWord = "下周计划"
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
		empHint = "当前登录员工"
	}

	if rc.IsAdmin {
		return fmt.Sprintf(
			"请通过 AgentFlow MCP 工具查询%s的工作数据，生成一份合并版 Markdown %s，严格包含以下两个一级结构章节：\n"+
				"## 一、个人工作进展\n"+
				"请查询员工「%s」的个人工作动态（get_employee_activity / search_work_logs），总结个人已完成事项、涉及项目与关键产出、遇到的问题与%s。\n\n"+
				"## 二、团队/部门整体进展（%s）\n"+
				"请调用 get_team_overview、list_projects、list_employees、get_token_usage 及 search_work_logs 统计当前管理员可见范围内的整体情况，包含：\n"+
				"1. 整体概览（活跃成员数、活跃项目数、会话与 Token/费用概况）\n"+
				"2. 重点项目推进摘要与关键产出\n"+
				"3. 成员工作动态亮点与协同情况\n"+
				"4. 风险、卡点与%s重点",
			periodLabel, reportWord, empHint, nextWord, rc.ScopeLabel, nextWord,
		)
	}

	return fmt.Sprintf(
		"请通过 AgentFlow MCP 工具（get_employee_activity、search_work_logs、list_projects）查询员工「%s」在%s的工作动态，生成一份结构清晰、精炼专业的 Markdown %s，包含：\n"+
			"1. 核心工作成果（按项目分组说明完成内容与关键修改）\n"+
			"2. 协作与接力情况（如有分享/承接任务可简要提及）\n"+
			"3. 遇到的问题与风险\n"+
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
		"{{employee_name}}", fallbackStr(rc.EmployeeName, "当前员工"),
		"{{employee_id}}", fallbackStr(rc.EmployeeID, "-"),
		"{{department}}", fallbackStr(rc.DepartmentName, "-"),
		"{{enterprise}}", fallbackStr(rc.EnterpriseName, "-"),
		"{{scope_label}}", fallbackStr(rc.ScopeLabel, "-"),
	)
	body = replacer.Replace(body)

	var sb strings.Builder
	sb.WriteString("【任务上下文】\n")
	sb.WriteString("- 当前日期: " + dateStr + "\n")
	if isWeekly {
		sb.WriteString("- 本周周期: " + weekRange + "\n")
	}
	sb.WriteString("- 统计建议窗口: days=" + daysHint + "\n")
	if rc.EmployeeName != "" || rc.EmployeeID != "" {
		sb.WriteString(fmt.Sprintf("- 当前用户: %s (%s)\n", fallbackStr(rc.EmployeeName, "未命名"), fallbackStr(rc.EmployeeID, "-")))
	}
	sb.WriteString(fmt.Sprintf("- 权限角色: %s（数据可见范围：%s）\n", rc.Role, rc.ScopeLabel))
	sb.WriteString("- 请务必先调用 `agentflow` MCP 工具获取真实工作记录，再基于查询结果输出干净的 Markdown 报告正文（不要伪造未查到的数据；若某部分暂无记录请如实说明）。\n")
	if rc.IsAdmin {
		sb.WriteString("- 当前账号具备管理员视角，请确保报告中同时包含「个人工作进展」与「可见范围整体进展」两部分内容。\n")
	}
	sb.WriteString("\n【用户指令】\n")
	sb.WriteString(body)
	return sb.String()
}

// BuildChatSystemPreamble prepends lightweight AgentFlow MCP & permission context on the first turn of a chat.
func BuildChatSystemPreamble(rc RoleContext, mode PermissionMode, mcpCfg MCPConfig) string {
	var sb strings.Builder
	sb.WriteString("你是 AgentFlow 桌面客户端内置的 AI 协作助手。\n")
	if mcpCfg.Configured {
		sb.WriteString("已内置连接 AgentFlow MCP 服务（`agentflow`），当用户询问工作进展、项目状态、团队动态、Token 消耗、日/周报或协作分享时，请优先调用 AgentFlow MCP 工具查询实时数据，不要编造结果。\n")
	}
	sb.WriteString(fmt.Sprintf("当前登录用户：%s（工号：%s，角色：%s，可见范围：%s）。\n",
		fallbackStr(rc.EmployeeName, "当前用户"),
		fallbackStr(rc.EmployeeID, "-"),
		rc.Role,
		rc.ScopeLabel,
	))
	if mode == ModeReadOnly {
		sb.WriteString("当前处于【只读 + MCP 查询模式】：请勿修改本地文件或执行变更命令，仅进行只读分析与回答。\n")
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
