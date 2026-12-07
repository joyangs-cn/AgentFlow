package model

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"
)

// AgentType identifies a supported coding agent host.
type AgentType string

const (
	AgentClaude      AgentType = "claude-code"
	AgentCodex       AgentType = "codex"
	AgentAntigravity AgentType = "antigravity"
	AgentWorkBuddy   AgentType = "workbuddy"
	AgentCursor      AgentType = "cursor"
)

// HookEvent identifies the normalized lifecycle event.
type HookEvent string

const (
	EventPromptSubmit HookEvent = "prompt_submit"
	EventTurnComplete HookEvent = "turn_complete"
	EventSessionEnd   HookEvent = "session_end"
)

const (
	MaxPromptRunes      = 4000
	MaxResponseRunes    = 4000
	MaxWorkSummaryRunes = 160
)

// Employee identifies the user generating agent activity.
type Employee struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Email      string `json:"email"`
	Department string `json:"department"`
	Org        string `json:"org,omitempty"`
}

// Project identifies the workspace/repository context for an event.
type Project struct {
	Key           string `json:"key"`
	Name          string `json:"name"`
	WorkspacePath string `json:"workspace_path"`
	GitRepo       string `json:"git_repo"`
	GitBranch     string `json:"git_branch"`
}

// TokenUsage captures normalized token counts for a turn.
type TokenUsage struct {
	InputTokens         int64 `json:"input_tokens"`
	OutputTokens        int64 `json:"output_tokens"`
	CacheReadTokens     int64 `json:"cache_read_tokens"`
	CacheCreationTokens int64 `json:"cache_creation_tokens"`
	ReasoningTokens     int64 `json:"reasoning_tokens"`
	TotalTokens         int64 `json:"total_tokens"`
}

// Normalize ensures TotalTokens is populated if component counts exist.
func (t *TokenUsage) Normalize() {
	if t.InputTokens < 0 {
		t.InputTokens = 0
	}
	if t.OutputTokens < 0 {
		t.OutputTokens = 0
	}
	if t.CacheReadTokens < 0 {
		t.CacheReadTokens = 0
	}
	if t.CacheCreationTokens < 0 {
		t.CacheCreationTokens = 0
	}
	if t.ReasoningTokens < 0 {
		t.ReasoningTokens = 0
	}
	if t.TotalTokens <= 0 {
		t.TotalTokens = t.InputTokens + t.OutputTokens + t.CacheReadTokens + t.CacheCreationTokens + t.ReasoningTokens
	}
}

// Add accumulates another TokenUsage into this one.
func (t *TokenUsage) Add(other TokenUsage) {
	t.InputTokens += other.InputTokens
	t.OutputTokens += other.OutputTokens
	t.CacheReadTokens += other.CacheReadTokens
	t.CacheCreationTokens += other.CacheCreationTokens
	t.ReasoningTokens += other.ReasoningTokens
	t.TotalTokens += other.TotalTokens
}

// Event is the unified reporting payload for POST /api/v1/events/batch.
type Event struct {
	EventUID        string         `json:"event_uid"`
	AgentType       AgentType      `json:"agent_type"`
	HookEvent       HookEvent      `json:"hook_event"`
	SessionID       string         `json:"session_id"`
	TurnID          string         `json:"turn_id"`
	Timestamp       string         `json:"timestamp"`
	OrgSlug         string         `json:"org_slug,omitempty"`
	Employee        Employee       `json:"employee"`
	Project         Project        `json:"project"`
	Model           string         `json:"model"`
	Prompt          string         `json:"prompt"`
	ResponseSummary string         `json:"response_summary"`
	WorkSummary     string         `json:"work_summary"`
	Tokens          TokenUsage     `json:"tokens"`
	ToolsUsed       []string       `json:"tools_used"`
	FilesTouched    []string       `json:"files_touched"`
	DurationMs      int64          `json:"duration_ms"`
	Status          string         `json:"status"`
	RawMeta         map[string]any `json:"raw_meta"`
}

// BatchRequest wraps events for POST /api/v1/events/batch.
type BatchRequest struct {
	Events []Event `json:"events"`
}

// NewEventUID generates a globally unique identifier for an event.
func NewEventUID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("evt_%d_%s", time.Now().UTC().UnixNano(), hex.EncodeToString(b[:]))
}

// TruncateRunes truncates s to at most maxRunes Unicode code points.
func TruncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 || s == "" {
		if maxRunes <= 0 {
			return ""
		}
		return s
	}
	if utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	count := 0
	for idx := range s {
		if count == maxRunes {
			return s[:idx]
		}
		count++
	}
	return s
}

// BuildWorkSummary extracts a concise one-line summary (<=160 runes).
func BuildWorkSummary(hookEvent HookEvent, prompt, response string, tools []string) string {
	candidate := firstNonEmptyLine(response)
	if candidate == "" {
		candidate = firstNonEmptyLine(prompt)
	}
	if candidate == "" && len(tools) > 0 {
		candidate = "Used tools: " + strings.Join(tools, ", ")
	}
	if candidate == "" {
		switch hookEvent {
		case EventPromptSubmit:
			candidate = "Submitted prompt"
		case EventSessionEnd:
			candidate = "Session ended"
		default:
			candidate = "Completed agent turn"
		}
	}
	return TruncateRunes(collapseWhitespace(candidate), MaxWorkSummaryRunes)
}

func firstNonEmptyLine(s string) string {
	for _, line := range strings.Split(s, "\n") {
		trimmed := strings.TrimSpace(line)
		trimmed = strings.TrimLeft(trimmed, "#*-•> ")
		trimmed = strings.TrimSpace(trimmed)
		if trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func collapseWhitespace(s string) string {
	return strings.Join(strings.Fields(s), " ")
}
