package parser

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/model"
)

func parseWorkBuddy(opts Options, rawEvent string, payload map[string]any, now time.Time, res *ParseResult) error {
	hookEvent := normalizeHookEvent(rawEvent)
	sessionID := firstStr(payload, "session_id", "sessionId", "conversation_id", "conversationId")
	transcriptPath := firstStr(payload, "transcript_path", "transcriptPath")
	workspacePath := firstStr(payload, "cwd", "workspace_path", "workspacePath")
	prompt := cleanWorkBuddyPrompt(firstStr(payload, "prompt", "user_prompt", "userInput"))
	response := cleanWorkBuddyPrompt(firstStr(payload, "last_assistant_message", "response", "text"))
	modelName := firstStr(payload, "model", "modelName")
	turnID := firstStr(payload, "turn_id", "turnId")
	durationMs := firstInt64(payload, "duration_ms", "durationMs")
	status := firstStr(payload, "status")

	tokens := extractUsage(payload)
	if !hasAnyToken(tokens) {
		if um := mapVal(payload, "usage", "token_usage"); um != nil {
			tokens = extractUsage(um)
		}
	}

	var toolsUsed []string
	var filesTouched []string
	var aiTitle string

	key := stateKey(sessionID, transcriptPath)
	st := loadState(opts.StateStore, model.AgentWorkBuddy, key)
	if st.TranscriptPath != "" && transcriptPath != "" && st.TranscriptPath != transcriptPath {
		st.TranscriptOffset = 0
	}
	if transcriptPath != "" {
		st.TranscriptPath = transcriptPath
	}

	if hookEvent == model.EventPromptSubmit {
		if strings.TrimSpace(prompt) == "" {
			res.Emit = false
			return nil
		}
		st.LastPromptUnixMs = now.UnixMilli()
		st.TurnCount++
	} else {
		if durationMs <= 0 && st.LastPromptUnixMs > 0 {
			durationMs = max(0, now.UnixMilli()-st.LastPromptUnixMs)
		}
		if lines, newOffset, err := readTranscriptDelta(transcriptPath, st.TranscriptOffset); err == nil {
			var txPrompt, txResp, txModel string
			var txTokens model.TokenUsage
			seenMsgIDs := make(map[string]bool)

			for _, line := range lines {
				var entry map[string]any
				if json.Unmarshal(line, &entry) != nil {
					continue
				}
				if workspacePath == "" {
					if c := firstStr(entry, "cwd", "workspace_path", "workspacePath"); c != "" {
						workspacePath = c
					}
				}
				entryType := firstStr(entry, "type")
				pd := mapVal(entry, "providerData")
				if pd != nil && txModel == "" {
					if m := firstStr(pd, "model", "requestModelId"); m != "" {
						txModel = m
					}
				}

				switch entryType {
				case "ai-title":
					if t := firstStr(entry, "aiTitle", "title"); t != "" {
						aiTitle = t
					}
					continue
				case "reasoning":
					continue
				case "function_call":
					if name := firstStr(entry, "name", "tool_name", "toolName"); name != "" {
						addUnique(&toolsUsed, name)
					}
					if args, ok := entry["arguments"]; ok {
						extractFilesFromValue(args, &filesTouched)
					}
					if pd != nil {
						if m := firstStr(pd, "model", "requestModelId"); m != "" {
							txModel = m
						}
						addWorkBuddyProviderUsage(pd, seenMsgIDs, &txTokens)
					}
					continue
				case "function_call_result", "file-history-snapshot", "session-meta", "credit-usage":
					continue
				}

				role := WorkBuddyEntryRole(entry)
				msg := mapVal(entry, "message")

				if role == "user" {
					if IsWorkBuddyMetaMessage(entry) {
						continue
					}
					raw := ExtractWorkBuddyText(entry["content"])
					if raw == "" {
						raw = firstStr(entry, "prompt", "text")
					}
					if raw == "" && msg != nil {
						raw = ExtractWorkBuddyText(msg["content"])
						if raw == "" {
							raw = extractAnthropicContentText(msg["content"])
						}
					}
					if cleaned := cleanWorkBuddyPrompt(raw); cleaned != "" {
						txPrompt = cleaned
					}
					continue
				}

				if role == "assistant" || msg != nil || mapVal(entry, "usage") != nil {
					src := msg
					if src == nil {
						src = entry
					}
					if pd != nil {
						if m := firstStr(pd, "model", "requestModelId"); m != "" {
							txModel = m
						}
						addWorkBuddyProviderUsage(pd, seenMsgIDs, &txTokens)
					}
					if m := firstStr(src, "model", "modelName"); m != "" {
						txModel = m
					}
					if pd == nil {
						if um := mapVal(src, "usage"); um != nil {
							u := extractUsage(um)
							u.Normalize()
							txTokens.Add(u)
						} else if u := extractUsage(src); hasAnyToken(u) {
							u.Normalize()
							txTokens.Add(u)
						}
					}

					skipResp := false
					if pd != nil {
						if sr, ok := pd["skipRun"].(bool); ok && sr {
							skipResp = true
						}
					}
					text := ExtractWorkBuddyText(entry["content"])
					if text == "" && msg != nil {
						text = ExtractWorkBuddyText(msg["content"])
					}
					var tools, files []string
					if text == "" {
						text, tools, files = extractAnthropicAssistantContent(src["content"])
					}
					if text == "" {
						text = firstStr(src, "text", "response")
					}
					if text == "" && msg != nil {
						text = firstStr(entry, "text", "response")
					}
					if text != "" && !skipResp {
						if cleaned := cleanWorkBuddyPrompt(text); cleaned != "" {
							txResp = cleaned
						}
					}
					for _, t := range tools {
						addUnique(&toolsUsed, t)
					}
					for _, f := range files {
						addUnique(&filesTouched, f)
					}
				}
			}

			if !hasAnyToken(tokens) && hasAnyToken(txTokens) {
				tokens = txTokens
			}
			if prompt == "" {
				prompt = txPrompt
			}
			if response == "" {
				response = txResp
			}
			if modelName == "" {
				modelName = txModel
			}
			st.TranscriptOffset = newOffset
		}
	}

	if turnID == "" && st.TurnCount > 0 {
		turnID = fmt.Sprintf("turn-%d", st.TurnCount)
	}
	saveState(opts.StateStore, model.AgentWorkBuddy, key, st)
	res.StateKey = key

	rawMeta := map[string]any{
		"raw_event":       rawEvent,
		"transcript_path": transcriptPath,
	}

	ev := finalizeEvent(
		model.AgentWorkBuddy,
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

	userHome := strings.TrimSpace(opts.UserHome)
	if userHome == "" {
		userHome, _ = os.UserHomeDir()
	}
	if userHome != "" || strings.TrimSpace(opts.AgentConfigDir) != "" {
		var wbMeta *WorkBuddyMetadata
		if workspacePath == "" || isWorkBuddyPlaygroundDir(workspacePath) {
			wbMeta = LoadWorkBuddyMetadata(userHome, opts.AgentConfigDir)
		} else {
			wbMeta = LoadWorkBuddyDisplayNames(userHome, opts.AgentConfigDir)
		}
		if wbMeta != nil {
			resolvedProj, sessMeta := wbMeta.ResolveProject(sessionID, workspacePath, aiTitle)
			ev.Project = resolvedProj
			if sessMeta.Title != "" {
				ev.RawMeta["conversation_title"] = sessMeta.Title
			}
			if ev.Model == "" && sessMeta.Model != "" {
				ev.Model = sessMeta.Model
			}
		}
	}

	res.Event = ev
	return nil
}

func addWorkBuddyProviderUsage(pd map[string]any, seenMsgIDs map[string]bool, dst *model.TokenUsage) {
	if pd == nil {
		return
	}
	u := ExtractWorkBuddyUsage(pd)
	if !hasAnyToken(u) {
		return
	}
	if mid := firstStr(pd, "messageId"); mid != "" {
		if seenMsgIDs[mid] {
			return
		}
		seenMsgIDs[mid] = true
	}
	dst.Add(u)
}

// WorkBuddyEntryRole returns "user"/"assistant" for WorkBuddy's {"type":"message","role":...}
// entries as well as legacy {"type":"user"|"assistant"} entries.
func WorkBuddyEntryRole(entry map[string]any) string {
	if entry == nil {
		return ""
	}
	if strings.EqualFold(firstStr(entry, "type"), "message") {
		return strings.ToLower(firstStr(entry, "role"))
	}
	return strings.ToLower(firstStr(entry, "type", "role"))
}

// IsWorkBuddyMetaMessage reports whether an entry is an internal WorkBuddy meta message.
func IsWorkBuddyMetaMessage(entry map[string]any) bool {
	if entry == nil {
		return false
	}
	if isMeta, ok := entry["isMeta"].(bool); ok && isMeta {
		return true
	}
	if pd := mapVal(entry, "providerData"); pd != nil {
		if isMeta, ok := pd["isMeta"].(bool); ok && isMeta {
			return true
		}
	}
	return false
}

// ExtractWorkBuddyText extracts text from plain strings or OpenAI Responses-style content blocks.
func ExtractWorkBuddyText(content any) string {
	switch v := content.(type) {
	case string:
		return strings.TrimSpace(v)
	case []any:
		var parts []string
		for _, item := range v {
			blk, ok := item.(map[string]any)
			if !ok {
				continue
			}
			bt := strings.ToLower(firstStr(blk, "type"))
			if bt == "" || bt == "input_text" || bt == "output_text" || bt == "text" {
				if txt := strVal(blk["text"]); txt != "" {
					parts = append(parts, txt)
				}
			}
		}
		return strings.TrimSpace(strings.Join(parts, "\n"))
	default:
		return ""
	}
}

// ExtractWorkBuddyUsage extracts normalized token counts from WorkBuddy's providerData.rawUsage / usage.
func ExtractWorkBuddyUsage(providerData map[string]any) model.TokenUsage {
	if providerData == nil {
		return model.TokenUsage{}
	}
	rawUsage := mapVal(providerData, "rawUsage")
	stdUsage := mapVal(providerData, "usage")
	primary := rawUsage
	if primary == nil {
		primary = stdUsage
	}
	if primary == nil {
		return model.TokenUsage{}
	}

	promptTokens := firstInt64(primary, "prompt_tokens", "input_tokens", "inputTokens", "promptTokens")
	if promptTokens == 0 && stdUsage != nil {
		promptTokens = firstInt64(stdUsage, "inputTokens", "prompt_tokens", "input_tokens")
	}

	outputTokens := firstInt64(primary, "completion_tokens", "output_tokens", "outputTokens", "completionTokens")
	if outputTokens == 0 && stdUsage != nil {
		outputTokens = firstInt64(stdUsage, "outputTokens", "completion_tokens", "output_tokens")
	}

	totalTokens := firstInt64(primary, "total_tokens", "totalTokens")
	if totalTokens == 0 && stdUsage != nil {
		totalTokens = firstInt64(stdUsage, "totalTokens", "total_tokens")
	}

	cacheRead := firstInt64(primary, "prompt_cache_hit_tokens", "cache_read_input_tokens", "cache_read_tokens", "cached_input_tokens", "cacheReadTokens")
	if cacheRead == 0 {
		if details := mapVal(primary, "prompt_tokens_details"); details != nil {
			cacheRead = firstInt64(details, "cached_tokens", "cachedTokens")
		}
	}
	if cacheRead == 0 {
		cacheRead = extractDetailSliceInt64(primary["inputTokensDetails"], "cached_tokens", "cachedTokens")
	}
	if cacheRead == 0 && stdUsage != nil {
		cacheRead = extractDetailSliceInt64(stdUsage["inputTokensDetails"], "cached_tokens", "cachedTokens")
	}

	cacheWrite := firstInt64(primary, "prompt_cache_write_tokens", "cache_creation_input_tokens", "cache_creation_tokens", "cacheWriteTokens")

	reasoning := firstInt64(primary, "completion_thinking_tokens", "reasoning_tokens", "reasoning_output_tokens", "reasoningTokens")
	if reasoning == 0 {
		if details := mapVal(primary, "completion_tokens_details"); details != nil {
			reasoning = firstInt64(details, "reasoning_tokens", "reasoningTokens")
		}
	}
	if reasoning == 0 {
		reasoning = extractDetailSliceInt64(primary["outputTokensDetails"], "reasoning_tokens", "reasoningTokens")
	}
	if reasoning == 0 && stdUsage != nil {
		reasoning = extractDetailSliceInt64(stdUsage["outputTokensDetails"], "reasoning_tokens", "reasoningTokens")
	}

	missTokens := firstInt64(primary, "prompt_cache_miss_tokens")
	inputTokens := promptTokens
	if missTokens > 0 {
		inputTokens = missTokens
	} else if cacheRead > 0 && promptTokens >= cacheRead {
		inputTokens = promptTokens - cacheRead
	}

	u := model.TokenUsage{
		InputTokens:         inputTokens,
		OutputTokens:        outputTokens,
		CacheReadTokens:     cacheRead,
		CacheCreationTokens: cacheWrite,
		ReasoningTokens:     reasoning,
		TotalTokens:         totalTokens,
	}
	u.Normalize()
	return u
}

func extractDetailSliceInt64(v any, keys ...string) int64 {
	arr, ok := v.([]any)
	if !ok {
		return 0
	}
	var sum int64
	for _, item := range arr {
		if m, ok := item.(map[string]any); ok && m != nil {
			sum += firstInt64(m, keys...)
		}
	}
	return sum
}
