package sync

import (
	"fmt"
	"os"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/installer"
	"modelreporter/agent-flow/internal/model"
	"modelreporter/agent-flow/internal/policy"
	"modelreporter/agent-flow/internal/queue"
	"modelreporter/agent-flow/internal/redact"
	"modelreporter/agent-flow/internal/state"
)

// SubagentPreviewSummary summarizes one folded subagent's activity inside LocalSessionPreview.
type SubagentPreviewSummary struct {
	SubagentKey   string   `json:"subagent_key,omitempty"`
	SubagentName  string   `json:"subagent_name"`
	Model         string   `json:"model,omitempty"`
	TurnCount     int      `json:"turn_count"`
	TotalTokens   int64    `json:"total_tokens"`
	ToolsUsed     []string `json:"tools_used,omitempty"`
	LatestSummary string   `json:"latest_summary,omitempty"`
}

// LocalSessionPreview pairs a LocalSessionItem with its redacted root turns and subagent summaries.
type LocalSessionPreview struct {
	Session           LocalSessionItem         `json:"session"`
	Turns             []model.Event            `json:"turns"`
	SubagentSummaries []SubagentPreviewSummary `json:"subagent_summaries,omitempty"`
}

// PreviewSessionResult is an alias for LocalSessionPreview.
type PreviewSessionResult = LocalSessionPreview

// SyncSelectedOptions configures selective manual synchronization for specific session keys.
type SyncSelectedOptions struct {
	ScanOptions
	SessionKeys       []string `json:"session_keys"`
	CustomRedactTerms []string `json:"custom_redact_terms,omitempty"`
}

// SyncAllOptions configures scanning and syncing all eligible local sessions within the window.
type SyncAllOptions struct {
	ScanOptions
	CustomRedactTerms []string `json:"custom_redact_terms,omitempty"`
}

func agentToTarget(agent model.AgentType) (installer.Target, bool) {
	switch agent {
	case model.AgentClaude:
		return installer.TargetClaude, true
	case model.AgentCodex:
		return installer.TargetCodex, true
	case model.AgentAntigravity:
		return installer.TargetAntigravity, true
	case model.AgentWorkBuddy:
		return installer.TargetWorkBuddy, true
	case model.AgentCursor:
		return installer.TargetCursor, true
	default:
		return "", false
	}
}

func targetsForSessionKeys(base []installer.Target, keys []string) []installer.Target {
	if len(base) > 0 || len(keys) == 0 {
		return base
	}
	seen := make(map[installer.Target]bool)
	var out []installer.Target
	for _, k := range keys {
		ag, _, ok := strings.Cut(strings.TrimSpace(k), ":")
		if !ok {
			return nil
		}
		t, valid := agentToTarget(model.AgentType(ag))
		if !valid {
			return nil
		}
		if !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}
	return out
}

func applyRedactionToEvent(ev model.Event, terms []string) model.Event {
	ev.Prompt = redact.TextWithTerms(ev.Prompt, terms)
	ev.ResponseSummary = redact.TextWithTerms(ev.ResponseSummary, terms)
	ev.WorkSummary = model.BuildWorkSummary(ev.HookEvent, ev.Prompt, ev.ResponseSummary, ev.ToolsUsed)
	return ev
}

func isPlaceholderWorkSummary(ws string) bool {
	trimmed := strings.TrimSpace(ws)
	return trimmed == "Submitted prompt" ||
		trimmed == "Completed agent turn" ||
		trimmed == "Session ended" ||
		strings.HasPrefix(trimmed, "Used tools: ")
}

func rawMetaStr(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	if v, ok := m[key].(string); ok {
		return strings.TrimSpace(v)
	}
	return ""
}

func isSubagentEventForPreview(ev model.Event, rootSessionID string) bool {
	if ev.SessionID != "" && rootSessionID != "" && ev.SessionID != rootSessionID {
		return true
	}
	return rawMetaStr(ev.RawMeta, "subagent_name") != "" ||
		rawMetaStr(ev.RawMeta, "subagent_session_id") != "" ||
		rawMetaStr(ev.RawMeta, "parent_conversation_id") != "" ||
		rawMetaStr(ev.RawMeta, "parent_thread_id") != ""
}

func appendUniqueStr(dst []string, items []string) []string {
	for _, it := range items {
		t := strings.TrimSpace(it)
		if t == "" {
			continue
		}
		found := false
		for _, existing := range dst {
			if existing == t {
				found = true
				break
			}
		}
		if !found {
			dst = append(dst, t)
		}
	}
	return dst
}

// PreviewLocalSession locates sessionKey locally and returns its metadata, clean root turns,
// and folded subagent summaries with built-in and custom redaction terms applied.
func PreviewLocalSession(opts ScanOptions, sessionKey string, customRedactTerms []string) (*LocalSessionPreview, error) {
	key := strings.TrimSpace(sessionKey)
	if key == "" {
		return nil, fmt.Errorf("session_key is required")
	}

	opts.Targets = targetsForSessionKeys(opts.Targets, []string{key})
	_, scanned, err := scanAllLocalSessionsFiltered(opts, []string{key})
	if err != nil {
		return nil, err
	}

	pol, _ := policy.LoadFrom(opts.HomeDir)
	terms := customRedactTerms
	if terms == nil {
		terms = pol.CustomRedactTerms
	}

	for _, s := range scanned {
		if s.Item.SessionKey != key {
			continue
		}
		var rootTurns []model.Event
		var subagentTurns []model.Event
		subMap := make(map[string]*SubagentPreviewSummary)
		var subOrder []string

		for _, ev := range s.Events {
			redacted := applyRedactionToEvent(ev, terms)
			if strings.TrimSpace(redacted.ResponseSummary) == "" && isPlaceholderWorkSummary(redacted.WorkSummary) {
				redacted.WorkSummary = ""
			}

			if isSubagentEventForPreview(redacted, s.Item.SessionID) {
				subagentTurns = append(subagentTurns, redacted)
				subKey := rawMetaStr(redacted.RawMeta, "subagent_session_id")
				if subKey == "" && redacted.SessionID != s.Item.SessionID {
					subKey = redacted.SessionID
				}
				subName := rawMetaStr(redacted.RawMeta, "subagent_name")
				if subKey == "" {
					subKey = subName
				}
				if subKey == "" {
					subKey = "subagent"
				}
				if subName == "" {
					subName = subKey
				}

				grp, exists := subMap[subKey]
				if !exists {
					grp = &SubagentPreviewSummary{
						SubagentKey:  subKey,
						SubagentName: subName,
					}
					subMap[subKey] = grp
					subOrder = append(subOrder, subKey)
				} else if grp.SubagentName == grp.SubagentKey && subName != subKey {
					grp.SubagentName = subName
				}
				grp.TurnCount++
				grp.TotalTokens += redacted.Tokens.TotalTokens
				if strings.TrimSpace(redacted.Model) != "" {
					grp.Model = strings.TrimSpace(redacted.Model)
				}
				grp.ToolsUsed = appendUniqueStr(grp.ToolsUsed, redacted.ToolsUsed)
				if resp := strings.TrimSpace(redacted.ResponseSummary); resp != "" {
					grp.LatestSummary = model.TruncateRunes(strings.Join(strings.Fields(resp), " "), model.MaxWorkSummaryRunes)
				} else if ws := strings.TrimSpace(redacted.WorkSummary); ws != "" && !isPlaceholderWorkSummary(ws) {
					grp.LatestSummary = ws
				}
				continue
			}

			rootTurns = append(rootTurns, redacted)
		}

		turns := rootTurns
		if len(turns) == 0 {
			for _, ev := range subagentTurns {
				if strings.TrimSpace(ev.Prompt) != "" || strings.TrimSpace(ev.ResponseSummary) != "" {
					turns = append(turns, ev)
				}
			}
		}
		if turns == nil {
			turns = []model.Event{}
		}

		subSummaries := make([]SubagentPreviewSummary, 0, len(subOrder))
		for _, k := range subOrder {
			subSummaries = append(subSummaries, *subMap[k])
		}

		item := s.Item
		item.Title = redact.TextWithTerms(item.Title, terms)
		item.FirstPrompt = redact.TextWithTerms(item.FirstPrompt, terms)
		item.LatestSummary = redact.TextWithTerms(item.LatestSummary, terms)
		if isPlaceholderWorkSummary(item.LatestSummary) {
			item.LatestSummary = ""
		}
		return &LocalSessionPreview{
			Session:           item,
			Turns:             turns,
			SubagentSummaries: subSummaries,
		}, nil
	}

	return nil, fmt.Errorf("session %s: %w", key, os.ErrNotExist)
}

// SyncSelectedSessions syncs ONLY sessions matching opts.SessionKeys, applies redact.TextWithTerms,
// enqueues deterministic events to queue.Queue, updates state.Store only for selected sessions,
// and marks policy.SessionDecisions[key] as DecisionAllow (DeletedRemote=false).
func SyncSelectedSessions(opts SyncSelectedOptions) (Summary, error) {
	win, err := resolveScanWindow(opts.ScanOptions)
	if err != nil {
		return Summary{}, err
	}

	selectedSet := make(map[string]bool)
	selectedKeys := make([]string, 0, len(opts.SessionKeys))
	for _, raw := range opts.SessionKeys {
		k := strings.TrimSpace(raw)
		if k != "" && !selectedSet[k] {
			selectedSet[k] = true
			selectedKeys = append(selectedKeys, k)
		}
	}

	summary := Summary{
		Days:    win.days,
		ByAgent: make(map[model.AgentType]AgentStats),
	}
	if len(selectedSet) == 0 {
		return summary, nil
	}

	scanOpts := opts.ScanOptions
	scanOpts.Targets = targetsForSessionKeys(scanOpts.Targets, selectedKeys)
	_, scanned, err := scanAllLocalSessionsFiltered(scanOpts, selectedKeys)
	if err != nil {
		return Summary{}, err
	}

	return persistScannedSessions(opts.HomeDir, win.days, scanned, opts.CustomRedactTerms, opts.Now, func(sess scannedSession, _ policy.Policy) bool {
		return selectedSet[sess.Item.SessionKey]
	})
}

// SyncAllLocalSessions scans recent local sessions across enabled agents, skips denied,
// remote-deleted, and already-synced sessions, redacts and enqueues events, and marks them allowed.
func SyncAllLocalSessions(opts SyncAllOptions) (Summary, error) {
	scanOpts := opts.ScanOptions
	if scanOpts.Days <= 0 && strings.TrimSpace(scanOpts.StartDate) == "" && strings.TrimSpace(scanOpts.EndDate) == "" {
		scanOpts.Days = DefaultDays
	}
	win, err := resolveScanWindow(scanOpts)
	if err != nil {
		return Summary{}, err
	}

	pol, err := policy.LoadFrom(scanOpts.HomeDir)
	if err != nil {
		return Summary{}, err
	}

	if len(scanOpts.Targets) == 0 {
		allTargets := installer.AllTargets()
		enabled := make([]installer.Target, 0, len(allTargets))
		for _, target := range allTargets {
			if !pol.IsAgentDisabled(string(target)) {
				enabled = append(enabled, target)
			}
		}
		if len(enabled) == 0 {
			return Summary{
				Days:    win.days,
				ByAgent: make(map[model.AgentType]AgentStats),
			}, nil
		}
		scanOpts.Targets = enabled
	}

	_, scanned, err := scanAllLocalSessions(scanOpts)
	if err != nil {
		return Summary{}, err
	}

	return persistScannedSessions(scanOpts.HomeDir, win.days, scanned, opts.CustomRedactTerms, scanOpts.Now, func(sess scannedSession, curPol policy.Policy) bool {
		if len(sess.Events) == 0 || sess.Item.SyncStatus == "synced" {
			return false
		}
		if sess.Item.PolicyDecision == string(policy.DecisionDeny) {
			return false
		}
		if curPol.SessionDecisions != nil {
			if sd, ok := curPol.SessionDecisions[sess.Item.SessionKey]; ok && (sd.Decision == policy.DecisionDeny || sd.DeletedRemote) {
				return false
			}
		}
		return true
	})
}

func persistScannedSessions(
	homeDir string,
	days int,
	scanned []scannedSession,
	customRedactTerms []string,
	nowFn func() time.Time,
	shouldInclude func(sess scannedSession, pol policy.Policy) bool,
) (Summary, error) {
	summary := Summary{
		Days:    days,
		ByAgent: make(map[model.AgentType]AgentStats),
	}

	pol, err := policy.LoadFrom(homeDir)
	if err != nil {
		return Summary{}, err
	}
	if pol.SessionDecisions == nil {
		pol.SessionDecisions = make(map[string]policy.SessionDecision)
	}

	terms := customRedactTerms
	if terms == nil {
		terms = pol.CustomRedactTerms
	}

	q, err := queue.New(homeDir)
	if err != nil {
		return Summary{}, err
	}
	stStore, err := state.NewStore(homeDir)
	if err != nil {
		return Summary{}, err
	}

	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	nowStr := nowFn().UTC().Format(time.RFC3339)

	policyChanged := false
	for _, sess := range scanned {
		if shouldInclude != nil && !shouldInclude(sess, pol) {
			continue
		}

		agent := sess.Item.AgentType
		stats := summary.ByAgent[agent]
		stats.Sessions++
		summary.SessionsScanned++
		stats.Turns += len(sess.Events)
		summary.TurnsParsed += len(sess.Events)

		for _, ev := range sess.Events {
			redactedEv := applyRedactionToEvent(ev, terms)
			if _, enqErr := q.Enqueue(redactedEv); enqErr == nil {
				stats.EventsQueued++
				summary.EventsQueued++
			}
		}

		if len(sess.Sources) > 0 {
			for _, src := range sess.Sources {
				fileSize := src.FileSize
				if fileSize == 0 && src.TranscriptPath != "" {
					if info, statErr := os.Stat(src.TranscriptPath); statErr == nil {
						fileSize = info.Size()
					}
				}
				if saveErr := advanceSessionState(stStore, agent, src.RawSessionID, src.TranscriptPath, fileSize, src.TurnCount, src.LastCodexTotal); saveErr != nil {
					return summary, saveErr
				}
			}
		} else {
			var fileSize int64
			if sess.Item.TranscriptPath != "" {
				if info, statErr := os.Stat(sess.Item.TranscriptPath); statErr == nil {
					fileSize = info.Size()
				}
			}
			if saveErr := advanceSessionState(stStore, agent, sess.Item.SessionID, sess.Item.TranscriptPath, fileSize, len(sess.Events), sess.LastCodexTotal); saveErr != nil {
				return summary, saveErr
			}
		}

		pol.SessionDecisions[sess.Item.SessionKey] = policy.SessionDecision{
			SessionKey:    sess.Item.SessionKey,
			AgentType:     string(agent),
			SessionID:     sess.Item.SessionID,
			WorkspacePath: sess.Item.WorkspacePath,
			ProjectName:   sess.Item.ProjectName,
			Decision:      policy.DecisionAllow,
			DeletedRemote: false,
			UpdatedAt:     nowStr,
		}
		policyChanged = true
		summary.ByAgent[agent] = stats
	}

	if policyChanged {
		if err := policy.Save(homeDir, pol); err != nil {
			return summary, err
		}
	}

	return summary, nil
}
