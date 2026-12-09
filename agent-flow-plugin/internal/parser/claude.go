package parser

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/model"
)

func parseClaude(opts Options, rawEvent string, payload map[string]any, now time.Time, res *ParseResult) error {
	hookEvent := normalizeHookEvent(rawEvent)
	sessionID := firstStr(payload, "session_id", "sessionId")
	transcriptPath := firstStr(payload, "transcript_path", "transcriptPath")
	workspacePath := firstStr(payload, "cwd", "workspace_path", "workspacePath")
	prompt := firstStr(payload, "prompt", "user_prompt")
	response := firstStr(payload, "last_assistant_message", "response", "assistant_message")
	modelName := firstStr(payload, "model")
	turnID := firstStr(payload, "turn_id", "turnId")
	durationMs := firstInt64(payload, "duration_ms", "durationMs")
	status := firstStr(payload, "status")

	var tokens model.TokenUsage
	var toolsUsed []string
	var filesTouched []string
	var aiTitle string

	key := stateKey(sessionID, transcriptPath)
	st := loadState(opts.StateStore, model.AgentClaude, key)
	if st.TranscriptPath != "" && transcriptPath != "" && st.TranscriptPath != transcriptPath {
		st.TranscriptOffset = 0
	}
	if transcriptPath != "" {
		st.TranscriptPath = transcriptPath
	}

	if hookEvent == model.EventPromptSubmit {
		prompt = cleanClaudePrompt(prompt)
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
			usageByMsgID := make(map[string]model.TokenUsage)
			var anonUsage model.TokenUsage
			for _, line := range lines {
				var entry map[string]any
				if json.Unmarshal(line, &entry) != nil {
					continue
				}
				entryType := firstStr(entry, "type")
				msg := mapVal(entry, "message")
				switch entryType {
				case "ai-title":
					if t := firstStr(entry, "aiTitle", "title"); t != "" {
						aiTitle = strings.TrimSpace(t)
					}
				case "user":
					if isMeta, ok := entry["isMeta"].(bool); ok && isMeta {
						continue
					}
					if txPrompt == "" && msg != nil {
						txPrompt = cleanClaudePrompt(extractAnthropicContentText(msg["content"]))
					}
				case "assistant":
					if msg == nil {
						msg = entry
					}
					if m := firstStr(msg, "model"); m != "" {
						txModel = m
					}
					if usageMap := mapVal(msg, "usage"); usageMap != nil {
						u := extractUsage(usageMap)
						u.Normalize()
						addClaudeMessageUsage(firstStr(msg, "id"), u, usageByMsgID, &anonUsage)
					}
					text, tools, files := extractAnthropicAssistantContent(msg["content"])
					if text != "" {
						txResp = text
					}
					for _, t := range tools {
						addUnique(&toolsUsed, t)
					}
					for _, f := range files {
						addUnique(&filesTouched, f)
					}
				}
			}
			tokens = sumClaudeMessageUsage(usageByMsgID, anonUsage)
			if prompt != "" {
				prompt = cleanClaudePrompt(prompt)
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
		} else if prompt != "" {
			prompt = cleanClaudePrompt(prompt)
		}
	}

	if turnID == "" && st.TurnCount > 0 {
		turnID = fmt.Sprintf("turn-%d", st.TurnCount)
	}
	saveState(opts.StateStore, model.AgentClaude, key, st)
	res.StateKey = key

	rawMeta := map[string]any{
		"raw_event":       rawEvent,
		"transcript_path": transcriptPath,
	}
	if aiTitle != "" {
		rawMeta["conversation_title"] = aiTitle
	}
	if active, ok := payload["stop_hook_active"].(bool); ok {
		rawMeta["stop_hook_active"] = active
	}

	res.Event = finalizeEvent(
		model.AgentClaude,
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
	return nil
}

func extractAnthropicContentText(content any) string {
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
			if firstStr(block, "type") == "text" {
				if t := firstStr(block, "text"); t != "" {
					parts = append(parts, t)
				}
			}
		}
		return strings.TrimSpace(strings.Join(parts, "\n"))
	default:
		return ""
	}
}

func extractAnthropicAssistantContent(content any) (text string, tools []string, files []string) {
	switch c := content.(type) {
	case string:
		return strings.TrimSpace(c), nil, nil
	case []any:
		var parts []string
		for _, item := range c {
			block, ok := item.(map[string]any)
			if !ok {
				continue
			}
			switch firstStr(block, "type") {
			case "text":
				if t := firstStr(block, "text"); t != "" {
					parts = append(parts, t)
				}
			case "tool_use":
				if name := firstStr(block, "name"); name != "" {
					addUnique(&tools, name)
				}
				if input, ok := block["input"]; ok {
					extractFilesFromValue(input, &files)
				}
			}
		}
		return strings.TrimSpace(strings.Join(parts, "\n")), tools, files
	default:
		return "", nil, nil
	}
}

func addClaudeMessageUsage(msgID string, u model.TokenUsage, byID map[string]model.TokenUsage, anon *model.TokenUsage) {
	u.Normalize()
	if !hasAnyToken(u) {
		return
	}
	id := strings.TrimSpace(msgID)
	if id == "" {
		anon.Add(u)
		return
	}
	prev, exists := byID[id]
	if !exists || u.TotalTokens > prev.TotalTokens || (u.TotalTokens == prev.TotalTokens && u.OutputTokens > prev.OutputTokens) {
		byID[id] = u
	}
}

func sumClaudeMessageUsage(byID map[string]model.TokenUsage, anon model.TokenUsage) model.TokenUsage {
	total := anon
	for _, u := range byID {
		total.Add(u)
	}
	total.Normalize()
	return total
}
