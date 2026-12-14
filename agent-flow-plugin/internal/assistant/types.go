package assistant

// EngineID identifies one of the 5 locally supported AI CLI tools.
type EngineID string

const (
	EngineClaude      EngineID = "claude-code"
	EngineCodex       EngineID = "codex"
	EngineAntigravity EngineID = "antigravity"
	EngineCursor      EngineID = "cursor"
	EngineWorkBuddy   EngineID = "workbuddy"
)

// AllEngines lists all supported engines in canonical display order.
var AllEngines = []EngineID{
	EngineClaude,
	EngineCodex,
	EngineAntigravity,
	EngineCursor,
	EngineWorkBuddy,
}

// PermissionMode controls tool/edit boundaries when invoking local CLIs.
type PermissionMode string

const (
	ModeReadOnly PermissionMode = "read-only"
	ModeFull     PermissionMode = "full"
)

// EngineInfo describes a local CLI engine's availability, hook status, and MCP setup.
type EngineInfo struct {
	ID             EngineID `json:"id"`
	Name           string   `json:"name"`
	Command        string   `json:"command"`
	BinaryPath     string   `json:"binary_path,omitempty"`
	Available      bool     `json:"available"`
	HookInstalled  bool     `json:"hook_installed"`
	MCPMode        string   `json:"mcp_mode"` // "ephemeral" | "managed"
	MCPConfigured  bool     `json:"mcp_configured"`
	InstallHint    string   `json:"install_hint,omitempty"`
	InstallCmd     string   `json:"install_cmd,omitempty"`
	InstallURL     string   `json:"install_url,omitempty"`
	InstallSteps   []string `json:"install_steps,omitempty"`
	LoginCmd       string   `json:"login_cmd,omitempty"`
	LoginSteps     []string `json:"login_steps,omitempty"`
	SupportsResume bool     `json:"supports_resume"`
}

// MCPConfig represents the built-in AgentFlow Streamable HTTP MCP endpoint configuration.
type MCPConfig struct {
	ServerURL  string `json:"server_url"`
	Endpoint   string `json:"endpoint"`
	APIKey     string `json:"-"`
	Configured bool   `json:"configured"`
}

// MCPCheckResult holds the result of probing the AgentFlow MCP server.
type MCPCheckResult struct {
	Configured bool     `json:"configured"`
	Endpoint   string   `json:"endpoint"`
	Connected  bool     `json:"connected"`
	ToolCount  int      `json:"tool_count"`
	Tools      []string `json:"tools,omitempty"`
	Error      string   `json:"error,omitempty"`
}

// RoleContext describes the authenticated user's RBAC role and visible data scope.
type RoleContext struct {
	Role           string `json:"role"` // employee | dept_admin | org_admin | super_admin
	IsAdmin        bool   `json:"is_admin"`
	ScopeLabel     string `json:"scope_label"`
	EmployeeID     string `json:"employee_id,omitempty"`
	EmployeeName   string `json:"employee_name,omitempty"`
	EmployeeEmail  string `json:"employee_email,omitempty"`
	DepartmentName string `json:"department_name,omitempty"`
	EnterpriseName string `json:"enterprise_name,omitempty"`
}

// PromptTemplate represents a built-in or user-saved prompt shortcut.
type PromptTemplate struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Prompt      string `json:"prompt"`
	Category    string `json:"category,omitempty"` // daily | weekly | query | share | custom
	AdminOnly   bool   `json:"admin_only,omitempty"`
	Builtin     bool   `json:"builtin,omitempty"`
}

// ReportSchedule configures automated daily or weekly report generation.
type ReportSchedule struct {
	Enabled       bool     `json:"enabled"`
	Time          string   `json:"time"` // HH:MM (24h local time)
	WorkdaysOnly  bool     `json:"workdays_only,omitempty"`
	Weekday       int      `json:"weekday,omitempty"` // 0=Sunday .. 6=Saturday (weekly only)
	Engine        EngineID `json:"engine,omitempty"`
	Prompt        string   `json:"prompt,omitempty"`
	LastRunPeriod string   `json:"last_run_period,omitempty"`
	LastRunAt     string   `json:"last_run_at,omitempty"`
	LastStatus    string   `json:"last_status,omitempty"` // done | error | running
	LastError     string   `json:"last_error,omitempty"`
}

// AssistantSettings stores user preferences and scheduled report configurations.
type AssistantSettings struct {
	DefaultEngine             EngineID         `json:"default_engine,omitempty"`
	DefaultPermission         PermissionMode   `json:"default_permission,omitempty"`
	AutoSyncMCP               bool             `json:"auto_sync_mcp"`
	RelayAutoAnalyzeArtifacts bool             `json:"relay_auto_analyze_artifacts"`
	RelayAutoAnalyzeEngine    EngineID         `json:"relay_auto_analyze_engine,omitempty"`
	DailyReport               ReportSchedule   `json:"daily_report"`
	WeeklyReport              ReportSchedule   `json:"weekly_report"`
	CustomTemplates           []PromptTemplate `json:"custom_templates,omitempty"`
}

// ToolEvent records a tool or MCP call observed during a CLI turn.
type ToolEvent struct {
	Name    string `json:"name"`
	Server  string `json:"server,omitempty"`
	Status  string `json:"status"` // running | done | error
	Summary string `json:"summary,omitempty"`
}

// ChatMessage represents a single user or assistant turn inside a ChatSession.
type ChatMessage struct {
	ID         string      `json:"id"`
	Role       string      `json:"role"` // user | assistant
	Content    string      `json:"content"`
	ToolCalls  []ToolEvent `json:"tool_calls,omitempty"`
	Engine     EngineID    `json:"engine,omitempty"`
	Status       string      `json:"status,omitempty"` // streaming | done | error | aborted
	Error        string      `json:"error,omitempty"`
	AuthRequired bool        `json:"auth_required,omitempty"`
	CreatedAt    string      `json:"created_at"`
	DurationMs int64       `json:"duration_ms,omitempty"`
}

// ChatSession persists a multi-turn conversation in ~/.model-reporter/assistant/chats/.
type ChatSession struct {
	ID                string         `json:"id"`
	Title             string         `json:"title"`
	Engine            EngineID       `json:"engine"`
	ExternalSessionID string         `json:"external_session_id,omitempty"`
	PermissionMode    PermissionMode `json:"permission_mode"`
	WorkspacePath     string         `json:"workspace_path,omitempty"`
	CreatedAt         string         `json:"created_at"`
	UpdatedAt         string         `json:"updated_at"`
	Messages          []ChatMessage  `json:"messages"`
}

// ChatSummary provides lightweight metadata for chat list views.
type ChatSummary struct {
	ID             string         `json:"id"`
	Title          string         `json:"title"`
	Engine         EngineID       `json:"engine"`
	PermissionMode PermissionMode `json:"permission_mode"`
	MessageCount   int            `json:"message_count"`
	LastMessage    string         `json:"last_message,omitempty"`
	CreatedAt      string         `json:"created_at"`
	UpdatedAt      string         `json:"updated_at"`
}

// ReportRecord stores a generated daily, weekly, or manual report under ~/.model-reporter/reports/.
type ReportRecord struct {
	ID                string   `json:"id"`
	Kind              string   `json:"kind"` // daily | weekly | manual
	PeriodKey         string   `json:"period_key"`
	Title             string   `json:"title"`
	Role              string   `json:"role"`
	ScopeLabel        string   `json:"scope_label"`
	IncludesTeamScope bool     `json:"includes_team_scope"`
	Engine            EngineID `json:"engine"`
	Prompt            string   `json:"prompt"`
	Content           string   `json:"content"`
	Status            string   `json:"status"` // running | done | error
	Error             string   `json:"error,omitempty"`
	AuthRequired      bool     `json:"auth_required,omitempty"`
	TriggeredBy       string   `json:"triggered_by"` // schedule | catchup | manual
	CreatedAt         string   `json:"created_at"`
	DurationMs        int64    `json:"duration_ms,omitempty"`
}
