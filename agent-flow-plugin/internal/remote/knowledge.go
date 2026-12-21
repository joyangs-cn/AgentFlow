package remote

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// KnowledgeNote models one Team Memory entry stored on the server.
type KnowledgeNote struct {
	ID               string   `json:"id"`
	EnterpriseID     string   `json:"enterprise_id,omitempty"`
	DepartmentID     string   `json:"department_id,omitempty"`
	ProjectKey       string   `json:"project_key,omitempty"`
	ProjectName      string   `json:"project_name,omitempty"`
	Category         string   `json:"category"`
	CategoryLabel    string   `json:"category_label,omitempty"`
	Title            string   `json:"title"`
	Summary          string   `json:"summary,omitempty"`
	Content          string   `json:"content,omitempty"`
	Tags             []string `json:"tags,omitempty"`
	SourceSessionID  string   `json:"source_session_id,omitempty"`
	SourceShareID    string   `json:"source_share_id,omitempty"`
	SourceAgentType  string   `json:"source_agent_type,omitempty"`
	AuthorUserID     int64    `json:"author_user_id,omitempty"`
	AuthorName       string   `json:"author_name,omitempty"`
	AuthorDepartment string   `json:"author_department,omitempty"`
	Visibility       string   `json:"visibility,omitempty"`
	IsPinned         bool     `json:"is_pinned"`
	Status           string   `json:"status"`
	CanManage        bool     `json:"can_manage"`
	Snippet          string   `json:"snippet,omitempty"`
	MCPPrompt        string   `json:"mcp_prompt,omitempty"`
	CreatedAt        string   `json:"created_at,omitempty"`
	UpdatedAt        string   `json:"updated_at,omitempty"`
}

// ListKnowledgeOptions configures GET /api/v1/knowledge.
type ListKnowledgeOptions struct {
	Query    string
	Project  string
	Category string
	Tag      string
	Status   string
	Limit    int
	Offset   int
}

// ListKnowledgeResponse models the response of GET /api/v1/knowledge.
type ListKnowledgeResponse struct {
	Total        int             `json:"total"`
	SearchEngine string          `json:"search_engine"`
	Items        []KnowledgeNote `json:"items"`
}

// CreateKnowledgeRequest models POST /api/v1/knowledge.
type CreateKnowledgeRequest struct {
	Title           string   `json:"title"`
	Summary         string   `json:"summary,omitempty"`
	Content         string   `json:"content,omitempty"`
	Category        string   `json:"category,omitempty"`
	Tags            []string `json:"tags,omitempty"`
	ProjectKey      string   `json:"project_key,omitempty"`
	ProjectName     string   `json:"project_name,omitempty"`
	SourceSessionID string   `json:"source_session_id,omitempty"`
	SourceShareID   string   `json:"source_share_id,omitempty"`
	SourceAgentType string   `json:"source_agent_type,omitempty"`
	Visibility      string   `json:"visibility,omitempty"`
	IsPinned        bool     `json:"is_pinned,omitempty"`
}

// UpdateKnowledgeRequest models PATCH /api/v1/knowledge/:id.
type UpdateKnowledgeRequest struct {
	Title       *string  `json:"title,omitempty"`
	Summary     *string  `json:"summary,omitempty"`
	Content     *string  `json:"content,omitempty"`
	Category    *string   `json:"category,omitempty"`
	Tags        *[]string `json:"tags,omitempty"`
	ProjectKey  *string   `json:"project_key,omitempty"`
	ProjectName *string  `json:"project_name,omitempty"`
	Visibility  *string  `json:"visibility,omitempty"`
	IsPinned    *bool    `json:"is_pinned,omitempty"`
	Status      *string  `json:"status,omitempty"`
}

// GlobalSearchOptions configures GET /api/v1/search.
type GlobalSearchOptions struct {
	Query    string
	Types    string
	Project  string
	Employee string
	Agent    string
	Category string
	Days     int
	Limit    int
	MineOnly bool
}

// GlobalSearchResponse models the response of GET /api/v1/search.
type GlobalSearchResponse struct {
	Query        string `json:"query"`
	SearchEngine string `json:"search_engine"`
	Knowledge    struct {
		Total int             `json:"total"`
		Items []KnowledgeNote `json:"items"`
	} `json:"knowledge"`
	Events struct {
		Total int              `json:"total"`
		Items []map[string]any `json:"items"`
	} `json:"events"`
	Shares struct {
		Total int              `json:"total"`
		Items []map[string]any `json:"items"`
	} `json:"shares"`
}

// GlobalSearch calls GET /api/v1/search.
func (c *Client) GlobalSearch(ctx context.Context, opts GlobalSearchOptions) (*GlobalSearchResponse, error) {
	q := url.Values{}
	if v := strings.TrimSpace(opts.Query); v != "" {
		q.Set("q", v)
	}
	if v := strings.TrimSpace(opts.Types); v != "" {
		q.Set("types", v)
	}
	if v := strings.TrimSpace(opts.Project); v != "" {
		q.Set("project", v)
	}
	if v := strings.TrimSpace(opts.Employee); v != "" {
		q.Set("employee", v)
	}
	if v := strings.TrimSpace(opts.Agent); v != "" {
		q.Set("agent", v)
	}
	if v := strings.TrimSpace(opts.Category); v != "" {
		q.Set("category", v)
	}
	if opts.Days > 0 {
		q.Set("days", strconv.Itoa(opts.Days))
	}
	if opts.Limit > 0 {
		q.Set("limit", strconv.Itoa(opts.Limit))
	}
	if opts.MineOnly {
		q.Set("mine_only", "1")
	}
	var out GlobalSearchResponse
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/search", q, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// ListKnowledgeNotes calls GET /api/v1/knowledge.
func (c *Client) ListKnowledgeNotes(ctx context.Context, opts ListKnowledgeOptions) (*ListKnowledgeResponse, error) {
	q := url.Values{}
	if v := strings.TrimSpace(opts.Query); v != "" {
		q.Set("q", v)
	}
	if v := strings.TrimSpace(opts.Project); v != "" {
		q.Set("project", v)
	}
	if v := strings.TrimSpace(opts.Category); v != "" {
		q.Set("category", v)
	}
	if v := strings.TrimSpace(opts.Tag); v != "" {
		q.Set("tag", v)
	}
	if v := strings.TrimSpace(opts.Status); v != "" {
		q.Set("status", v)
	}
	if opts.Limit > 0 {
		q.Set("limit", strconv.Itoa(opts.Limit))
	}
	if opts.Offset > 0 {
		q.Set("offset", strconv.Itoa(opts.Offset))
	}
	var out ListKnowledgeResponse
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/knowledge", q, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// GetKnowledgeNote calls GET /api/v1/knowledge/:id.
func (c *Client) GetKnowledgeNote(ctx context.Context, id string) (*KnowledgeNote, error) {
	cleanID := strings.TrimSpace(id)
	if cleanID == "" {
		return nil, errors.New("knowledge note id is required")
	}
	var wrapped struct {
		Note KnowledgeNote `json:"note"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/knowledge/"+url.PathEscape(cleanID), nil, nil, &wrapped); err != nil {
		return nil, err
	}
	return &wrapped.Note, nil
}

// CreateKnowledgeNote calls POST /api/v1/knowledge.
func (c *Client) CreateKnowledgeNote(ctx context.Context, req CreateKnowledgeRequest) (*KnowledgeNote, error) {
	if strings.TrimSpace(req.Title) == "" && strings.TrimSpace(req.SourceShareID) == "" {
		return nil, errors.New("title or source_share_id is required")
	}
	var wrapped struct {
		OK   bool          `json:"ok"`
		Note KnowledgeNote `json:"note"`
	}
	if err := c.doJSON(ctx, http.MethodPost, "/api/v1/knowledge", nil, req, &wrapped); err != nil {
		return nil, err
	}
	return &wrapped.Note, nil
}

// UpdateKnowledgeNote calls PATCH /api/v1/knowledge/:id.
func (c *Client) UpdateKnowledgeNote(ctx context.Context, id string, req UpdateKnowledgeRequest) (*KnowledgeNote, error) {
	cleanID := strings.TrimSpace(id)
	if cleanID == "" {
		return nil, errors.New("knowledge note id is required")
	}
	var wrapped struct {
		OK   bool          `json:"ok"`
		Note KnowledgeNote `json:"note"`
	}
	if err := c.doJSON(ctx, http.MethodPatch, "/api/v1/knowledge/"+url.PathEscape(cleanID), nil, req, &wrapped); err != nil {
		return nil, err
	}
	return &wrapped.Note, nil
}

// DeleteKnowledgeNote calls DELETE /api/v1/knowledge/:id.
func (c *Client) DeleteKnowledgeNote(ctx context.Context, id string, hard bool) error {
	cleanID := strings.TrimSpace(id)
	if cleanID == "" {
		return errors.New("knowledge note id is required")
	}
	q := url.Values{}
	if hard {
		q.Set("hard", "true")
	}
	var out map[string]any
	return c.doJSON(ctx, http.MethodDelete, "/api/v1/knowledge/"+url.PathEscape(cleanID), q, nil, &out)
}
