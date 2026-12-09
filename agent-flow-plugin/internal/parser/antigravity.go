package parser

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/model"
)

func buildDeterministicEventUID(agent model.AgentType, hookEvent model.HookEvent, sessionID, turnID, timestamp, prompt, response string) string {
	raw := fmt.Sprintf("%s|%s|%s|%s|%s|%s|%s", agent, hookEvent, sessionID, turnID, timestamp, prompt, response)
	sum := sha256.Sum256([]byte(raw))
	return "evt_" + hex.EncodeToString(sum[:])[:24]
}

func parseAntigravity(opts Options, rawEvent string, payload map[string]any, now time.Time, res *ParseResult) error {
	hookEvent := normalizeHookEvent(rawEvent)
	sessionID := firstStr(payload, "conversationId", "conversation_id", "session_id", "sessionId")
	transcriptPath := firstStr(payload, "transcriptPath", "transcript_path")
	workspacePaths := firstSliceStr(payload, "workspacePaths", "workspace_paths", "workspaceRoots", "workspaceUris", "workspace_uris")
	workspacePath := firstStr(payload, "cwd", "workspacePath", "workspace_path")
	if workspacePath == "" && len(workspacePaths) > 0 {
		workspacePath = workspacePaths[0]
	}
	if strings.HasPrefix(strings.TrimSpace(workspacePath), "file://") {
		workspacePath = DecodeFileURI(workspacePath)
	}

	rawPrompt := firstStr(payload, "lastUserInput", "USER_INPUT", "userInput", "prompt")
	prompt := cleanAntigravityPrompt(rawPrompt)
	response := firstStr(payload, "lastResponse", "last_assistant_message", "response", "content")
	modelName := firstStr(payload, "modelName", "model")
	turnID := firstStr(payload, "turnId", "turn_id")
	invocationNum := firstInt64(payload, "invocationNum", "invocation_num")
	durationMs := firstInt64(payload, "durationMs", "duration_ms")
	status := firstStr(payload, "status")

	key := stateKey(sessionID, transcriptPath)
	st := loadState(opts.StateStore, model.AgentAntigravity, key)
	if st.TranscriptPath != "" && transcriptPath != "" && st.TranscriptPath != transcriptPath {
		st.TranscriptOffset = 0
	}
	if transcriptPath != "" {
		st.TranscriptPath = transcriptPath
	}

	var tokens model.TokenUsage
	var toolsUsed []string
	var filesTouched []string

	if hookEvent == model.EventPromptSubmit {
		if strings.TrimSpace(prompt) == "" {
			res.Emit = false
			return nil
		}
		// Emit prompt_submit only when invocationNum <= 1 or lastUserInput changed, and suppress
		// immediate duplicate PreInvocation firings for the same prompt (e.g. Plan+Execute transitions).
		changed := prompt != "" && prompt != st.LastUserInput
		samePrompt := prompt != "" && prompt == st.LastUserInput
		withinWindow := st.LastPromptUnixMs > 0 && now.UnixMilli()-st.LastPromptUnixMs < 15*60*1000
		if (invocationNum > 1 && !changed) || (samePrompt && withinWindow) {
			res.Emit = false
			return nil
		}
		if prompt != "" {
			st.LastUserInput = prompt
		}
		st.LastPromptUnixMs = now.UnixMilli()
		st.TurnCount++
	} else {
		if durationMs <= 0 && st.LastPromptUnixMs > 0 {
			durationMs = max(0, now.UnixMilli()-st.LastPromptUnixMs)
		}
		if lines, newOffset, err := readTranscriptDelta(transcriptPath, st.TranscriptOffset); err == nil {
			var txPrompt, txResp, txModel string
			for _, line := range lines {
				var entry map[string]any
				if json.Unmarshal(line, &entry) != nil {
					continue
				}
				entryType := firstStr(entry, "type")
				switch entryType {
				case "USER_INPUT":
					if raw := firstStr(entry, "content", "text", "lastUserInput", "userInput"); raw != "" {
						txPrompt = cleanAntigravityPrompt(raw)
					} else if p := mapVal(entry, "payload"); p != nil {
						if raw := firstStr(p, "content", "text", "lastUserInput"); raw != "" {
							txPrompt = cleanAntigravityPrompt(raw)
						}
					}
				case "PLANNER_RESPONSE":
					p := mapVal(entry, "payload", "plannerResponse")
					if p == nil {
						p = entry
					}
					respStatus := firstStr(p, "status")
					if respStatus == "" {
						respStatus = firstStr(entry, "status")
					}
					if respStatus != "DONE" {
						continue
					}
					if m := firstStr(p, "model", "modelName"); m != "" {
						txModel = m
					}
					u := extractUsage(p)
					if !hasAnyToken(u) {
						if um := mapVal(p, "usage", "tokenUsage"); um != nil {
							u = extractUsage(um)
						}
					}
					u.Normalize()
					tokens.Add(u)

					if c := firstStr(p, "content", "text", "response"); c != "" {
						txResp = c
					}
					extractAntigravityToolCalls(p["tool_calls"], &toolsUsed, &filesTouched)
					extractAntigravityToolCalls(p["toolCalls"], &toolsUsed, &filesTouched)
				}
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
	saveState(opts.StateStore, model.AgentAntigravity, key, st)
	res.StateKey = key

	rawMeta := map[string]any{
		"raw_event":       rawEvent,
		"transcript_path": transcriptPath,
	}
	if invocationNum > 0 {
		rawMeta["invocation_num"] = invocationNum
	}

	ev := finalizeEvent(
		model.AgentAntigravity,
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
		var agMeta *AntigravityMetadata
		if sessionID != "" {
			agMeta = LoadAntigravityConversationByID(userHome, sessionID, opts.AgentConfigDir)
		} else if workspacePath != "" {
			agMeta = LoadAntigravityProjects(userHome, opts.AgentConfigDir)
		}
		if agMeta != nil {
			resolvedProj, resolvedMeta := agMeta.ResolveProject(sessionID, workspacePath)
			ev.Project = resolvedProj
			if resolvedMeta.Title != "" {
				ev.RawMeta["conversation_title"] = resolvedMeta.Title
			}
			if resolvedMeta.ProjectID != "" && resolvedMeta.ProjectID != "outside-of-project" {
				ev.RawMeta["antigravity_project_id"] = resolvedMeta.ProjectID
			}
			if resolvedMeta.ProjectName != "" {
				ev.RawMeta["antigravity_project_name"] = resolvedMeta.ProjectName
			}
			if resolvedMeta.ParentConversationID != "" {
				ev.RawMeta["parent_conversation_id"] = resolvedMeta.ParentConversationID
			}
			if resolvedMeta.AgentName != "" {
				ev.RawMeta["subagent_name"] = resolvedMeta.AgentName
			}
			if sessionID != "" {
				rootID := agMeta.ResolveRootConversationID(sessionID)
				if rootID != "" && rootID != sessionID {
					ev.SessionID = rootID
					ev.RawMeta["subagent_session_id"] = sessionID
					if ev.Project.WorkspacePath == "" {
						rootProj, rootMeta := agMeta.ResolveProject(rootID, "")
						if rootProj.WorkspacePath != "" || rootProj.Key != "" {
							ev.Project = rootProj
						}
						if rootMeta.Title != "" && ev.RawMeta["conversation_title"] == nil {
							ev.RawMeta["conversation_title"] = rootMeta.Title
						}
					}
					ev.EventUID = buildDeterministicEventUID(
						ev.AgentType,
						ev.HookEvent,
						rootID,
						"sub:"+sessionID+":"+turnID,
						ev.Timestamp,
						ev.Prompt,
						ev.ResponseSummary,
					)
				}
			}
		}
	}

	res.Event = ev
	return nil
}

func extractAntigravityToolCalls(v any, tools *[]string, files *[]string) {
	arr, ok := v.([]any)
	if !ok {
		return
	}
	for _, item := range arr {
		tc, ok := item.(map[string]any)
		if !ok {
			continue
		}
		name := firstStr(tc, "name", "tool_name", "toolName")
		if fn := mapVal(tc, "function"); fn != nil && name == "" {
			name = firstStr(fn, "name")
			if args, ok := fn["arguments"]; ok {
				extractFilesFromValue(args, files)
			}
		}
		if name != "" {
			addUnique(tools, name)
		}
		for _, k := range []string{"arguments", "args", "input", "parameters"} {
			if val, exists := tc[k]; exists {
				extractFilesFromValue(val, files)
			}
		}
		extractFilesFromValue(tc, files)
	}
}

var _ = strings.TrimSpace
