package parser

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"modelreporter/agent-reporter/internal/model"
)

func parseCodex(opts Options, rawEvent string, payload map[string]any, now time.Time, res *ParseResult) error {
	hookEvent := normalizeHookEvent(rawEvent)
	sessionID := firstStr(payload, "session_id", "sessionId", "thread_id", "threadId", "thread-id", "conversation_id", "conversationId")
	transcriptPath := firstStr(payload, "transcript_path", "transcriptPath", "rollout_path")
	workspacePath := firstStr(payload, "cwd", "workspace_path", "workspacePath")
	prompt := firstStr(payload, "prompt", "user_prompt")
	response := firstStr(payload, "last_assistant_message", "last-assistant-message", "response")
	modelName := firstStr(payload, "model")
	turnID := firstStr(payload, "turn_id", "turnId")
	durationMs := firstInt64(payload, "duration_ms", "durationMs")
	status := firstStr(payload, "status")

	var tokens model.TokenUsage
	var toolsUsed []string
	var filesTouched []string

	key := stateKey(sessionID, transcriptPath)
	st := loadState(opts.StateStore, model.AgentCodex, key)
	if transcriptPath == "" && st.TranscriptPath != "" {
		transcriptPath = st.TranscriptPath
	}
	if transcriptPath == "" && sessionID != "" {
		transcriptPath = findCodexTranscriptBySessionID(sessionID)
	}
	if st.TranscriptPath != "" && transcriptPath != "" && st.TranscriptPath != transcriptPath {
		st.TranscriptOffset = 0
		st.LastCodexTotal = nil
	}
	if transcriptPath != "" {
		st.TranscriptPath = transcriptPath
	}

	if hookEvent == model.EventPromptSubmit {
		st.LastPromptUnixMs = now.UnixMilli()
		st.TurnCount++
	} else {
		if durationMs <= 0 && st.LastPromptUnixMs > 0 {
			durationMs = max(0, now.UnixMilli()-st.LastPromptUnixMs)
		}
		if lines, newOffset, err := readTranscriptDelta(transcriptPath, st.TranscriptOffset); err == nil {
			var txModel, txResp string
			var lastSum model.TokenUsage
			var hasLast bool
			var latestTotal *model.TokenUsage
			var prevSeenTotal *model.TokenUsage

			for _, line := range lines {
				var entry map[string]any
				if json.Unmarshal(line, &entry) != nil {
					continue
				}
				entryType := firstStr(entry, "type")
				p := mapVal(entry, "payload")
				if p == nil {
					p = entry
				}

				switch entryType {
				case "session_meta", "turn_context":
					if entryType == "session_meta" && sessionID == "" {
						if id := firstStr(p, "id", "session_id"); id != "" {
							sessionID = id
						}
					}
					if m := firstStr(p, "model"); m != "" {
						txModel = m
					} else if bi := mapVal(p, "base_instructions"); bi != nil {
						if prov := mapVal(bi, "provenance"); prov != nil {
							if pm := firstStr(prov, "model"); pm != "" {
								txModel = pm
							}
						}
					}
				case "response_item":
					itemType := firstStr(p, "type")
					switch itemType {
					case "message":
						if firstStr(p, "role") == "assistant" {
							if t := extractCodexMessageText(p["content"]); t != "" {
								txResp = t
							}
						}
					case "function_call", "custom_tool_call", "tool_call":
						if name := firstStr(p, "name", "tool_name"); name != "" {
							addUnique(&toolsUsed, name)
						}
						if args, ok := p["arguments"]; ok {
							extractFilesFromValue(args, &filesTouched)
						}
						if input, ok := p["input"]; ok {
							extractFilesFromValue(input, &filesTouched)
						}
					}
				case "event_msg":
					subType := firstStr(p, "type")
					switch subType {
					case "agent_message":
						if msg := firstStr(p, "message", "text"); msg != "" {
							txResp = msg
						}
					case "token_count":
						info := mapVal(p, "info")
						if info == nil {
							info = p
						}
						if m := firstStr(info, "model"); m != "" {
							txModel = m
						}

						var curTotal *model.TokenUsage
						if totalMap := mapVal(info, "total_token_usage"); totalMap != nil {
							u := extractUsage(totalMap)
							u.Normalize()
							curTotal = &u
						}

						if lastMap := mapVal(info, "last_token_usage"); lastMap != nil {
							// Skip duplicate consecutive snapshots with identical cumulative total_token_usage.
							if curTotal == nil || prevSeenTotal == nil || !tokensEqual(*curTotal, *prevSeenTotal) {
								u := extractUsage(lastMap)
								u.Normalize()
								lastSum.Add(u)
								hasLast = true
							}
						}

						if curTotal != nil {
							latestTotal = curTotal
							prevSeenTotal = curTotal
						}
					}
				}
			}

			if latestTotal != nil {
				if st.LastCodexTotal != nil {
					tokens = diffTokenUsage(*latestTotal, *st.LastCodexTotal)
				} else if hasLast {
					tokens = lastSum
				} else {
					tokens = *latestTotal
				}
				copied := *latestTotal
				st.LastCodexTotal = &copied
			} else if hasLast {
				tokens = lastSum
			}

			if modelName == "" {
				modelName = txModel
			}
			if response == "" {
				response = txResp
			}
			st.TranscriptOffset = newOffset
		}
	}

	if turnID == "" && st.TurnCount > 0 {
		turnID = fmt.Sprintf("turn-%d", st.TurnCount)
	}
	saveState(opts.StateStore, model.AgentCodex, key, st)

	rawMeta := map[string]any{
		"raw_event":       rawEvent,
		"transcript_path": transcriptPath,
	}

	ev := finalizeEvent(
		model.AgentCodex,
		hookEvent,
		sessionID,
		turnID,
		workspacePath,
		modelName,
		prompt,
		response,
		tokens,
		toolsUsed,
		filesTouched,
		durationMs,
		status,
		rawMeta,
		opts.Config,
		now,
	)
	codexMeta := LoadCodexProjects(resolveUserHome(opts.UserHome))
	proj, tm := codexMeta.ResolveProject(sessionID, workspacePath)
	ev.Project = proj
	if tm.Name != "" {
		ev.RawMeta["conversation_title"] = tm.Name
	}
	res.Event = ev
	return nil
}

func isCodexInjectedBoilerplate(text string) bool {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return false
	}
	lower := strings.ToLower(trimmed)
	for _, prefix := range []string{
		"# agents.md instructions",
		"<environment_context>",
		"<permissions instructions>",
		"<instructions>",
		"<skills_instructions>",
		"<collaboration_mode>",
		"<app-context>",
		"<user_instructions>",
		"<turn_aborted>",
	} {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

func diffTokenUsage(cur, prev model.TokenUsage) model.TokenUsage {
	if cur.TotalTokens < prev.TotalTokens || cur.InputTokens < prev.InputTokens {
		// Session/counter reset; treat current cumulative total as the delta.
		return cur
	}
	diff := model.TokenUsage{
		InputTokens:         max(0, cur.InputTokens-prev.InputTokens),
		OutputTokens:        max(0, cur.OutputTokens-prev.OutputTokens),
		CacheReadTokens:     max(0, cur.CacheReadTokens-prev.CacheReadTokens),
		CacheCreationTokens: max(0, cur.CacheCreationTokens-prev.CacheCreationTokens),
		ReasoningTokens:     max(0, cur.ReasoningTokens-prev.ReasoningTokens),
		TotalTokens:         max(0, cur.TotalTokens-prev.TotalTokens),
	}
	diff.Normalize()
	return diff
}

func tokensEqual(a, b model.TokenUsage) bool {
	return a.InputTokens == b.InputTokens &&
		a.OutputTokens == b.OutputTokens &&
		a.CacheReadTokens == b.CacheReadTokens &&
		a.CacheCreationTokens == b.CacheCreationTokens &&
		a.ReasoningTokens == b.ReasoningTokens &&
		a.TotalTokens == b.TotalTokens
}

func extractCodexMessageText(content any) string {
	switch c := content.(type) {
	case string:
		return strings.TrimSpace(c)
	case []any:
		var parts []string
		for _, item := range c {
			block, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if t := firstStr(block, "text", "output_text"); t != "" {
				parts = append(parts, t)
			}
		}
		return strings.TrimSpace(strings.Join(parts, "\n"))
	default:
		return ""
	}
}

func findCodexTranscriptBySessionID(sessionID string) string {
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return ""
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	root := filepath.Join(home, ".codex", "sessions")
	if _, err := os.Stat(root); err != nil {
		return ""
	}
	var found string
	_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d == nil || d.IsDir() {
			return nil
		}
		if strings.HasSuffix(d.Name(), ".jsonl") && strings.Contains(d.Name(), sessionID) {
			found = path
			return fs.SkipAll
		}
		return nil
	})
	return found
}
