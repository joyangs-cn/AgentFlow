package parser

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/model"
)

func parseCursor(opts Options, rawEvent string, payload map[string]any, now time.Time, res *ParseResult) error {
	hookEvent := normalizeHookEvent(rawEvent)
	sessionID := firstStr(payload, "conversation_id", "conversationId", "session_id", "sessionId")
	transcriptPath := firstStr(payload, "transcript_path", "transcriptPath")
	workspaceRoots := firstSliceStr(payload, "workspace_roots", "workspaceRoots", "workspace_paths", "workspacePaths")
	workspacePath := firstStr(payload, "cwd", "workspace_path", "workspacePath")
	if workspacePath == "" && len(workspaceRoots) > 0 {
		workspacePath = workspaceRoots[0]
	}

	prompt := firstStr(payload, "prompt", "user_prompt")
	response := firstStr(payload, "text", "last_assistant_message", "response", "assistant_response")
	modelName := firstStr(payload, "model", "modelName")
	turnID := firstStr(payload, "generation_id", "generationId", "turn_id", "turnId")
	durationMs := firstInt64(payload, "duration_ms", "durationMs")
	status := firstStr(payload, "status")

	// Direct payload usage (nested "usage" object or top-level input_tokens/output_tokens).
	tokens := extractUsage(payload)
	if um := mapVal(payload, "usage", "token_usage"); um != nil {
		u := extractUsage(um)
		if hasAnyToken(u) {
			tokens = u
		}
	}

	var toolsUsed []string
	var filesTouched []string
	for _, t := range firstSliceStr(payload, "tools_used", "toolsUsed") {
		addUnique(&toolsUsed, t)
	}
	for _, f := range firstSliceStr(payload, "files_touched", "filesTouched") {
		addUnique(&filesTouched, f)
	}

	key := stateKey(sessionID, transcriptPath)
	st := loadState(opts.StateStore, model.AgentCursor, key)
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
			for _, line := range lines {
				var entry map[string]any
				if json.Unmarshal(line, &entry) != nil {
					continue
				}
				role := firstStr(entry, "role", "type")
				msg := mapVal(entry, "message")
				src := msg
				if src == nil {
					src = entry
				}

				if role == "user" {
					if t := firstStr(src, "text", "prompt"); t != "" {
						txPrompt = t
					} else if t := extractAnthropicContentText(src["content"]); t != "" {
						txPrompt = t
					}
					continue
				}

				if role == "assistant" || mapVal(src, "usage") != nil || hasAnyToken(extractUsage(src)) {
					if m := firstStr(src, "model", "modelName"); m != "" {
						txModel = m
					}
					if um := mapVal(src, "usage"); um != nil {
						u := extractUsage(um)
						u.Normalize()
						txTokens.Add(u)
					} else if u := extractUsage(src); hasAnyToken(u) {
						u.Normalize()
						txTokens.Add(u)
					}
					text, tools, files := extractAnthropicAssistantContent(src["content"])
					if text == "" {
						text = firstStr(src, "text", "response")
					}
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
	saveState(opts.StateStore, model.AgentCursor, key, st)
	res.StateKey = key

	rawMeta := map[string]any{
		"raw_event":       rawEvent,
		"transcript_path": transcriptPath,
	}
	if loopCount := firstInt64(payload, "loop_count"); loopCount > 0 {
		rawMeta["loop_count"] = loopCount
	}

	res.Event = finalizeEvent(
		model.AgentCursor,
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
