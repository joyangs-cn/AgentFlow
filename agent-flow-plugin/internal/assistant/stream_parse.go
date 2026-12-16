package assistant

import (
	"encoding/json"
	"strings"

	"modelreporter/agent-flow/internal/i18n"
)

// StreamEvent represents a normalized event parsed from a local CLI stdout stream.
type StreamEvent struct {
	DeltaText string
	SessionID string
	ToolEvent *ToolEvent
	Error     string
	Done      bool
}

// StreamParser incrementally parses NDJSON (stream-json / codex --json) and plain-text CLI lines.
type StreamParser struct {
	emitted strings.Builder
}

// Text returns the full accumulated assistant text parsed so far.
func (p *StreamParser) Text() string {
	return p.emitted.String()
}

// ParseLine parses one line of CLI stdout and returns zero or more normalized StreamEvents.
func (p *StreamParser) ParseLine(rawLine string) []StreamEvent {
	trimmed := strings.TrimSpace(rawLine)
	if trimmed == "" {
		return nil
	}

	// Plain-text fallback when a CLI or wrapper outputs non-JSON text.
	if !strings.HasPrefix(trimmed, "{") {
		delta := rawLine
		if !strings.HasSuffix(delta, "\n") {
			delta += "\n"
		}
		p.emitted.WriteString(delta)
		return []StreamEvent{{DeltaText: delta}}
	}

	var obj map[string]any
	if err := json.Unmarshal([]byte(trimmed), &obj); err != nil {
		delta := rawLine
		if !strings.HasSuffix(delta, "\n") {
			delta += "\n"
		}
		p.emitted.WriteString(delta)
		return []StreamEvent{{DeltaText: delta}}
	}

	var events []StreamEvent

	// Extract session / conversation / thread ID wherever present.
	if sid := firstNonEmptyStr(obj, "session_id", "conversation_id", "thread_id", "chat_id"); sid != "" {
		events = append(events, StreamEvent{SessionID: sid})
	}

	evType := strings.ToLower(firstNonEmptyStr(obj, "type"))

	switch evType {
	case "system":
		// session_id already extracted above.
		return events

	case "stream_event":
		// Anthropic / Claude / CodeBuddy stream_event wrapper.
		if evMap, ok := obj["event"].(map[string]any); ok {
			if deltaMap, ok := evMap["delta"].(map[string]any); ok {
				deltaType := strings.ToLower(firstNonEmptyStr(deltaMap, "type"))
				if deltaType == "text_delta" || deltaType == "" {
					if txt := firstNonEmptyStr(deltaMap, "text"); txt != "" {
						p.emitted.WriteString(txt)
						events = append(events, StreamEvent{DeltaText: txt})
					}
				}
			}
			if cb, ok := evMap["content_block"].(map[string]any); ok {
				if strings.EqualFold(firstNonEmptyStr(cb, "type"), "tool_use") {
					name := firstNonEmptyStr(cb, "name")
					if name != "" {
						events = append(events, StreamEvent{
							ToolEvent: &ToolEvent{Name: name, Status: "running"},
						})
					}
				}
			}
		}
		return events

	case "assistant":
		// Claude / Cursor / CodeBuddy assistant message frame.
		if msg, ok := obj["message"].(map[string]any); ok {
			var blockText strings.Builder
			if contentArr, ok := msg["content"].([]any); ok {
				for _, rawItem := range contentArr {
					item, ok := rawItem.(map[string]any)
					if !ok {
						continue
					}
					itemType := strings.ToLower(firstNonEmptyStr(item, "type"))
					switch itemType {
					case "text", "":
						if t, ok := item["text"].(string); ok {
							blockText.WriteString(t)
						}
					case "tool_use":
						name := firstNonEmptyStr(item, "name")
						if name != "" {
							events = append(events, StreamEvent{
								ToolEvent: &ToolEvent{Name: name, Status: "running"},
							})
						}
					}
				}
			} else if contentStr, ok := msg["content"].(string); ok {
				blockText.WriteString(contentStr)
			}
			if blockText.Len() > 0 {
				if delta := p.applyTextCandidate(blockText.String(), true); delta != "" {
					events = append(events, StreamEvent{DeltaText: delta})
				}
			}
			return events
		}
		if txt := firstNonEmptyStr(obj, "text", "content"); txt != "" {
			if delta := p.applyTextCandidate(txt, true); delta != "" {
				events = append(events, StreamEvent{DeltaText: delta})
			}
		}
		return events

	case "user":
		// Tool results returned back to assistant in Claude/Cursor stream-json.
		if msg, ok := obj["message"].(map[string]any); ok {
			if contentArr, ok := msg["content"].([]any); ok {
				for _, rawItem := range contentArr {
					item, ok := rawItem.(map[string]any)
					if !ok {
						continue
					}
					if strings.EqualFold(firstNonEmptyStr(item, "type"), "tool_result") {
						status := "done"
						if isErr, _ := item["is_error"].(bool); isErr {
							status = "error"
						}
						events = append(events, StreamEvent{
							ToolEvent: &ToolEvent{
								Name:   firstNonEmptyStr(item, "tool_name", "name"),
								Status: status,
							},
						})
					}
				}
			}
		}
		return events

	case "tool_call":
		// Cursor / Antigravity tool call event.
		name := firstNonEmptyStr(obj, "name", "tool_name", "tool")
		if tc, ok := obj["tool_call"].(map[string]any); ok {
			if name == "" {
				name = firstNonEmptyStr(tc, "name", "tool_name", "tool")
			}
			for k := range tc {
				if name == "" && k != "id" && k != "status" {
					name = k
					break
				}
			}
		}
		if name != "" {
			status := strings.ToLower(firstNonEmptyStr(obj, "subtype", "status"))
			switch status {
			case "completed", "done", "success":
				status = "done"
			case "failed", "error":
				status = "error"
			default:
				status = "running"
			}
			events = append(events, StreamEvent{
				ToolEvent: &ToolEvent{
					Name:   name,
					Server: firstNonEmptyStr(obj, "server"),
					Status: status,
				},
			})
		}
		return events

	case "result":
		isErr, _ := obj["is_error"].(bool)
		if isErr {
			errMsg := firstNonEmptyStr(obj, "result", "error", "message")
			if errMsg == "" {
				errMsg = i18n.Pick("CLI 执行返回错误", "CLI returned an error")
			}
			events = append(events, StreamEvent{Error: errMsg, Done: true})
			return events
		}
		if resText := firstNonEmptyStr(obj, "result", "text", "content"); resText != "" {
			if delta := p.applyTextCandidate(resText, false); delta != "" {
				events = append(events, StreamEvent{DeltaText: delta})
			}
		}
		events = append(events, StreamEvent{Done: true})
		return events

	case "thread.started":
		return events

	case "item.started", "item.updated", "item.completed":
		item, _ := obj["item"].(map[string]any)
		if item == nil {
			return events
		}
		itemType := strings.ToLower(firstNonEmptyStr(item, "type"))
		switch itemType {
		case "agent_message":
			if txt := firstNonEmptyStr(item, "text", "message"); txt != "" {
				if evType == "item.completed" {
					if delta := p.applyTextCandidate(txt, false); delta != "" {
						events = append(events, StreamEvent{DeltaText: delta})
					}
				} else {
					if delta := p.applyTextCandidate(txt, true); delta != "" {
						events = append(events, StreamEvent{DeltaText: delta})
					}
				}
			}
		case "mcp_tool_call":
			status := strings.ToLower(firstNonEmptyStr(item, "status"))
			if status == "completed" {
				status = "done"
			} else if status == "failed" {
				status = "error"
			} else if status == "" {
				if evType == "item.completed" {
					status = "done"
				} else {
					status = "running"
				}
			}
			events = append(events, StreamEvent{
				ToolEvent: &ToolEvent{
					Name:   firstNonEmptyStr(item, "tool", "name"),
					Server: firstNonEmptyStr(item, "server"),
					Status: status,
				},
			})
		case "command_execution":
			if evType == "item.started" {
				events = append(events, StreamEvent{
					ToolEvent: &ToolEvent{
						Name:    "shell",
						Status:  "running",
						Summary: firstNonEmptyStr(item, "command"),
					},
				})
			} else if evType == "item.completed" {
				events = append(events, StreamEvent{
					ToolEvent: &ToolEvent{
						Name:   "shell",
						Status: "done",
					},
				})
			}
		}
		return events

	case "turn.completed":
		events = append(events, StreamEvent{Done: true})
		return events

	case "turn.failed", "error":
		errMsg := firstNonEmptyStr(obj, "message", "error")
		if errObj, ok := obj["error"].(map[string]any); ok && errMsg == "" {
			errMsg = firstNonEmptyStr(errObj, "message", "error")
		}
		if errMsg != "" {
			events = append(events, StreamEvent{Error: errMsg})
		}
		return events

	default:
		// Generic / Antigravity stream-json fallback handling.
		if deltaStr, ok := obj["delta"].(string); ok && deltaStr != "" {
			p.emitted.WriteString(deltaStr)
			events = append(events, StreamEvent{DeltaText: deltaStr})
			return events
		}
		if deltaMap, ok := obj["delta"].(map[string]any); ok {
			if txt := firstNonEmptyStr(deltaMap, "text", "content"); txt != "" {
				p.emitted.WriteString(txt)
				events = append(events, StreamEvent{DeltaText: txt})
				return events
			}
		}
		if txt := firstNonEmptyStr(obj, "text", "content", "result"); txt != "" {
			if delta := p.applyTextCandidate(txt, false); delta != "" {
				events = append(events, StreamEvent{DeltaText: delta})
			}
		}
		return events
	}
}

// applyTextCandidate reconciles cumulative or partial text blocks without duplicating already-emitted text.
func (p *StreamParser) applyTextCandidate(candidate string, allowAppendSeparate bool) string {
	if candidate == "" {
		return ""
	}
	cur := p.emitted.String()
	if cur == "" {
		p.emitted.WriteString(candidate)
		return candidate
	}
	if candidate == cur {
		return ""
	}
	if strings.HasPrefix(candidate, cur) {
		delta := candidate[len(cur):]
		p.emitted.WriteString(delta)
		return delta
	}
	if strings.Contains(cur, candidate) {
		return ""
	}
	if !allowAppendSeparate {
		// e.g. final "result" frame when text was already streamed via stream_event/deltas.
		return ""
	}
	// Separate assistant block (e.g. post-tool-use text). Separate with newline if needed.
	sep := ""
	if !strings.HasSuffix(cur, "\n") && !strings.HasPrefix(candidate, "\n") {
		sep = "\n\n"
	}
	delta := sep + candidate
	p.emitted.WriteString(delta)
	return delta
}

func firstNonEmptyStr(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}
