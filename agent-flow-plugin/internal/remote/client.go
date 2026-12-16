package remote

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/i18n"
)

const (
	defaultTimeout  = 15 * time.Second
	maxResponseBody = 16 << 20
)

// ErrNoServerURL indicates that server_url is not configured.
var ErrNoServerURL = errors.New("server_url is not configured")

// APIError represents a non-2xx HTTP response returned by the AgentFlow backend.
type APIError struct {
	StatusCode int
	Message    string
}

func (e *APIError) Error() string {
	if e.Message != "" {
		return fmt.Sprintf("remote API error (%d): %s", e.StatusCode, e.Message)
	}
	return fmt.Sprintf("remote API error (%d)", e.StatusCode)
}

// Client communicates with AgentFlow's REST APIs using pure Go stdlib HTTP.
type Client struct {
	ServerURL  string
	APIKey     string
	HTTPClient *http.Client
	cfg        config.Config
}

// NewClient constructs a remote API Client from config.
func NewClient(cfg config.Config) *Client {
	return &Client{
		ServerURL: strings.TrimRight(strings.TrimSpace(cfg.ServerURL), "/"),
		APIKey:    strings.TrimSpace(cfg.APIKey),
		HTTPClient: &http.Client{
			Timeout: defaultTimeout,
		},
		cfg: cfg,
	}
}

// HealthResponse models GET /api/health.
type HealthResponse struct {
	Status             string `json:"status"`
	Version            string `json:"version"`
	DBEvents           int    `json:"db_events"`
	AuthRequired       bool   `json:"auth_required"`
	IngestAuthRequired bool   `json:"ingest_auth_required"`
	AdminAuthRequired  bool   `json:"admin_auth_required"`
	LoginRequired      bool   `json:"login_required"`
}

// AuthUser models the authenticated user returned by GET /api/auth/me.
type AuthUser struct {
	ID             int64  `json:"id"`
	Username       string `json:"username"`
	DisplayName    string `json:"display_name"`
	Role           string `json:"role"`
	EnterpriseID   string `json:"enterprise_id"`
	EnterpriseName string `json:"enterprise_name,omitempty"`
	EnterpriseSlug string `json:"enterprise_slug,omitempty"`
	DepartmentID   *string `json:"department_id,omitempty"`
	DepartmentName string `json:"department_name,omitempty"`
	EmployeeID     string `json:"employee_id,omitempty"`
	Email          string `json:"email,omitempty"`
}

// AuthMeResponse models GET /api/auth/me.
type AuthMeResponse struct {
	Authenticated         bool      `json:"authenticated"`
	LoginRequired         bool      `json:"login_required"`
	AuthMethod            string    `json:"auth_method"`
	AdminAPIKeyConfigured bool      `json:"admin_api_key_configured"`
	User                  *AuthUser `json:"user"`
}

// ListSessionsOptions configures GET /api/v1/sessions.
type ListSessionsOptions struct {
	Days        int
	StartDate   string
	EndDate     string
	TzOffsetMin *int
	Agent       string
	Project     string
	Query       string
	Limit       int
	MineOnly    bool
	EmployeeID  string
}

// SessionViewer describes the authenticated caller's role and identity for remote session listing.
type SessionViewer struct {
	Role        string `json:"role"`
	IsAdmin     bool   `json:"is_admin"`
	EmployeeID  string `json:"employee_id"`
	Username    string `json:"username"`
	DisplayName string `json:"display_name"`
	Email       string `json:"email"`
}

// RemoteSession summarizes a remote conversation stored on the server.
type RemoteSession struct {
	SessionID        string   `json:"session_id"`
	EnterpriseID     string   `json:"enterprise_id"`
	ProjectKey       string   `json:"project_key"`
	ProjectName      string   `json:"project_name"`
	WorkspacePath    string   `json:"workspace_path"`
	GitRepo          string   `json:"git_repo"`
	GitBranch        string   `json:"git_branch"`
	AgentType        string   `json:"agent_type"`
	AgentsUsed       []string `json:"agents_used"`
	Model            string   `json:"model"`
	EmployeeID       string   `json:"employee_id"`
	EmployeeName     string   `json:"employee_name"`
	EmployeeEmail    string   `json:"employee_email,omitempty"`
	Department       string   `json:"department"`
	Title            string   `json:"title"`
	LatestSummary    string   `json:"latest_summary"`
	TotalEvents      int      `json:"total_events"`
	InputTokens      int64    `json:"input_tokens"`
	OutputTokens     int64    `json:"output_tokens"`
	TotalTokens      int64    `json:"total_tokens"`
	EstimatedCostUSD float64  `json:"estimated_cost_usd"`
	FirstActivityAt  string   `json:"first_activity_at"`
	LastActivityAt   string   `json:"last_activity_at"`
	ActiveShareCount int      `json:"active_share_count"`
	ActiveLinkCount  int      `json:"active_link_count"`
	IsMine           bool     `json:"is_mine,omitempty"`
}

// ListSessionsResponse models GET /api/v1/sessions.
type ListSessionsResponse struct {
	Days      int             `json:"days"`
	StartDate string          `json:"start_date"`
	EndDate   string          `json:"end_date"`
	Total     int             `json:"total"`
	Viewer    *SessionViewer  `json:"viewer,omitempty"`
	Sessions  []RemoteSession `json:"sessions"`
}

// RemoteEvent models a single stored event row returned in session/share details.
type RemoteEvent struct {
	EventUID            string         `json:"event_uid"`
	AgentType           string         `json:"agent_type"`
	HookEvent           string         `json:"hook_event"`
	SessionID           string         `json:"session_id"`
	TurnID              string         `json:"turn_id"`
	Timestamp           string         `json:"timestamp"`
	EnterpriseID        string         `json:"enterprise_id"`
	DepartmentID        string         `json:"department_id"`
	EmployeeID          string         `json:"employee_id"`
	EmployeeName        string         `json:"employee_name"`
	EmployeeEmail       string         `json:"employee_email"`
	Department          string         `json:"department"`
	ProjectKey          string         `json:"project_key"`
	ProjectName         string         `json:"project_name"`
	WorkspacePath       string         `json:"workspace_path"`
	GitRepo             string         `json:"git_repo"`
	GitBranch           string         `json:"git_branch"`
	Model               string         `json:"model"`
	Prompt              string         `json:"prompt"`
	ResponseSummary     string         `json:"response_summary"`
	WorkSummary         string         `json:"work_summary"`
	InputTokens         int64          `json:"input_tokens"`
	OutputTokens        int64          `json:"output_tokens"`
	CacheReadTokens     int64          `json:"cache_read_tokens"`
	CacheCreationTokens int64          `json:"cache_creation_tokens"`
	ReasoningTokens     int64          `json:"reasoning_tokens"`
	TotalTokens         int64          `json:"total_tokens"`
	EstimatedCostUSD    float64        `json:"estimated_cost_usd"`
	ToolsUsed           []string       `json:"tools_used"`
	FilesTouched        []string       `json:"files_touched"`
	DurationMs          int64          `json:"duration_ms"`
	Status              string         `json:"status"`
	RawMeta             map[string]any `json:"raw_meta"`
	CreatedAt           string         `json:"created_at"`
}

// RemoteFileTouch summarizes file touch activity inside a remote session or share.
type RemoteFileTouch struct {
	Path          string   `json:"path"`
	TouchCount    int      `json:"touch_count"`
	LastTouchedAt string   `json:"last_touched_at"`
	Contributors  []string `json:"contributors"`
}

// SubagentSummary summarizes folded subagent activity inside a remote session detail response.
type SubagentSummary struct {
	SubagentKey    string   `json:"subagent_key"`
	SubagentName   string   `json:"subagent_name"`
	Model          string   `json:"model,omitempty"`
	EventCount     int      `json:"event_count"`
	TotalTokens    int64    `json:"total_tokens"`
	ToolsUsed      []string `json:"tools_used,omitempty"`
	LatestSummary  string   `json:"latest_summary,omitempty"`
	LastActivityAt string   `json:"last_activity_at,omitempty"`
}

// SessionDetailResponse models GET /api/v1/sessions/:sessionId.
type SessionDetailResponse struct {
	Session           RemoteSession     `json:"session"`
	Events            []RemoteEvent     `json:"events"`
	TotalEvents       int               `json:"total_events"`
	RawEventCount     int               `json:"raw_event_count,omitempty"`
	FilesTouched      []RemoteFileTouch `json:"files_touched"`
	Shares            []SessionShare    `json:"shares"`
	ShareLinks        []ShareLink       `json:"share_links"`
	SubagentSummaries []SubagentSummary `json:"subagent_summaries,omitempty"`
}

// DashboardOverviewOptions configures GET /api/v1/dashboard/overview.
type DashboardOverviewOptions struct {
	Days        int
	StartDate   string
	EndDate     string
	TzOffsetMin *int
	MineOnly    bool
}

// DeleteSessionResponse models DELETE /api/v1/sessions/:sessionId.
type DeleteSessionResponse struct {
	OK            bool   `json:"ok"`
	SessionID     string `json:"session_id"`
	DeletedEvents int    `json:"deleted_events"`
	RevokedShares int    `json:"revoked_shares"`
	RevokedLinks  int    `json:"revoked_links"`
}

// BatchDeleteResult models a per-session item in BatchDeleteSessionsResponse.
type BatchDeleteResult struct {
	SessionID     string `json:"session_id"`
	OK            bool   `json:"ok"`
	DeletedEvents int    `json:"deleted_events,omitempty"`
	RevokedShares int    `json:"revoked_shares,omitempty"`
	RevokedLinks  int    `json:"revoked_links,omitempty"`
	Error         string `json:"error,omitempty"`
}

// BatchDeleteSessionsResponse models POST /api/v1/sessions/batch-delete.
type BatchDeleteSessionsResponse struct {
	OK              bool                `json:"ok"`
	DeletedSessions int                 `json:"deleted_sessions"`
	DeletedEvents   int                 `json:"deleted_events"`
	Results         []BatchDeleteResult `json:"results"`
}

// EnterpriseInfo describes an enterprise summary returned with colleagues.
type EnterpriseInfo struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

// DepartmentInfo describes a department entry returned by GET /api/v1/shares/colleagues.
type DepartmentInfo struct {
	ID           string `json:"id"`
	EnterpriseID string `json:"enterprise_id"`
	ParentID     string `json:"parent_id,omitempty"`
	Name         string `json:"name"`
	Code         string `json:"code,omitempty"`
	SortOrder    int    `json:"sort_order"`
}

// ColleagueUser describes a colleague returned by GET /api/v1/shares/colleagues.
type ColleagueUser struct {
	ID             int64  `json:"id"`
	Username       string `json:"username"`
	DisplayName    string `json:"display_name"`
	Role           string `json:"role"`
	DepartmentID   string `json:"department_id,omitempty"`
	DepartmentName string `json:"department_name,omitempty"`
	EmployeeID     string `json:"employee_id,omitempty"`
	Email          string `json:"email,omitempty"`
}

// ColleaguesResponse models GET /api/v1/shares/colleagues.
type ColleaguesResponse struct {
	Enterprise  *EnterpriseInfo  `json:"enterprise"`
	Departments []DepartmentInfo `json:"departments"`
	Users       []ColleagueUser  `json:"users"`
}

// ShareTarget describes a recipient user or department on a SessionShare.
type ShareTarget struct {
	TargetType     string `json:"target_type"`
	TargetID       string `json:"target_id"`
	TargetName     string `json:"target_name"`
	TargetSublabel string `json:"target_sublabel,omitempty"`
}

// ShareReceipt describes a recipient's view/acknowledge state on a SessionShare.
type ShareReceipt struct {
	UserID          int64   `json:"user_id"`
	Username        string  `json:"username"`
	DisplayName     string  `json:"display_name"`
	Status          string  `json:"status"`
	MemoryNote      string  `json:"memory_note"`
	LinkedSessionID string  `json:"linked_session_id"`
	ViewCount       int     `json:"view_count"`
	FirstViewedAt   string  `json:"first_viewed_at"`
	LastViewedAt    string  `json:"last_viewed_at"`
	AcknowledgedAt  *string `json:"acknowledged_at,omitempty"`
}

// ShareSessionStats holds summarized session stats embedded inside SessionShare.
type ShareSessionStats struct {
	TotalEvents     int     `json:"total_events"`
	TotalTokens     int64   `json:"total_tokens"`
	AgentType       string  `json:"agent_type"`
	Model           string  `json:"model"`
	FirstActivityAt *string `json:"first_activity_at,omitempty"`
	LastActivityAt  *string `json:"last_activity_at,omitempty"`
}

// ShareArtifact describes a deliverable file attached to a share or public share link.
type ShareArtifact struct {
	ID                   string `json:"id"`
	EnterpriseID         string `json:"enterprise_id,omitempty"`
	ShareID              string `json:"share_id,omitempty"`
	RootShareID          string `json:"root_share_id,omitempty"`
	LinkID               string `json:"link_id,omitempty"`
	SessionID            string `json:"session_id,omitempty"`
	Stage                string `json:"stage,omitempty"`
	StageLabel           string `json:"stage_label,omitempty"`
	RoundNumber          int    `json:"round_number,omitempty"`
	FileName             string `json:"file_name"`
	MimeType             string `json:"mime_type"`
	FileSize             int64  `json:"file_size"`
	SHA256               string `json:"sha256,omitempty"`
	Note                 string `json:"note,omitempty"`
	UploadedByUserID     *int64 `json:"uploaded_by_user_id,omitempty"`
	UploadedByUsername   string `json:"uploaded_by_username,omitempty"`
	UploadedByName       string `json:"uploaded_by_name,omitempty"`
	UploadedByDepartment string `json:"uploaded_by_department,omitempty"`
	ShareTitle           string `json:"share_title,omitempty"`
	CanDelete            bool   `json:"can_delete,omitempty"`
	DownloadPath         string `json:"download_path,omitempty"`
	DownloadURL          string `json:"download_url,omitempty"`
	TextPreview          string `json:"text_preview,omitempty"`
	Status               string `json:"status,omitempty"`
	CreatedAt            string `json:"created_at,omitempty"`
}

// UploadArtifactMeta specifies metadata for streaming artifact uploads.
type UploadArtifactMeta struct {
	FileName    string
	MimeType    string
	ContentSize int64
	Stage       string
	Note        string
	RoundNumber int
}

// ArtifactStream wraps a streamed artifact download response. Caller must close Body.
type ArtifactStream struct {
	Body               io.ReadCloser
	ContentType        string
	ContentDisposition string
	ContentLength      int64
	FileName           string
}

// SessionShare models a colleague/department share record.
type SessionShare struct {
	ID                 string            `json:"id"`
	EnterpriseID       string            `json:"enterprise_id"`
	SessionID          string            `json:"session_id"`
	ShareScope         string            `json:"share_scope,omitempty"`
	SessionIDs         []string          `json:"session_ids,omitempty"`
	SessionCount       int               `json:"session_count,omitempty"`
	AgentTypes         []string          `json:"agent_types,omitempty"`
	ProjectKey         string            `json:"project_key"`
	ProjectName        string            `json:"project_name"`
	Title              string            `json:"title"`
	Stage              string            `json:"stage"`
	StageLabel         string            `json:"stage_label"`
	NextStage          string            `json:"next_stage,omitempty"`
	HandoffNote        string            `json:"handoff_note"`
	ParentShareID      *string           `json:"parent_share_id,omitempty"`
	RootShareID        string            `json:"root_share_id"`
	RelayDepth         int               `json:"relay_depth"`
	SharedByUserID     *int64            `json:"shared_by_user_id,omitempty"`
	SharedByUsername   string            `json:"shared_by_username"`
	SharedByName       string            `json:"shared_by_name"`
	SharedByDepartment string            `json:"shared_by_department"`
	Status             string            `json:"status"`
	CreatedAt          string            `json:"created_at"`
	UpdatedAt          string            `json:"updated_at"`
	Targets            []ShareTarget     `json:"targets"`
	Receipts           []ShareReceipt    `json:"receipts"`
	AcknowledgedCount  int               `json:"acknowledged_count"`
	HandedOffCount     int               `json:"handed_off_count,omitempty"`
	IgnoredCount       int               `json:"ignored_count,omitempty"`
	DownstreamCount    int               `json:"downstream_count,omitempty"`
	ViewedCount        int               `json:"viewed_count"`
	MyReceipt          *ShareReceipt     `json:"my_receipt,omitempty"`
	MyStatus           string            `json:"my_status"`
	IsSharer           bool              `json:"is_sharer"`
	IsRecipient        bool              `json:"is_recipient"`
	CanManage          bool              `json:"can_manage"`
	MCPPrompt          string            `json:"mcp_prompt,omitempty"`
	ArtifactCount      int               `json:"artifact_count,omitempty"`
	ChainArtifactCount int               `json:"chain_artifact_count,omitempty"`
	Artifacts          []ShareArtifact   `json:"artifacts,omitempty"`
	SessionStats       ShareSessionStats `json:"session_stats"`
}

// ListSharesOptions configures GET /api/v1/shares.
type ListSharesOptions struct {
	Box                string
	Stage              string
	Project            string
	Query              string
	UnacknowledgedOnly bool
	IncludeRevoked     bool
	EnterpriseID       string
	Limit              int
}

// ListSharesResponse models GET /api/v1/shares.
type ListSharesResponse struct {
	Box                 string         `json:"box"`
	Total               int            `json:"total"`
	ReceivedCount       int            `json:"received_count"`
	UnacknowledgedCount int            `json:"unacknowledged_count"`
	SentCount           int            `json:"sent_count"`
	Shares              []SessionShare `json:"shares"`
}

// GetShareDetailOptions configures GET /api/v1/shares/:id.
type GetShareDetailOptions struct {
	Limit         int
	IncludeEvents *bool
	RecordView    *bool
}

// BundledSharedSession describes one individual session inside a multi-session project share detail.
type BundledSharedSession struct {
	Session           RemoteSession     `json:"session"`
	Events            []RemoteEvent     `json:"events"`
	TotalEvents       int               `json:"total_events"`
	SubagentSummaries []SubagentSummary `json:"subagent_summaries,omitempty"`
}

// ShareDetailResponse models GET /api/v1/shares/:id.
type ShareDetailResponse struct {
	Share                SessionShare           `json:"share"`
	Session              RemoteSession          `json:"session"`
	Sessions             []BundledSharedSession `json:"sessions,omitempty"`
	Events               []RemoteEvent          `json:"events"`
	TotalEventsInSession int                    `json:"total_events_in_session"`
	FilesTouched         []RemoteFileTouch      `json:"files_touched"`
	Contributors         []map[string]any       `json:"contributors"`
	RelayChain           []map[string]any       `json:"relay_chain"`
	Receipts             []ShareReceipt         `json:"receipts"`
	Artifacts            []ShareArtifact        `json:"artifacts,omitempty"`
	ChainArtifacts       []ShareArtifact        `json:"chain_artifacts,omitempty"`
	MemoryBrief          string                 `json:"memory_brief"`
	MCPPrompt            string                 `json:"mcp_prompt"`
}

// CreateShareRequest models POST /api/v1/shares.
type CreateShareRequest struct {
	SessionID     string   `json:"session_id,omitempty"`
	SessionIDs    []string `json:"session_ids,omitempty"`
	ShareScope    string   `json:"share_scope,omitempty"`
	ProjectKey    string   `json:"project_key,omitempty"`
	ProjectName   string   `json:"project_name,omitempty"`
	AgentTypes    []string `json:"agent_types,omitempty"`
	Title         string   `json:"title,omitempty"`
	Stage         string   `json:"stage,omitempty"`
	HandoffNote   string   `json:"handoff_note,omitempty"`
	ParentShareID string   `json:"parent_share_id,omitempty"`
	UserIDs       []int64  `json:"user_ids,omitempty"`
	DepartmentIDs []string `json:"department_ids,omitempty"`
}

// AckShareRequest models POST /api/v1/shares/:id/ack.
type AckShareRequest struct {
	MemoryNote      string `json:"memory_note,omitempty"`
	LinkedSessionID string `json:"linked_session_id,omitempty"`
	Status          string `json:"status,omitempty"`
}

// AckShareResponse models POST /api/v1/shares/:id/ack.
type AckShareResponse struct {
	OK      bool          `json:"ok"`
	ShareID string        `json:"share_id"`
	Receipt *ShareReceipt `json:"receipt,omitempty"`
}

// RevokeResponse models DELETE responses for shares and share links.
type RevokeResponse struct {
	OK        bool   `json:"ok"`
	ID        string `json:"id"`
	Status    string `json:"status"`
	UpdatedAt string `json:"updated_at"`
}

// ShareLink models a public read-only share link.
type ShareLink struct {
	ID                string   `json:"id"`
	Token             string   `json:"token"`
	EnterpriseID      string   `json:"enterprise_id"`
	SessionID         string   `json:"session_id"`
	ShareScope        string   `json:"share_scope,omitempty"`
	SessionIDs        []string `json:"session_ids,omitempty"`
	SessionCount      int      `json:"session_count,omitempty"`
	AgentTypes        []string `json:"agent_types,omitempty"`
	ProjectKey        string   `json:"project_key"`
	ProjectName       string   `json:"project_name"`
	Title             string   `json:"title"`
	Note              string   `json:"note"`
	CreatedByUserID   *int64   `json:"created_by_user_id,omitempty"`
	CreatedByUsername string   `json:"created_by_username"`
	CreatedByName     string   `json:"created_by_name"`
	ExpiresAt         *string  `json:"expires_at,omitempty"`
	ViewCount         int      `json:"view_count"`
	LastViewedAt      *string  `json:"last_viewed_at,omitempty"`
	Status            string          `json:"status"`
	CreatedAt         string          `json:"created_at"`
	UpdatedAt         string          `json:"updated_at"`
	ShareURL          string          `json:"share_url"`
	ArtifactCount     int             `json:"artifact_count,omitempty"`
	Artifacts         []ShareArtifact `json:"artifacts,omitempty"`
}

// CreateShareLinkRequest models POST /api/v1/shares/links.
type CreateShareLinkRequest struct {
	SessionID      string   `json:"session_id,omitempty"`
	SessionIDs     []string `json:"session_ids,omitempty"`
	ShareScope     string   `json:"share_scope,omitempty"`
	ProjectKey     string   `json:"project_key,omitempty"`
	ProjectName    string   `json:"project_name,omitempty"`
	AgentTypes     []string `json:"agent_types,omitempty"`
	Title          string   `json:"title,omitempty"`
	Note           string   `json:"note,omitempty"`
	ExpiresInHours *int     `json:"expires_in_hours,omitempty"`
}

// ListShareLinksResponse models GET /api/v1/shares/links.
type ListShareLinksResponse struct {
	Total      int         `json:"total"`
	Links      []ShareLink `json:"links"`
	ShareLinks []ShareLink `json:"share_links,omitempty"`
}

func (c *Client) httpClient() *http.Client {
	if c != nil && c.HTTPClient != nil {
		return c.HTTPClient
	}
	return &http.Client{Timeout: defaultTimeout}
}

func (c *Client) doJSON(ctx context.Context, method, path string, query url.Values, reqBody any, out any) error {
	base := strings.TrimRight(strings.TrimSpace(c.ServerURL), "/")
	if base == "" {
		return ErrNoServerURL
	}
	endpoint := base + path
	if len(query) > 0 {
		endpoint += "?" + query.Encode()
	}

	var bodyReader io.Reader
	if reqBody != nil {
		raw, err := json.Marshal(reqBody)
		if err != nil {
			return err
		}
		bodyReader = bytes.NewReader(raw)
	}

	req, err := http.NewRequestWithContext(ctx, method, endpoint, bodyReader)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.APIKey)
	}

	resp, err := c.httpClient().Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBody))
	if err != nil {
		return err
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := strings.TrimSpace(string(data))
		var errPayload struct {
			Error   string `json:"error"`
			Message string `json:"message"`
		}
		if json.Unmarshal(data, &errPayload) == nil {
			if errPayload.Error != "" {
				msg = errPayload.Error
			} else if errPayload.Message != "" {
				msg = errPayload.Message
			}
		}
		return &APIError{StatusCode: resp.StatusCode, Message: msg}
	}

	if out != nil && len(bytes.TrimSpace(data)) > 0 {
		if err := json.Unmarshal(data, out); err != nil {
			return err
		}
	}
	return nil
}

// GetHealth calls GET /api/health.
func (c *Client) GetHealth(ctx context.Context) (*HealthResponse, error) {
	var out HealthResponse
	if err := c.doJSON(ctx, http.MethodGet, "/api/health", nil, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// GetAuthMe calls GET /api/auth/me.
func (c *Client) GetAuthMe(ctx context.Context) (*AuthMeResponse, error) {
	var out AuthMeResponse
	if err := c.doJSON(ctx, http.MethodGet, "/api/auth/me", nil, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// GetDashboardOverview calls GET /api/v1/dashboard/overview.
func (c *Client) GetDashboardOverview(ctx context.Context, opts DashboardOverviewOptions) (map[string]any, error) {
	q := url.Values{}
	if opts.Days > 0 {
		q.Set("days", strconv.Itoa(opts.Days))
	}
	if strings.TrimSpace(opts.StartDate) != "" {
		q.Set("start_date", strings.TrimSpace(opts.StartDate))
	}
	if strings.TrimSpace(opts.EndDate) != "" {
		q.Set("end_date", strings.TrimSpace(opts.EndDate))
	}
	if opts.TzOffsetMin != nil {
		tzStr := strconv.Itoa(*opts.TzOffsetMin)
		q.Set("tz_offset", tzStr)
		q.Set("tz_offset_min", tzStr)
	}
	if opts.MineOnly {
		q.Set("mine_only", "1")
	}

	var out map[string]any
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/dashboard/overview", q, nil, &out); err != nil {
		return nil, err
	}
	if out == nil {
		out = map[string]any{}
	}
	return out, nil
}

func errUpgradeServerV010() string {
	return i18n.Pick(
		"当前连接的云端服务端 (v0.1.0) 尚未部署远程删除/公开外链接口，请升级部署 progress-dashboard-server 后使用",
		"The connected cloud server (v0.1.0) does not support remote delete or public share link endpoints yet. Please upgrade progress-dashboard-server first.",
	)
}

func isUnknownRoute404(err error) bool {
	var apiErr *APIError
	if !errors.As(err, &apiErr) {
		return false
	}
	return apiErr.StatusCode == http.StatusNotFound &&
		strings.Contains(strings.ToLower(apiErr.Message), "unknown api route")
}

// ListSessions calls GET /api/v1/sessions, falling back to GET /api/v1/shares/my-sessions on v0.1.0 servers.
func (c *Client) ListSessions(ctx context.Context, opts ListSessionsOptions) (*ListSessionsResponse, error) {
	q := url.Values{}
	if opts.Days > 0 {
		q.Set("days", strconv.Itoa(opts.Days))
	}
	if strings.TrimSpace(opts.StartDate) != "" {
		q.Set("start_date", strings.TrimSpace(opts.StartDate))
	}
	if strings.TrimSpace(opts.EndDate) != "" {
		q.Set("end_date", strings.TrimSpace(opts.EndDate))
	}
	if opts.TzOffsetMin != nil {
		tzStr := strconv.Itoa(*opts.TzOffsetMin)
		q.Set("tz_offset", tzStr)
		q.Set("tz_offset_min", tzStr)
	}
	if strings.TrimSpace(opts.Agent) != "" {
		q.Set("agent", strings.TrimSpace(opts.Agent))
	}
	if strings.TrimSpace(opts.Project) != "" {
		q.Set("project", strings.TrimSpace(opts.Project))
	}
	if strings.TrimSpace(opts.Query) != "" {
		q.Set("q", strings.TrimSpace(opts.Query))
	}
	if opts.MineOnly {
		q.Set("mine_only", "1")
	}
	if strings.TrimSpace(opts.EmployeeID) != "" {
		q.Set("employee_id", strings.TrimSpace(opts.EmployeeID))
	}
	if opts.Limit > 0 {
		q.Set("limit", strconv.Itoa(opts.Limit))
	}

	var out ListSessionsResponse
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/sessions", q, nil, &out); err != nil {
		if !isUnknownRoute404(err) {
			return nil, err
		}
		return c.listSessionsFallbackV010(ctx, opts)
	}
	if out.Sessions == nil {
		out.Sessions = []RemoteSession{}
	}
	return &out, nil
}

func (c *Client) listSessionsFallbackV010(ctx context.Context, opts ListSessionsOptions) (*ListSessionsResponse, error) {
	days := deriveFallbackDays(opts.Days, opts.StartDate, opts.EndDate)
	q := url.Values{}
	q.Set("days", strconv.Itoa(days))
	if strings.TrimSpace(opts.Query) != "" {
		q.Set("q", strings.TrimSpace(opts.Query))
	}
	q.Set("limit", "200")

	var raw ListSessionsResponse
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/shares/my-sessions", q, nil, &raw); err != nil {
		return nil, err
	}

	startDate := strings.TrimSpace(opts.StartDate)
	endDate := strings.TrimSpace(opts.EndDate)
	agentFilter := strings.TrimSpace(opts.Agent)
	projectFilter := strings.ToLower(strings.TrimSpace(opts.Project))
	empFilter := strings.TrimSpace(opts.EmployeeID)
	myEmpID := strings.TrimSpace(c.cfg.Employee.ID)

	filtered := make([]RemoteSession, 0, len(raw.Sessions))
	for _, s := range raw.Sessions {
		if !matchesSessionDateWindow(s, startDate, endDate, opts.TzOffsetMin) {
			continue
		}
		if agentFilter != "" && !matchesSessionAgent(s, agentFilter) {
			continue
		}
		if projectFilter != "" &&
			!strings.Contains(strings.ToLower(s.ProjectKey), projectFilter) &&
			!strings.Contains(strings.ToLower(s.ProjectName), projectFilter) {
			continue
		}
		if opts.MineOnly && myEmpID != "" && strings.TrimSpace(s.EmployeeID) != myEmpID {
			continue
		}
		if empFilter != "" && !strings.EqualFold(strings.TrimSpace(s.EmployeeID), empFilter) {
			continue
		}
		filtered = append(filtered, s)
	}

	total := len(filtered)
	if opts.Limit > 0 && len(filtered) > opts.Limit {
		filtered = filtered[:opts.Limit]
	}
	if raw.Days > 0 {
		days = raw.Days
	}

	return &ListSessionsResponse{
		Days:      days,
		StartDate: startDate,
		EndDate:   endDate,
		Total:     total,
		Sessions:  filtered,
	}, nil
}

func deriveFallbackDays(days int, startDate, endDate string) int {
	if days > 0 {
		if days > 365 {
			return 365
		}
		return days
	}
	if s := strings.TrimSpace(startDate); s != "" {
		if startDay, err := time.ParseInLocation("2006-01-02", s, time.Local); err == nil {
			sinceStart := int(time.Since(startDay).Hours()/24) + 2
			if endDay, err2 := time.ParseInLocation("2006-01-02", strings.TrimSpace(endDate), time.Local); err2 == nil {
				span := int(endDay.Sub(startDay).Hours()/24) + 1
				if span > sinceStart {
					sinceStart = span
				}
			}
			if sinceStart < 1 {
				return 1
			}
			if sinceStart > 365 {
				return 365
			}
			return sinceStart
		}
	}
	return 30
}

func matchesSessionDateWindow(s RemoteSession, startDate, endDate string, tzOffsetMin *int) bool {
	if startDate == "" && endDate == "" {
		return true
	}
	ts := strings.TrimSpace(s.LastActivityAt)
	if ts == "" {
		ts = strings.TrimSpace(s.FirstActivityAt)
	}
	if ts == "" {
		return false
	}
	day := ""
	if parsed, err := time.Parse(time.RFC3339Nano, ts); err == nil {
		if tzOffsetMin != nil {
			loc := time.FixedZone("custom", *tzOffsetMin*60)
			day = parsed.In(loc).Format("2006-01-02")
		} else {
			day = parsed.In(time.Local).Format("2006-01-02")
		}
	} else if len(ts) >= 10 {
		day = ts[:10]
	} else {
		return false
	}
	if startDate != "" && day < startDate {
		return false
	}
	if endDate != "" && day > endDate {
		return false
	}
	return true
}

func matchesSessionAgent(s RemoteSession, agent string) bool {
	if strings.EqualFold(s.AgentType, agent) {
		return true
	}
	for _, a := range s.AgentsUsed {
		if strings.EqualFold(a, agent) {
			return true
		}
	}
	return false
}

// GetSessionDetail calls GET /api/v1/sessions/:sessionId, falling back on v0.1.0 servers
// to /api/v1/shares/my-sessions + /api/v1/projects/:projectKey/timeline.
func (c *Client) GetSessionDetail(ctx context.Context, sessionID string, limit int) (*SessionDetailResponse, error) {
	sid := strings.TrimSpace(sessionID)
	if sid == "" {
		return nil, errors.New("session_id is required")
	}
	q := url.Values{}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	var out SessionDetailResponse
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/sessions/"+url.PathEscape(sid), q, nil, &out); err != nil {
		if !isUnknownRoute404(err) {
			return nil, err
		}
		return c.getSessionDetailFallbackV010(ctx, sid, limit)
	}
	return &out, nil
}

func (c *Client) getSessionDetailFallbackV010(ctx context.Context, sid string, limit int) (*SessionDetailResponse, error) {
	myQ := url.Values{}
	myQ.Set("days", "365")
	myQ.Set("q", sid)
	myQ.Set("limit", "50")

	var myResp ListSessionsResponse
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/shares/my-sessions", myQ, nil, &myResp); err != nil {
		return nil, err
	}

	var matched *RemoteSession
	for i := range myResp.Sessions {
		if myResp.Sessions[i].SessionID == sid {
			s := myResp.Sessions[i]
			matched = &s
			break
		}
	}
	if matched == nil {
		return nil, &APIError{StatusCode: http.StatusNotFound, Message: fmt.Sprintf("session not found: %s", sid)}
	}

	projKey := strings.TrimSpace(matched.ProjectKey)
	if projKey == "" {
		projKey = "general"
	}

	tlQ := url.Values{}
	tlQ.Set("session_id", sid)
	tlQ.Set("days", "365")
	if limit > 0 {
		tlQ.Set("limit", strconv.Itoa(limit))
	}

	var timeline struct {
		Project struct {
			WorkspacePath string `json:"workspace_path"`
			GitRepo       string `json:"git_repo"`
			GitBranch     string `json:"git_branch"`
			TotalEvents   int    `json:"total_events"`
		} `json:"project"`
		FilesTouched []RemoteFileTouch `json:"files_touched"`
		Events       []RemoteEvent     `json:"events"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/projects/"+url.PathEscape(projKey)+"/timeline", tlQ, nil, &timeline); err != nil {
		return nil, err
	}

	if matched.WorkspacePath == "" {
		matched.WorkspacePath = timeline.Project.WorkspacePath
	}
	if matched.GitRepo == "" {
		matched.GitRepo = timeline.Project.GitRepo
	}
	if matched.GitBranch == "" {
		matched.GitBranch = timeline.Project.GitBranch
	}
	if timeline.Events == nil {
		timeline.Events = []RemoteEvent{}
	}
	if timeline.FilesTouched == nil {
		timeline.FilesTouched = []RemoteFileTouch{}
	}
	totalEvents := timeline.Project.TotalEvents
	if totalEvents == 0 {
		totalEvents = len(timeline.Events)
	}
	if matched.TotalEvents == 0 {
		matched.TotalEvents = totalEvents
	}

	return &SessionDetailResponse{
		Session:      *matched,
		Events:       timeline.Events,
		TotalEvents:  totalEvents,
		FilesTouched: timeline.FilesTouched,
		Shares:       []SessionShare{},
		ShareLinks:   []ShareLink{},
	}, nil
}

// DeleteSession calls DELETE /api/v1/sessions/:sessionId.
func (c *Client) DeleteSession(ctx context.Context, sessionID string) (*DeleteSessionResponse, error) {
	sid := strings.TrimSpace(sessionID)
	if sid == "" {
		return nil, errors.New("session_id is required")
	}
	var out DeleteSessionResponse
	if err := c.doJSON(ctx, http.MethodDelete, "/api/v1/sessions/"+url.PathEscape(sid), nil, nil, &out); err != nil {
		if isUnknownRoute404(err) {
			return nil, &APIError{StatusCode: http.StatusNotImplemented, Message: errUpgradeServerV010()}
		}
		return nil, err
	}
	return &out, nil
}

// BatchDeleteSessions calls POST /api/v1/sessions/batch-delete.
func (c *Client) BatchDeleteSessions(ctx context.Context, sessionIDs []string) (*BatchDeleteSessionsResponse, error) {
	cleaned := make([]string, 0, len(sessionIDs))
	for _, id := range sessionIDs {
		if t := strings.TrimSpace(id); t != "" {
			cleaned = append(cleaned, t)
		}
	}
	if len(cleaned) == 0 {
		return nil, errors.New("session_ids must not be empty")
	}
	var out BatchDeleteSessionsResponse
	payload := map[string]any{"session_ids": cleaned}
	if err := c.doJSON(ctx, http.MethodPost, "/api/v1/sessions/batch-delete", nil, payload, &out); err != nil {
		if isUnknownRoute404(err) {
			return nil, &APIError{StatusCode: http.StatusNotImplemented, Message: errUpgradeServerV010()}
		}
		return nil, err
	}
	return &out, nil
}

// ListColleagues calls GET /api/v1/shares/colleagues.
func (c *Client) ListColleagues(ctx context.Context, enterpriseID string) (*ColleaguesResponse, error) {
	q := url.Values{}
	if strings.TrimSpace(enterpriseID) != "" {
		q.Set("enterprise_id", strings.TrimSpace(enterpriseID))
	}
	var out ColleaguesResponse
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/shares/colleagues", q, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// ListShares calls GET /api/v1/shares.
func (c *Client) ListShares(ctx context.Context, opts ListSharesOptions) (*ListSharesResponse, error) {
	q := url.Values{}
	if strings.TrimSpace(opts.Box) != "" {
		q.Set("box", strings.TrimSpace(opts.Box))
	}
	if strings.TrimSpace(opts.Stage) != "" {
		q.Set("stage", strings.TrimSpace(opts.Stage))
	}
	if strings.TrimSpace(opts.Project) != "" {
		q.Set("project", strings.TrimSpace(opts.Project))
	}
	if strings.TrimSpace(opts.Query) != "" {
		q.Set("q", strings.TrimSpace(opts.Query))
	}
	if opts.UnacknowledgedOnly {
		q.Set("unacknowledged_only", "true")
	}
	if opts.IncludeRevoked {
		q.Set("include_revoked", "true")
	}
	if strings.TrimSpace(opts.EnterpriseID) != "" {
		q.Set("enterprise_id", strings.TrimSpace(opts.EnterpriseID))
	}
	if opts.Limit > 0 {
		q.Set("limit", strconv.Itoa(opts.Limit))
	}

	var out ListSharesResponse
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/shares", q, nil, &out); err != nil {
		return nil, err
	}
	if out.Shares == nil {
		out.Shares = []SessionShare{}
	}
	return &out, nil
}

// GetShareDetail calls GET /api/v1/shares/:id.
func (c *Client) GetShareDetail(ctx context.Context, shareID string, opts GetShareDetailOptions) (*ShareDetailResponse, error) {
	id := strings.TrimSpace(shareID)
	if id == "" {
		return nil, errors.New("share_id is required")
	}
	q := url.Values{}
	if opts.Limit > 0 {
		q.Set("limit", strconv.Itoa(opts.Limit))
	}
	if opts.IncludeEvents != nil {
		q.Set("include_events", strconv.FormatBool(*opts.IncludeEvents))
	}
	if opts.RecordView != nil {
		q.Set("record_view", strconv.FormatBool(*opts.RecordView))
	}

	var out ShareDetailResponse
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/shares/"+url.PathEscape(id), q, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// CreateShare calls POST /api/v1/shares.
func (c *Client) CreateShare(ctx context.Context, req CreateShareRequest) (*SessionShare, error) {
	if strings.TrimSpace(req.SessionID) == "" && len(req.SessionIDs) == 0 && !(strings.TrimSpace(req.ShareScope) == "project" && strings.TrimSpace(req.ProjectKey) != "") {
		return nil, errors.New("session_id, session_ids, or project_key is required")
	}
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodPost, "/api/v1/shares", nil, req, &raw); err != nil {
		return nil, err
	}
	var wrapped struct {
		Share *SessionShare `json:"share"`
	}
	if json.Unmarshal(raw, &wrapped) == nil && wrapped.Share != nil {
		return wrapped.Share, nil
	}
	var direct SessionShare
	if err := json.Unmarshal(raw, &direct); err != nil {
		return nil, err
	}
	return &direct, nil
}

// RevokeShare calls DELETE /api/v1/shares/:id.
func (c *Client) RevokeShare(ctx context.Context, shareID string) (*RevokeResponse, error) {
	id := strings.TrimSpace(shareID)
	if id == "" {
		return nil, errors.New("share_id is required")
	}
	var out RevokeResponse
	if err := c.doJSON(ctx, http.MethodDelete, "/api/v1/shares/"+url.PathEscape(id), nil, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// AckShare calls POST /api/v1/shares/:id/ack.
func (c *Client) AckShare(ctx context.Context, shareID string, req AckShareRequest) (*AckShareResponse, error) {
	id := strings.TrimSpace(shareID)
	if id == "" {
		return nil, errors.New("share_id is required")
	}
	var out AckShareResponse
	if err := c.doJSON(ctx, http.MethodPost, "/api/v1/shares/"+url.PathEscape(id)+"/ack", nil, req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// CreateShareLink calls POST /api/v1/shares/links.
func (c *Client) CreateShareLink(ctx context.Context, req CreateShareLinkRequest) (*ShareLink, error) {
	if strings.TrimSpace(req.SessionID) == "" && len(req.SessionIDs) == 0 && !(strings.TrimSpace(req.ShareScope) == "project" && strings.TrimSpace(req.ProjectKey) != "") {
		return nil, errors.New("session_id, session_ids, or project_key is required")
	}
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodPost, "/api/v1/shares/links", nil, req, &raw); err != nil {
		if isUnknownRoute404(err) {
			return nil, &APIError{StatusCode: http.StatusNotImplemented, Message: errUpgradeServerV010()}
		}
		return nil, err
	}
	var wrapped struct {
		Link *ShareLink `json:"link"`
	}
	if json.Unmarshal(raw, &wrapped) == nil && wrapped.Link != nil {
		return wrapped.Link, nil
	}
	var direct ShareLink
	if err := json.Unmarshal(raw, &direct); err != nil {
		return nil, err
	}
	return &direct, nil
}

// ListShareLinks calls GET /api/v1/shares/links, returning an empty list on v0.1.0 servers.
func (c *Client) ListShareLinks(ctx context.Context, sessionID string, includeRevoked bool) (*ListShareLinksResponse, error) {
	q := url.Values{}
	if strings.TrimSpace(sessionID) != "" {
		q.Set("session_id", strings.TrimSpace(sessionID))
	}
	if includeRevoked {
		q.Set("include_revoked", "true")
	}
	var out ListShareLinksResponse
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/shares/links", q, nil, &out); err != nil {
		if isUnknownRoute404(err) {
			return &ListShareLinksResponse{Total: 0, Links: []ShareLink{}}, nil
		}
		return nil, err
	}
	if out.Links == nil && len(out.ShareLinks) > 0 {
		out.Links = out.ShareLinks
	}
	if out.Links == nil {
		out.Links = []ShareLink{}
	}
	if out.Total == 0 && len(out.Links) > 0 {
		out.Total = len(out.Links)
	}
	return &out, nil
}

// RevokeShareLink calls DELETE /api/v1/shares/links/:linkId.
func (c *Client) RevokeShareLink(ctx context.Context, linkID string) (*RevokeResponse, error) {
	id := strings.TrimSpace(linkID)
	if id == "" {
		return nil, errors.New("link_id is required")
	}
	var out RevokeResponse
	if err := c.doJSON(ctx, http.MethodDelete, "/api/v1/shares/links/"+url.PathEscape(id), nil, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) transferHTTPClient() *http.Client {
	if c == nil || c.HTTPClient == nil {
		return &http.Client{Timeout: 5 * time.Minute}
	}
	if c.HTTPClient.Timeout > 0 && c.HTTPClient.Timeout < 5*time.Minute {
		cloned := *c.HTTPClient
		cloned.Timeout = 5 * time.Minute
		return &cloned
	}
	return c.HTTPClient
}

// UploadShareArtifactResult models the response from POST /api/v1/shares/:id/artifacts.
type UploadShareArtifactResult struct {
	Artifact  *ShareArtifact `json:"artifact"`
	MCPPrompt string         `json:"mcp_prompt,omitempty"`
}

func (c *Client) uploadArtifactDetailed(ctx context.Context, path string, body io.Reader, meta UploadArtifactMeta) (*UploadShareArtifactResult, error) {
	base := strings.TrimRight(strings.TrimSpace(c.ServerURL), "/")
	if base == "" {
		return nil, ErrNoServerURL
	}
	if body == nil {
		return nil, errors.New("artifact body is required")
	}
	fileName := strings.TrimSpace(meta.FileName)
	if fileName == "" {
		return nil, errors.New("file_name is required")
	}
	mimeType := strings.TrimSpace(meta.MimeType)
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}

	q := url.Values{}
	q.Set("filename", fileName)
	q.Set("mime_type", mimeType)
	if st := strings.TrimSpace(meta.Stage); st != "" {
		q.Set("stage", st)
	}
	if note := strings.TrimSpace(meta.Note); note != "" {
		q.Set("note", note)
	}
	if meta.RoundNumber > 0 {
		q.Set("round_number", strconv.Itoa(meta.RoundNumber))
	}

	endpoint := base + path + "?" + q.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", mimeType)
	if meta.ContentSize > 0 {
		req.ContentLength = meta.ContentSize
	}
	if c.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.APIKey)
	}

	resp, err := c.transferHTTPClient().Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBody))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := strings.TrimSpace(string(data))
		var errPayload struct {
			Error   string `json:"error"`
			Message string `json:"message"`
		}
		if json.Unmarshal(data, &errPayload) == nil {
			if errPayload.Error != "" {
				msg = errPayload.Error
			} else if errPayload.Message != "" {
				msg = errPayload.Message
			}
		}
		return nil, &APIError{StatusCode: resp.StatusCode, Message: msg}
	}

	var wrapped UploadShareArtifactResult
	if json.Unmarshal(data, &wrapped) == nil && wrapped.Artifact != nil {
		return &wrapped, nil
	}
	var direct ShareArtifact
	if err := json.Unmarshal(data, &direct); err != nil {
		return nil, err
	}
	return &UploadShareArtifactResult{Artifact: &direct}, nil
}

// UploadShareArtifactDetailed streams a deliverable file to POST /api/v1/shares/:id/artifacts
// and returns both the created artifact and refreshed mcp_prompt.
func (c *Client) UploadShareArtifactDetailed(ctx context.Context, shareID string, body io.Reader, meta UploadArtifactMeta) (*UploadShareArtifactResult, error) {
	id := strings.TrimSpace(shareID)
	if id == "" {
		return nil, errors.New("share_id is required")
	}
	return c.uploadArtifactDetailed(ctx, "/api/v1/shares/"+url.PathEscape(id)+"/artifacts", body, meta)
}

// UploadShareArtifact streams a deliverable file to POST /api/v1/shares/:id/artifacts.
func (c *Client) UploadShareArtifact(ctx context.Context, shareID string, body io.Reader, meta UploadArtifactMeta) (*ShareArtifact, error) {
	res, err := c.UploadShareArtifactDetailed(ctx, shareID, body, meta)
	if err != nil {
		return nil, err
	}
	return res.Artifact, nil
}

// DownloadShareArtifact streams GET /api/v1/shares/:id/artifacts/:artifactId/download.
func (c *Client) DownloadShareArtifact(ctx context.Context, shareID, artifactID string, inline bool) (*ArtifactStream, error) {
	base := strings.TrimRight(strings.TrimSpace(c.ServerURL), "/")
	if base == "" {
		return nil, ErrNoServerURL
	}
	sid := strings.TrimSpace(shareID)
	aid := strings.TrimSpace(artifactID)
	if sid == "" || aid == "" {
		return nil, errors.New("share_id and artifact_id are required")
	}

	endpoint := base + "/api/v1/shares/" + url.PathEscape(sid) + "/artifacts/" + url.PathEscape(aid) + "/download"
	if inline {
		endpoint += "?inline=1"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	if c.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.APIKey)
	}

	resp, err := c.transferHTTPClient().Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		data, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		_ = resp.Body.Close()
		msg := strings.TrimSpace(string(data))
		var errPayload struct {
			Error   string `json:"error"`
			Message string `json:"message"`
		}
		if json.Unmarshal(data, &errPayload) == nil {
			if errPayload.Error != "" {
				msg = errPayload.Error
			} else if errPayload.Message != "" {
				msg = errPayload.Message
			}
		}
		return nil, &APIError{StatusCode: resp.StatusCode, Message: msg}
	}

	disp := resp.Header.Get("Content-Disposition")
	return &ArtifactStream{
		Body:               resp.Body,
		ContentType:        resp.Header.Get("Content-Type"),
		ContentDisposition: disp,
		ContentLength:      resp.ContentLength,
		FileName:           parseDispositionFilename(disp),
	}, nil
}

func parseDispositionFilename(disp string) string {
	if strings.TrimSpace(disp) == "" {
		return ""
	}
	_, params, err := mime.ParseMediaType(disp)
	if err != nil {
		return ""
	}
	if fn := strings.TrimSpace(params["filename"]); fn != "" {
		return fn
	}
	return ""
}

// DeleteShareArtifact calls DELETE /api/v1/shares/:id/artifacts/:artifactId.
func (c *Client) DeleteShareArtifact(ctx context.Context, shareID, artifactID string) error {
	sid := strings.TrimSpace(shareID)
	aid := strings.TrimSpace(artifactID)
	if sid == "" || aid == "" {
		return errors.New("share_id and artifact_id are required")
	}
	return c.doJSON(ctx, http.MethodDelete, "/api/v1/shares/"+url.PathEscape(sid)+"/artifacts/"+url.PathEscape(aid), nil, nil, nil)
}

// UploadShareLinkArtifact streams a deliverable file to POST /api/v1/shares/links/:id/artifacts.
func (c *Client) UploadShareLinkArtifact(ctx context.Context, linkID string, body io.Reader, meta UploadArtifactMeta) (*ShareArtifact, error) {
	id := strings.TrimSpace(linkID)
	if id == "" {
		return nil, errors.New("link_id is required")
	}
	res, err := c.uploadArtifactDetailed(ctx, "/api/v1/shares/links/"+url.PathEscape(id)+"/artifacts", body, meta)
	if err != nil {
		return nil, err
	}
	return res.Artifact, nil
}

// DeleteShareLinkArtifact calls DELETE /api/v1/shares/links/:id/artifacts/:artifactId.
func (c *Client) DeleteShareLinkArtifact(ctx context.Context, linkID, artifactID string) error {
	lid := strings.TrimSpace(linkID)
	aid := strings.TrimSpace(artifactID)
	if lid == "" || aid == "" {
		return errors.New("link_id and artifact_id are required")
	}
	return c.doJSON(ctx, http.MethodDelete, "/api/v1/shares/links/"+url.PathEscape(lid)+"/artifacts/"+url.PathEscape(aid), nil, nil, nil)
}
