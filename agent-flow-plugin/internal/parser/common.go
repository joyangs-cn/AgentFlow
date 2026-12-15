package parser

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/model"
	"modelreporter/agent-flow/internal/project"
	"modelreporter/agent-flow/internal/redact"
	"modelreporter/agent-flow/internal/state"
)

var utf8BOM = []byte{0xEF, 0xBB, 0xBF}

var (
	antigravityMetaRe       = regexp.MustCompile(`(?is)<ADDITIONAL_METADATA>.*?</ADDITIONAL_METADATA>`)
	antigravityUserReqRe    = regexp.MustCompile(`(?is)<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>`)
	antigravityTagCleanupRe = regexp.MustCompile(`(?i)</?(?:USER_REQUEST|ADDITIONAL_METADATA)>`)

	workbuddyInjectedRe   = regexp.MustCompile(`(?is)<(?:system-reminder|system_instruction|local-command-caveat|cb_summary)(?:\s[^>]*)?>.*?</(?:system-reminder|system_instruction|local-command-caveat|cb_summary)>`)
	workbuddyUserQueryRe  = regexp.MustCompile(`(?is)<user_query(?:\s[^>]*)?>\s*(.*?)\s*</user_query>`)
	workbuddyTagCleanupRe = regexp.MustCompile(`(?i)</?user_query(?:\s[^>]*)?>`)

	claudeInjectedRe     = regexp.MustCompile(`(?is)<(?:local-command-caveat|local-command-stdout|system-reminder)(?:\s[^>]*)?>.*?</(?:local-command-caveat|local-command-stdout|system-reminder)>`)
	claudeCommandBlockRe = regexp.MustCompile(`(?is)<(?:command-name|command-message|command-args)(?:\s[^>]*)?>.*?</(?:command-name|command-message|command-args)>`)
)

// Options configures a single hook parse invocation.
type Options struct {
	Agent          model.AgentType
	RawEvent       string
	Stdin          []byte
	Config         config.Config
	StateStore     *state.Store
	Now            func() time.Time
	UserHome       string // optional user home override for metadata lookup
	AgentConfigDir string // optional agent config directory override (from policy.AgentOverrides)
}

// ParseResult contains the normalized event (if one should be queued) and strict stdout JSON.
type ParseResult struct {
	Event      *model.Event
	Emit       bool
	StdoutJSON string
	StateKey   string
}

// StripBOM removes a leading UTF-8 byte order mark if present.
func StripBOM(b []byte) []byte {
	return bytes.TrimPrefix(b, utf8BOM)
}

// StdoutFor returns the strict stdout JSON required by each host agent and hook event.
func StdoutFor(agent model.AgentType, rawEvent string) string {
	ev := strings.TrimSpace(rawEvent)
	switch agent {
	case model.AgentAntigravity:
		if strings.EqualFold(ev, "Stop") {
			return `{"decision":"allow"}`
		}
		return `{}`
	case model.AgentCursor:
		if strings.EqualFold(ev, "beforeSubmitPrompt") || strings.EqualFold(ev, "before_submit_prompt") {
			return `{"continue":true}`
		}
		return `{}`
	default:
		return `{}`
	}
}

// Parse decodes stdin hook JSON for the given agent, reads incremental transcript updates,
// redacts sensitive data, detects project context, and returns the unified Event and stdout JSON.
func Parse(opts Options) (ParseResult, error) {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	now := nowFn().UTC()

	cleanStdin := bytes.TrimSpace(StripBOM(opts.Stdin))
	payload := map[string]any{}
	var decodeErr error
	if len(cleanStdin) > 0 {
		if err := json.Unmarshal(cleanStdin, &payload); err != nil {
			decodeErr = err
		}
	}

	rawEvent := strings.TrimSpace(opts.RawEvent)
	if rawEvent == "" {
		rawEvent = firstStr(payload, "hook_event_name", "hookEventName", "event", "hook_event", "eventName")
	}

	stdout := StdoutFor(opts.Agent, rawEvent)
	res := ParseResult{
		Emit:       true,
		StdoutJSON: stdout,
	}

	if decodeErr != nil {
		return ParseResult{Emit: false, StdoutJSON: stdout}, decodeErr
	}

	switch opts.Agent {
	case model.AgentClaude:
		err := parseClaude(opts, rawEvent, payload, now, &res)
		return res, err
	case model.AgentCodex:
		err := parseCodex(opts, rawEvent, payload, now, &res)
		return res, err
	case model.AgentAntigravity:
		err := parseAntigravity(opts, rawEvent, payload, now, &res)
		return res, err
	case model.AgentWorkBuddy:
		err := parseWorkBuddy(opts, rawEvent, payload, now, &res)
		return res, err
	case model.AgentCursor:
		err := parseCursor(opts, rawEvent, payload, now, &res)
		return res, err
	default:
		return ParseResult{Emit: false, StdoutJSON: stdout}, fmt.Errorf("unsupported agent: %s", opts.Agent)
	}
}

func normalizeHookEvent(rawEvent string) model.HookEvent {
	switch strings.ToLower(strings.TrimSpace(rawEvent)) {
	case "userpromptsubmit", "user_prompt_submit", "preinvocation", "pre_invocation", "beforesubmitprompt", "before_submit_prompt", "prompt_submit":
		return model.EventPromptSubmit
	case "sessionend", "session_end":
		return model.EventSessionEnd
	case "stop", "afteragentresponse", "after_agent_response", "turn_complete":
		return model.EventTurnComplete
	default:
		return model.EventTurnComplete
	}
}

func finalizeEvent(
	agent model.AgentType,
	hookEvent model.HookEvent,
	sessionID string,
	turnID string,
	workspacePath string,
	modelName string,
	prompt string,
	response string,
	tokens model.TokenUsage,
	toolsUsed []string,
	filesTouched []string,
	durationMs int64,
	status string,
	rawMeta map[string]any,
	cfg config.Config,
	now time.Time,
) *model.Event {
	return finalizeEventWithProject(
		agent, hookEvent, sessionID, turnID, workspacePath, modelName,
		prompt, response, tokens, toolsUsed, filesTouched, durationMs, status, rawMeta, cfg, now, nil,
	)
}

func finalizeEventWithProject(
	agent model.AgentType,
	hookEvent model.HookEvent,
	sessionID string,
	turnID string,
	workspacePath string,
	modelName string,
	prompt string,
	response string,
	tokens model.TokenUsage,
	toolsUsed []string,
	filesTouched []string,
	durationMs int64,
	status string,
	rawMeta map[string]any,
	cfg config.Config,
	now time.Time,
	preResolvedProject *model.Project,
) *model.Event {
	tokens.Normalize()

	cleanPrompt := model.TruncateRunes(redact.Text(strings.TrimSpace(prompt)), model.MaxPromptRunes)
	cleanResp := model.TruncateRunes(redact.Text(strings.TrimSpace(response)), model.MaxResponseRunes)

	if toolsUsed == nil {
		toolsUsed = []string{}
	}
	if filesTouched == nil {
		filesTouched = []string{}
	}
	if rawMeta == nil {
		rawMeta = map[string]any{}
	}
	if status == "" {
		switch hookEvent {
		case model.EventPromptSubmit:
			status = "submitted"
		case model.EventSessionEnd:
			status = "ended"
		default:
			status = "completed"
		}
	}

	emp := cfg.Employee
	if emp.Org == "" && cfg.Org != "" {
		emp.Org = cfg.Org
	}
	var resolvedProj model.Project
	if preResolvedProject != nil {
		resolvedProj = *preResolvedProject
	} else {
		if strings.TrimSpace(workspacePath) != "" {
			workspacePath = DecodeFileURI(workspacePath)
		}
		resolvedProj = project.Detect(workspacePath)
	}

	return &model.Event{
		EventUID:        model.NewEventUID(),
		AgentType:       agent,
		HookEvent:       hookEvent,
		SessionID:       sessionID,
		TurnID:          turnID,
		Timestamp:       now.UTC().Format(time.RFC3339),
		OrgSlug:         cfg.Org,
		Employee:        emp,
		Project:         resolvedProj,
		Model:           strings.TrimSpace(modelName),
		Prompt:          cleanPrompt,
		ResponseSummary: cleanResp,
		WorkSummary:     model.BuildWorkSummary(hookEvent, cleanPrompt, cleanResp, toolsUsed),
		Tokens:          tokens,
		ToolsUsed:       toolsUsed,
		FilesTouched:    filesTouched,
		DurationMs:      durationMs,
		Status:          status,
		RawMeta:         rawMeta,
	}
}

func loadState(store *state.Store, agent model.AgentType, key string) state.SessionState {
	if store == nil || key == "" {
		return state.SessionState{}
	}
	st, err := store.Load(agent, key)
	if err != nil {
		return state.SessionState{}
	}
	return st
}

func saveState(store *state.Store, agent model.AgentType, key string, st state.SessionState) {
	if store == nil || key == "" {
		return
	}
	_ = store.Save(agent, key, st)
}

func stateKey(sessionID, transcriptPath string) string {
	if strings.TrimSpace(sessionID) != "" {
		return strings.TrimSpace(sessionID)
	}
	return strings.TrimSpace(transcriptPath)
}

// readTranscriptDelta reads complete JSONL lines from transcriptPath starting at prevOffset.
func readTranscriptDelta(path string, prevOffset int64) ([][]byte, int64, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil, prevOffset, nil
	}
	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, prevOffset, nil
		}
		return nil, prevOffset, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return nil, prevOffset, err
	}
	size := info.Size()
	offset := prevOffset
	if offset < 0 || size < offset {
		offset = 0
	}
	if size == offset {
		return nil, offset, nil
	}

	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return nil, prevOffset, err
	}
	data, err := io.ReadAll(f)
	if err != nil {
		return nil, prevOffset, err
	}

	var lines [][]byte
	consumed := 0
	pos := 0
	for pos < len(data) {
		nl := bytes.IndexByte(data[pos:], '\n')
		if nl < 0 {
			tail := bytes.TrimSpace(StripBOM(data[pos:]))
			if len(tail) > 0 && json.Valid(tail) {
				lines = append(lines, tail)
				consumed = len(data)
			}
			break
		}
		line := bytes.TrimSpace(StripBOM(data[pos : pos+nl]))
		if len(line) > 0 {
			lines = append(lines, line)
		}
		pos += nl + 1
		consumed = pos
	}

	return lines, offset + int64(consumed), nil
}

func cleanAntigravityPrompt(s string) string {
	if s == "" {
		return ""
	}
	cleaned := antigravityMetaRe.ReplaceAllString(s, "")
	if m := antigravityUserReqRe.FindStringSubmatch(cleaned); len(m) == 2 {
		cleaned = m[1]
	} else {
		cleaned = antigravityTagCleanupRe.ReplaceAllString(cleaned, "")
	}
	return strings.TrimSpace(cleaned)
}

func cleanWorkBuddyPrompt(s string) string {
	if s == "" {
		return ""
	}
	cleaned := workbuddyInjectedRe.ReplaceAllString(s, "")
	if m := workbuddyUserQueryRe.FindStringSubmatch(cleaned); len(m) == 2 {
		cleaned = m[1]
	} else {
		cleaned = workbuddyTagCleanupRe.ReplaceAllString(cleaned, "")
	}
	return strings.TrimSpace(cleaned)
}

func cleanClaudePrompt(s string) string {
	if s == "" {
		return ""
	}
	cleaned := claudeInjectedRe.ReplaceAllString(s, "")
	if strings.TrimSpace(claudeCommandBlockRe.ReplaceAllString(cleaned, "")) == "" {
		return ""
	}
	return strings.TrimSpace(cleaned)
}

func extractUsage(m map[string]any) model.TokenUsage {
	if m == nil {
		return model.TokenUsage{}
	}
	return model.TokenUsage{
		InputTokens:         firstInt64(m, "input_tokens", "inputTokens", "prompt_tokens", "promptTokens"),
		OutputTokens:        firstInt64(m, "output_tokens", "outputTokens", "completion_tokens", "completionTokens"),
		CacheReadTokens:     firstInt64(m, "cache_read_tokens", "cache_read_input_tokens", "cached_input_tokens", "cacheReadTokens", "cacheReadInputTokens"),
		CacheCreationTokens: firstInt64(m, "cache_creation_tokens", "cache_creation_input_tokens", "cache_write_input_tokens", "cacheCreationTokens", "cacheCreationInputTokens"),
		ReasoningTokens:     firstInt64(m, "reasoning_tokens", "reasoning_output_tokens", "reasoningTokens", "reasoningOutputTokens"),
		TotalTokens:         firstInt64(m, "total_tokens", "totalTokens"),
	}
}

func hasAnyToken(u model.TokenUsage) bool {
	return u.InputTokens > 0 ||
		u.OutputTokens > 0 ||
		u.CacheReadTokens > 0 ||
		u.CacheCreationTokens > 0 ||
		u.ReasoningTokens > 0 ||
		u.TotalTokens > 0
}

func extractFilesFromValue(v any, files *[]string) {
	switch val := v.(type) {
	case string:
		trimmed := strings.TrimSpace(val)
		if strings.HasPrefix(trimmed, "{") {
			var parsed map[string]any
			if json.Unmarshal([]byte(trimmed), &parsed) == nil {
				extractFilesFromValue(parsed, files)
			}
		}
	case map[string]any:
		for _, key := range []string{"file_path", "filePath", "path", "TargetFile", "target_file", "AbsolutePath", "notebook_path", "file"} {
			if s := strVal(val[key]); s != "" {
				addUnique(files, s)
			}
		}
		for _, key := range []string{"paths", "files", "TargetFiles"} {
			if arr, ok := val[key].([]any); ok {
				for _, item := range arr {
					if s := strVal(item); s != "" {
						addUnique(files, s)
					}
				}
			}
		}
	}
}

func addUnique(dst *[]string, item string) {
	item = strings.TrimSpace(item)
	if item == "" {
		return
	}
	for _, existing := range *dst {
		if existing == item {
			return
		}
	}
	*dst = append(*dst, item)
}

func strVal(v any) string {
	s, ok := v.(string)
	if !ok {
		return ""
	}
	return strings.TrimSpace(s)
}

func firstStr(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if s := strVal(m[k]); s != "" {
			return s
		}
	}
	return ""
}

func mapVal(m map[string]any, keys ...string) map[string]any {
	for _, k := range keys {
		if sub, ok := m[k].(map[string]any); ok && sub != nil {
			return sub
		}
	}
	return nil
}

func firstSliceStr(m map[string]any, keys ...string) []string {
	for _, k := range keys {
		switch arr := m[k].(type) {
		case []string:
			if len(arr) > 0 {
				return arr
			}
		case []any:
			var out []string
			for _, item := range arr {
				if s := strVal(item); s != "" {
					out = append(out, s)
				}
			}
			if len(out) > 0 {
				return out
			}
		}
	}
	return nil
}

func int64Val(v any) (int64, bool) {
	switch n := v.(type) {
	case float64:
		return int64(n), true
	case int64:
		return n, true
	case int:
		return int64(n), true
	case json.Number:
		i, err := n.Int64()
		return i, err == nil
	default:
		return 0, false
	}
}

func firstInt64(m map[string]any, keys ...string) int64 {
	for _, k := range keys {
		if v, ok := int64Val(m[k]); ok {
			return v
		}
	}
	return 0
}
