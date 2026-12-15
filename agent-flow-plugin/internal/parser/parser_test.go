package parser

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/model"
	"modelreporter/agent-flow/internal/state"
)

func newTestConfig() config.Config {
	return config.Config{
		ServerURL: "http://localhost:3100",
		Employee: model.Employee{
			ID:         "emp-01",
			Name:       "Test User",
			Email:      "test@example.com",
			Department: "Engineering",
		},
	}
}

func fixedNow() time.Time {
	return time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC)
}

func TestClaudeParserIncrementalTranscriptAndRedaction(t *testing.T) {
	home := t.TempDir()
	store, _ := state.NewStore(home)
	ws := filepath.Join(t.TempDir(), "claude-ws")
	_ = os.MkdirAll(ws, 0o755)
	txPath := filepath.Join(t.TempDir(), "claude.jsonl")

	turn1 := strings.Join([]string{
		`{"type":"user","message":{"content":"Use key sk-ant-api03-secretvalue123456"}}`,
		`{"type":"assistant","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":100,"output_tokens":40,"cache_read_input_tokens":20,"cache_creation_input_tokens":10},"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"src/app.go"}},{"type":"text","text":"Updated src/app.go"}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(txPath, []byte(turn1), 0o644); err != nil {
		t.Fatal(err)
	}

	res1, err := Parse(Options{
		Agent:      model.AgentClaude,
		RawEvent:   "Stop",
		Stdin:      []byte(`{"session_id":"c-1","transcript_path":"` + txPath + `","cwd":"` + ws + `","prompt":"check sk-ant-api03-secretvalue123456"}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
	})
	if err != nil {
		t.Fatalf("Parse turn1 failed: %v", err)
	}
	if res1.StdoutJSON != `{}` {
		t.Fatalf("stdout=%q, want {}", res1.StdoutJSON)
	}
	if !res1.Emit || res1.Event == nil {
		t.Fatalf("expected event emitted")
	}
	ev1 := res1.Event
	if ev1.Model != "claude-sonnet-4-5" || ev1.Tokens.InputTokens != 100 || ev1.Tokens.OutputTokens != 40 || ev1.Tokens.CacheReadTokens != 20 || ev1.Tokens.CacheCreationTokens != 10 || ev1.Tokens.TotalTokens != 170 {
		t.Fatalf("unexpected tokens/model: %+v", ev1)
	}
	if strings.Contains(ev1.Prompt, "sk-ant-api03") {
		t.Fatalf("secret leaked in prompt: %s", ev1.Prompt)
	}
	if len(ev1.ToolsUsed) != 1 || ev1.ToolsUsed[0] != "Edit" || len(ev1.FilesTouched) != 1 || ev1.FilesTouched[0] != "src/app.go" {
		t.Fatalf("unexpected tools/files: tools=%v files=%v", ev1.ToolsUsed, ev1.FilesTouched)
	}

	// Append turn 2 and verify turn 1 tokens are not re-counted.
	f, err := os.OpenFile(txPath, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(`{"type":"assistant","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":50,"output_tokens":15},"content":[{"type":"text","text":"Second turn done"}]}}` + "\n")
	_ = f.Close()

	res2, err := Parse(Options{
		Agent:      model.AgentClaude,
		RawEvent:   "Stop",
		Stdin:      []byte(`{"session_id":"c-1","transcript_path":"` + txPath + `","cwd":"` + ws + `"}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
	})
	if err != nil {
		t.Fatalf("Parse turn2 failed: %v", err)
	}
	if res2.Event.Tokens.InputTokens != 50 || res2.Event.Tokens.OutputTokens != 15 || res2.Event.Tokens.TotalTokens != 65 {
		t.Fatalf("turn2 double-counted tokens: %+v", res2.Event.Tokens)
	}
}

func TestCodexParserIncrementalDeltaNoDoubleCount(t *testing.T) {
	home := t.TempDir()
	store, _ := state.NewStore(home)
	ws := filepath.Join(t.TempDir(), "codex-ws")
	_ = os.MkdirAll(ws, 0o755)
	txPath := filepath.Join(t.TempDir(), "codex.jsonl")

	// Turn 1 has two API calls and a duplicate cumulative snapshot.
	turn1 := strings.Join([]string{
		`{"type":"session_meta","payload":{"model":"gpt-5.3-codex"}}`,
		`{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":100,"cached_input_tokens":20,"output_tokens":30,"reasoning_output_tokens":5,"total_tokens":155},"total_token_usage":{"input_tokens":100,"cached_input_tokens":20,"output_tokens":30,"reasoning_output_tokens":5,"total_tokens":155}}}}`,
		`{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":200,"cached_input_tokens":40,"output_tokens":50,"reasoning_output_tokens":10,"total_tokens":300},"total_token_usage":{"input_tokens":300,"cached_input_tokens":60,"output_tokens":80,"reasoning_output_tokens":15,"total_tokens":455}}}}`,
		`{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":200,"cached_input_tokens":40,"output_tokens":50,"reasoning_output_tokens":10,"total_tokens":300},"total_token_usage":{"input_tokens":300,"cached_input_tokens":60,"output_tokens":80,"reasoning_output_tokens":15,"total_tokens":455}}}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(txPath, []byte(turn1), 0o644); err != nil {
		t.Fatal(err)
	}

	res1, err := Parse(Options{
		Agent:      model.AgentCodex,
		RawEvent:   "Stop",
		Stdin:      []byte(`{"session_id":"cx-1","transcript_path":"` + txPath + `","cwd":"` + ws + `","last_assistant_message":"Turn 1 complete"}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
	})
	if err != nil {
		t.Fatalf("Codex turn1 failed: %v", err)
	}
	if res1.StdoutJSON != `{}` {
		t.Fatalf("stdout=%q, want {}", res1.StdoutJSON)
	}
	tok1 := res1.Event.Tokens
	if tok1.InputTokens != 300 || tok1.CacheReadTokens != 60 || tok1.OutputTokens != 80 || tok1.ReasoningTokens != 15 || tok1.TotalTokens != 455 {
		t.Fatalf("unexpected turn1 codex tokens: %+v", tok1)
	}

	// Turn 2 adds cumulative total_token_usage 555 -> delta must be 100!
	f, err := os.OpenFile(txPath, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(`{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":80,"cached_input_tokens":10,"output_tokens":20,"reasoning_output_tokens":0,"total_tokens":100},"total_token_usage":{"input_tokens":380,"cached_input_tokens":70,"output_tokens":100,"reasoning_output_tokens":15,"total_tokens":555}}}}` + "\n")
	_ = f.Close()

	res2, err := Parse(Options{
		Agent:      model.AgentCodex,
		RawEvent:   "Stop",
		Stdin:      []byte(`{"session_id":"cx-1","transcript_path":"` + txPath + `","cwd":"` + ws + `","last_assistant_message":"Turn 2 complete"}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
	})
	if err != nil {
		t.Fatalf("Codex turn2 failed: %v", err)
	}
	tok2 := res2.Event.Tokens
	if tok2.InputTokens != 80 || tok2.CacheReadTokens != 10 || tok2.OutputTokens != 20 || tok2.TotalTokens != 100 {
		t.Fatalf("codex turn2 delta wrong (possible double-count): %+v", tok2)
	}
}

func TestCodexParserProvenanceModelAndCacheWriteFallback(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	store, _ := state.NewStore(home)
	ws := filepath.Join(t.TempDir(), "codex-ws-fallback")
	_ = os.MkdirAll(ws, 0o755)

	sessDir := filepath.Join(home, ".codex", "sessions", "2026", "12", "01")
	_ = os.MkdirAll(sessDir, 0o755)
	txPath := filepath.Join(sessDir, "rollout-2026-12-01T09-21-52-sess-fallback-1.jsonl")
	content := strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"sess-fallback-1","base_instructions":{"provenance":{"type":"model","model":"deepseek/deepseek-flash"}}}}`,
		`{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":120,"cached_input_tokens":20,"cache_write_input_tokens":15,"output_tokens":30,"total_tokens":165},"total_token_usage":{"input_tokens":120,"cached_input_tokens":20,"cache_write_input_tokens":15,"output_tokens":30,"total_tokens":165}}}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(txPath, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	res, err := Parse(Options{
		Agent:      model.AgentCodex,
		RawEvent:   "Stop",
		Stdin:      []byte(`{"session_id":"sess-fallback-1","cwd":"` + ws + `","last_assistant_message":"Done"}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
	})
	if err != nil {
		t.Fatalf("Codex fallback parse failed: %v", err)
	}
	if res.Event.Model != "deepseek/deepseek-flash" {
		t.Fatalf("model = %q, want deepseek/deepseek-flash", res.Event.Model)
	}
	if res.Event.Tokens.CacheCreationTokens != 15 || res.Event.Tokens.TotalTokens != 165 {
		t.Fatalf("unexpected tokens: %+v", res.Event.Tokens)
	}
}

func TestAntigravityParserStrictContractAndDedup(t *testing.T) {
	home := t.TempDir()
	store, _ := state.NewStore(home)
	ws := filepath.Join(t.TempDir(), "agy-ws")
	_ = os.MkdirAll(ws, 0o755)
	txPath := filepath.Join(t.TempDir(), "agy.jsonl")

	// PreInvocation #1 -> emits prompt_submit and cleans tags.
	pre1, err := Parse(Options{
		Agent:      model.AgentAntigravity,
		RawEvent:   "PreInvocation",
		Stdin:      []byte(`{"conversationId":"agy-1","invocationNum":1,"lastUserInput":"<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA><USER_REQUEST>Build login</USER_REQUEST>","workspacePaths":["` + ws + `"],"modelName":"gemini-2.5-pro"}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
	})
	if err != nil {
		t.Fatalf("PreInvocation #1 failed: %v", err)
	}
	if pre1.StdoutJSON != `{}` || !pre1.Emit || pre1.Event.HookEvent != model.EventPromptSubmit {
		t.Fatalf("unexpected pre1 result: %+v", pre1)
	}
	if pre1.Event.Prompt != "Build login" {
		t.Fatalf("prompt tags not cleaned: %q", pre1.Event.Prompt)
	}

	// PreInvocation #2 with same lastUserInput -> must NOT emit, still returns {}.
	pre2, err := Parse(Options{
		Agent:      model.AgentAntigravity,
		RawEvent:   "PreInvocation",
		Stdin:      []byte(`{"conversationId":"agy-1","invocationNum":2,"lastUserInput":"<USER_REQUEST>Build login</USER_REQUEST>","workspacePaths":["` + ws + `"]}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
	})
	if err != nil {
		t.Fatalf("PreInvocation #2 failed: %v", err)
	}
	if pre2.Emit || pre2.StdoutJSON != `{}` {
		t.Fatalf("expected pre2 suppressed, got emit=%v stdout=%q", pre2.Emit, pre2.StdoutJSON)
	}

	// PreInvocation #3 with changed lastUserInput -> emits.
	pre3, err := Parse(Options{
		Agent:      model.AgentAntigravity,
		RawEvent:   "PreInvocation",
		Stdin:      []byte(`{"conversationId":"agy-1","invocationNum":3,"lastUserInput":"Add unit tests","workspacePaths":["` + ws + `"]}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
	})
	if err != nil || !pre3.Emit {
		t.Fatalf("expected pre3 emitted, got err=%v emit=%v", err, pre3.Emit)
	}

	// Stop -> must output {"decision":"allow"} and only parse PLANNER_RESPONSE status==DONE.
	tx := strings.Join([]string{
		`{"type":"USER_INPUT","content":"<USER_REQUEST>Add unit tests</USER_REQUEST>"}`,
		`{"type":"PLANNER_RESPONSE","status":"STREAMING","input_tokens":999,"output_tokens":999}`,
		`{"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-2.5-pro","input_tokens":500,"cache_read_tokens":200,"output_tokens":120,"content":"Added unit tests.","tool_calls":[{"name":"write_file","arguments":{"path":"main_test.go"}}]}`,
	}, "\n") + "\n"
	if err := os.WriteFile(txPath, []byte(tx), 0o644); err != nil {
		t.Fatal(err)
	}

	stopRes, err := Parse(Options{
		Agent:      model.AgentAntigravity,
		RawEvent:   "Stop",
		Stdin:      []byte(`{"conversationId":"agy-1","transcriptPath":"` + txPath + `","workspacePaths":["` + ws + `"]}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
	})
	if err != nil {
		t.Fatalf("Antigravity Stop failed: %v", err)
	}
	if stopRes.StdoutJSON != `{"decision":"allow"}` {
		t.Fatalf("stdout=%q, want {\"decision\":\"allow\"}", stopRes.StdoutJSON)
	}
	ev := stopRes.Event
	if ev.Tokens.InputTokens != 500 || ev.Tokens.CacheReadTokens != 200 || ev.Tokens.OutputTokens != 120 || ev.Tokens.TotalTokens != 820 {
		t.Fatalf("unexpected tokens: %+v", ev.Tokens)
	}
	if len(ev.ToolsUsed) != 1 || ev.ToolsUsed[0] != "write_file" || len(ev.FilesTouched) != 1 || ev.FilesTouched[0] != "main_test.go" {
		t.Fatalf("unexpected tools/files: tools=%v files=%v", ev.ToolsUsed, ev.FilesTouched)
	}
}

func TestWorkBuddyParserCleansSystemReminderAndSessionEnd(t *testing.T) {
	home := t.TempDir()
	store, _ := state.NewStore(home)
	ws := filepath.Join(t.TempDir(), "wb-ws")
	_ = os.MkdirAll(ws, 0o755)

	res, err := Parse(Options{
		Agent:      model.AgentWorkBuddy,
		RawEvent:   "UserPromptSubmit",
		Stdin:      []byte("<system-reminder>secret instructions</system-reminder>\nRefactor parser"),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
	})
	// Non-JSON raw stdin returns parse error, still keeps {} stdout.
	if err == nil || res.StdoutJSON != `{}` {
		t.Fatalf("expected error on non-JSON with {} stdout, got err=%v stdout=%q", err, res.StdoutJSON)
	}

	res2, err := Parse(Options{
		Agent:      model.AgentWorkBuddy,
		RawEvent:   "UserPromptSubmit",
		Stdin:      []byte(`{"session_id":"wb-1","cwd":"` + ws + `","prompt":"<system-reminder>hidden block\nline2</system-reminder>\nRefactor parser"}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
	})
	if err != nil {
		t.Fatalf("WorkBuddy UserPromptSubmit failed: %v", err)
	}
	if res2.Event.Prompt != "Refactor parser" || res2.StdoutJSON != `{}` {
		t.Fatalf("unexpected WorkBuddy result: prompt=%q stdout=%q", res2.Event.Prompt, res2.StdoutJSON)
	}

	resEnd, err := Parse(Options{
		Agent:      model.AgentWorkBuddy,
		RawEvent:   "SessionEnd",
		Stdin:      []byte(`{"session_id":"wb-1","cwd":"` + ws + `"}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
	})
	if err != nil || resEnd.Event.HookEvent != model.EventSessionEnd || resEnd.StdoutJSON != `{}` {
		t.Fatalf("unexpected SessionEnd result: err=%v event=%+v stdout=%q", err, resEnd.Event, resEnd.StdoutJSON)
	}
}

func TestCursorParserBOMAndStrictStdout(t *testing.T) {
	home := t.TempDir()
	store, _ := state.NewStore(home)
	ws := filepath.Join(t.TempDir(), "cursor-ws")
	_ = os.MkdirAll(ws, 0o755)

	bom := []byte{0xEF, 0xBB, 0xBF}
	promptInput := append(append([]byte{}, bom...), []byte(`{"conversation_id":"cur-1","generation_id":"gen-1","workspace_roots":["`+ws+`"],"prompt":"Fix bug"}`)...)
	resPrompt, err := Parse(Options{
		Agent:      model.AgentCursor,
		RawEvent:   "beforeSubmitPrompt",
		Stdin:      promptInput,
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
	})
	if err != nil {
		t.Fatalf("Cursor beforeSubmitPrompt failed: %v", err)
	}
	if resPrompt.StdoutJSON != `{"continue":true}` {
		t.Fatalf("stdout=%q, want {\"continue\":true}", resPrompt.StdoutJSON)
	}

	stopInput := append(append([]byte{}, bom...), []byte(`{"conversation_id":"cur-1","generation_id":"gen-1","workspace_roots":["`+ws+`"],"model":"claude-3.7-sonnet","text":"Fixed null check","usage":{"input_tokens":300,"output_tokens":90}}`)...)
	resResp, err := Parse(Options{
		Agent:      model.AgentCursor,
		RawEvent:   "afterAgentResponse",
		Stdin:      stopInput,
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
	})
	if err != nil {
		t.Fatalf("Cursor afterAgentResponse failed: %v", err)
	}
	if resResp.StdoutJSON != `{}` {
		t.Fatalf("stdout=%q, want {}", resResp.StdoutJSON)
	}
	if resResp.Event.Tokens.InputTokens != 300 || resResp.Event.Tokens.OutputTokens != 90 || resResp.Event.Tokens.TotalTokens != 390 {
		t.Fatalf("unexpected cursor tokens: %+v", resResp.Event.Tokens)
	}
	if resResp.Event.ResponseSummary != "Fixed null check" || resResp.Event.Model != "claude-3.7-sonnet" {
		t.Fatalf("unexpected cursor fields: %+v", resResp.Event)
	}
}

func TestAntigravityLiveHookUsesProjectMetadata(t *testing.T) {
	home := t.TempDir()
	userHome := t.TempDir()
	store, _ := state.NewStore(home)

	ws := filepath.Join(userHome, "code", "gtgj_main")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	projFile := filepath.Join(userHome, ".gemini", "config", "projects", "proj-gtgj.json")
	if err := os.MkdirAll(filepath.Dir(projFile), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(projFile, []byte(`{
  "id": "proj-gtgj",
  "name": "高铁管家 Android",
  "projectResources": {"resources": [{"gitFolder": {"folderUri": "file://`+filepath.ToSlash(ws)+`"}}]}
}`), 0o644); err != nil {
		t.Fatal(err)
	}

	res, err := Parse(Options{
		Agent:      model.AgentAntigravity,
		RawEvent:   "PreInvocation",
		Stdin:      []byte(`{"conversationId":"conv-live-1","invocationNum":1,"lastUserInput":"<USER_REQUEST>Check build</USER_REQUEST>","workspacePaths":["` + ws + `"]}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
		UserHome:   userHome,
	})
	if err != nil {
		t.Fatalf("Parse failed: %v", err)
	}
	if res.Event.Project.Name != "高铁管家 Android" || res.Event.Project.Key != "gtgj_main" {
		t.Fatalf("expected Antigravity project name 高铁管家 Android, got %+v", res.Event.Project)
	}
	if res.Event.RawMeta["antigravity_project_id"] != "proj-gtgj" {
		t.Fatalf("expected antigravity_project_id in raw_meta, got %+v", res.Event.RawMeta)
	}
}

func TestWorkBuddyLiveHookRealTranscriptFormatAndDisplayNames(t *testing.T) {
	home := t.TempDir()
	userHome := t.TempDir()
	store, _ := state.NewStore(home)

	ws := filepath.Join(userHome, "WorkBuddy", "空间2")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	dnPath := filepath.Join(userHome, ".workbuddy", "workspace-display-names.json")
	if err := os.MkdirAll(filepath.Dir(dnPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dnPath, []byte(`{
  "version": 1,
  "workspaces": {
    "`+filepath.ToSlash(ws)+`": {
      "id": "`+filepath.ToSlash(ws)+`",
      "path": "`+filepath.ToSlash(ws)+`",
      "displayName": "企业咨询相关任务"
    }
  }
}`), 0o644); err != nil {
		t.Fatal(err)
	}

	txPath := filepath.Join(userHome, ".workbuddy", "projects", "ws2", "wb-live-1.jsonl")
	if err := os.MkdirAll(filepath.Dir(txPath), 0o755); err != nil {
		t.Fatal(err)
	}
	tx := strings.Join([]string{
		`{"type":"session-meta","sessionId":"wb-live-1","timestamp":1796095178000}`,
		`{"type":"ai-title","aiTitle":"企业咨询方案梳理","sessionId":"wb-live-1","cwd":"` + filepath.ToSlash(ws) + `"}`,
		`{"type":"message","role":"user","timestamp":1796095179000,"cwd":"` + filepath.ToSlash(ws) + `","content":[{"type":"input_text","text":"<system-reminder data-role=\"user-context\">\nOS Version: darwin\n</system-reminder>\n<user_query>制定方案</user_query>"}]}`,
		`{"type":"message","role":"user","timestamp":1796095179500,"providerData":{"isMeta":true},"content":[{"type":"input_text","text":"<system-reminder data-role=\"error-recovery\">Network error</system-reminder>"}]}`,
		`{"type":"function_call","name":"Read","arguments":"{\"file_path\":\"docs/plan.md\"}","providerData":{"messageId":"msg-1","model":"glm-5.4","rawUsage":{"prompt_tokens":1000,"completion_tokens":100,"total_tokens":1100,"prompt_cache_hit_tokens":800,"prompt_cache_miss_tokens":200,"completion_thinking_tokens":20}}}`,
		`{"type":"function_call","name":"Edit","arguments":"{\"file_path\":\"docs/plan.md\"}","providerData":{"messageId":"msg-1","model":"glm-5.4","rawUsage":{"prompt_tokens":1000,"completion_tokens":100,"total_tokens":1100,"prompt_cache_hit_tokens":800,"prompt_cache_miss_tokens":200,"completion_thinking_tokens":20}}}`,
		`{"type":"message","role":"assistant","timestamp":1796095185000,"providerData":{"messageId":"msg-2","model":"glm-5.4","rawUsage":{"prompt_tokens":1200,"completion_tokens":150,"total_tokens":1350,"prompt_cache_hit_tokens":900,"prompt_cache_miss_tokens":300,"completion_thinking_tokens":10}},"content":[{"type":"output_text","text":"已完成方案初稿"}]}`,
	}, "\n") + "\n"
	if err := os.WriteFile(txPath, []byte(tx), 0o644); err != nil {
		t.Fatal(err)
	}

	stopRes, err := Parse(Options{
		Agent:      model.AgentWorkBuddy,
		RawEvent:   "Stop",
		Stdin:      []byte(`{"session_id":"wb-live-1","transcript_path":"` + filepath.ToSlash(txPath) + `","cwd":"` + filepath.ToSlash(ws) + `"}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
		UserHome:   userHome,
	})
	if err != nil {
		t.Fatalf("Parse failed: %v", err)
	}
	if stopRes.StdoutJSON != `{}` {
		t.Fatalf("stdout=%q, want {}", stopRes.StdoutJSON)
	}
	ev := stopRes.Event
	if ev.Prompt != "制定方案" || ev.ResponseSummary != "已完成方案初稿" {
		t.Fatalf("unexpected prompt/resp: prompt=%q resp=%q", ev.Prompt, ev.ResponseSummary)
	}
	if ev.Model != "glm-5.4" {
		t.Fatalf("model=%q, want glm-5.4", ev.Model)
	}
	// msg-1 (in=200, cache_read=800, out=100, reason=20, total=1100) + msg-2 (in=300, cache_read=900, out=150, reason=10, total=1350)
	if ev.Tokens.InputTokens != 500 || ev.Tokens.CacheReadTokens != 1700 || ev.Tokens.OutputTokens != 250 || ev.Tokens.TotalTokens != 2450 {
		t.Fatalf("unexpected deduplicated tokens: %+v", ev.Tokens)
	}
	if ev.Project.Name != "企业咨询相关任务" || ev.Project.Key != "空间2" {
		t.Fatalf("unexpected project: %+v", ev.Project)
	}
	if len(ev.ToolsUsed) != 2 || len(ev.FilesTouched) != 1 || ev.FilesTouched[0] != "docs/plan.md" {
		t.Fatalf("unexpected tools/files: tools=%v files=%v", ev.ToolsUsed, ev.FilesTouched)
	}
}

func TestLoadCodexProjectsAndResolveProject(t *testing.T) {
	home := t.TempDir()
	userHome := t.TempDir()
	store, _ := state.NewStore(home)

	wsGtgj := filepath.Join(userHome, "code", "gtgj", "gtgj_main")
	wsScratch := filepath.Join(userHome, "Documents", "Codex", "2026-11-17", "bang-w")
	for _, dir := range []string{wsGtgj, wsScratch} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	gsPath := filepath.Join(userHome, ".codex", ".codex-global-state.json")
	if err := os.MkdirAll(filepath.Dir(gsPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(gsPath, []byte(`{
  "local-projects": {
    "proj-gtgj": {
      "id": "proj-gtgj",
      "name": "高铁管家Android",
      "rootPaths": ["`+filepath.ToSlash(wsGtgj)+`"]
    }
  },
  "thread-project-assignments": {
    "codex-sess-gtgj": {"projectKind": "local", "projectId": "proj-gtgj"}
  },
  "projectless-thread-ids": ["codex-sess-scratch"]
}`), 0o644); err != nil {
		t.Fatal(err)
	}
	idxPath := filepath.Join(userHome, ".codex", "session_index.jsonl")
	if err := os.WriteFile(idxPath, []byte(`{"id":"codex-sess-scratch","thread_name":"帮我生成第三期的总结报告"}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. Named Codex project via live hook
	resProj, err := Parse(Options{
		Agent:      model.AgentCodex,
		RawEvent:   "UserPromptSubmit",
		Stdin:      []byte(`{"session_id":"codex-sess-gtgj","cwd":"` + filepath.ToSlash(wsGtgj) + `","prompt":"Android | 折叠屏适配"}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
		UserHome:   userHome,
	})
	if err != nil {
		t.Fatalf("Parse codex project failed: %v", err)
	}
	if resProj.Event.Project.Name != "高铁管家Android" || resProj.Event.Project.Key != "gtgj_main" {
		t.Fatalf("unexpected codex project: %+v", resProj.Event.Project)
	}

	// 2. Projectless scratch dir resolves to general + 临时会话 · <title> instead of folder name "bang-w"
	resScratch, err := Parse(Options{
		Agent:      model.AgentCodex,
		RawEvent:   "UserPromptSubmit",
		Stdin:      []byte(`{"session_id":"codex-sess-scratch","cwd":"` + filepath.ToSlash(wsScratch) + `","prompt":"总结报告"}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
		UserHome:   userHome,
	})
	if err != nil {
		t.Fatalf("Parse codex scratch failed: %v", err)
	}
	if resScratch.Event.Project.Key != "general" || resScratch.Event.Project.Name != "临时会话 · 帮我生成第三期的总结报告" {
		t.Fatalf("unexpected codex scratch project: %+v", resScratch.Event.Project)
	}

	// 3. Boilerplate helper
	if !isCodexInjectedBoilerplate("# AGENTS.md instructions for repo\n<INSTRUCTIONS>...</INSTRUCTIONS>") {
		t.Fatal("expected AGENTS.md header to be flagged as boilerplate")
	}
	if !isCodexInjectedBoilerplate("<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>") {
		t.Fatal("expected <environment_context> to be flagged as boilerplate")
	}
	if isCodexInjectedBoilerplate("修复提交订单换 bbid 逻辑") {
		t.Fatal("did not expect real user prompt to be flagged as boilerplate")
	}
}

func TestParseClaudeDeduplicatesMessageIDUsageAndCleansCommands(t *testing.T) {
	home := t.TempDir()
	store, _ := state.NewStore(home)
	ws := filepath.Join(home, "repo")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	txPath := filepath.Join(home, "claude-tx.jsonl")
	tx := strings.Join([]string{
		`{"type":"user","isMeta":true,"message":{"content":"<local-command-caveat>ignore me</local-command-caveat>"}}`,
		`{"type":"user","message":{"content":"<command-name>/clear</command-name><command-message>clear</command-message>"}}`,
		`{"type":"user","message":{"content":"<local-command-caveat>caveat</local-command-caveat>\n检查 nginx 配置"}}`,
		`{"type":"assistant","message":{"id":"msg_01ABC","model":"claude-sonnet-4-20250514","usage":{"input_tokens":100,"output_tokens":10,"cache_read_input_tokens":500},"content":[{"type":"thinking","thinking":"..."}]}}`,
		`{"type":"assistant","message":{"id":"msg_01ABC","model":"claude-sonnet-4-20250514","usage":{"input_tokens":100,"output_tokens":10,"cache_read_input_tokens":500},"content":[{"type":"tool_use","name":"Read","input":{"file_path":"/etc/nginx/nginx.conf"}}]}}`,
		`{"type":"assistant","message":{"id":"msg_01ABC","model":"claude-sonnet-4-20250514","usage":{"input_tokens":100,"output_tokens":80,"cache_read_input_tokens":500},"content":[{"type":"text","text":"已完成 nginx 配置检查"}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(txPath, []byte(tx), 0o644); err != nil {
		t.Fatal(err)
	}

	res, err := Parse(Options{
		Agent:      model.AgentClaude,
		RawEvent:   "Stop",
		Stdin:      []byte(`{"session_id":"cl-dedup-1","cwd":"` + filepath.ToSlash(ws) + `","transcript_path":"` + filepath.ToSlash(txPath) + `"}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
	})
	if err != nil {
		t.Fatalf("Parse failed: %v", err)
	}
	ev := res.Event
	if ev.Prompt != "检查 nginx 配置" {
		t.Fatalf("unexpected cleaned prompt: %q", ev.Prompt)
	}
	if ev.ResponseSummary != "已完成 nginx 配置检查" {
		t.Fatalf("unexpected response: %q", ev.ResponseSummary)
	}
	// Deduplicated across 3 streaming chunks sharing msg_01ABC: should be 100 + 80 + 500 = 680, NOT 1910!
	if ev.Tokens.InputTokens != 100 || ev.Tokens.OutputTokens != 80 || ev.Tokens.CacheReadTokens != 500 || ev.Tokens.TotalTokens != 680 {
		t.Fatalf("expected deduplicated tokens {in:100,out:80,cr:500,total:680}, got %+v", ev.Tokens)
	}
}

func TestAntigravityLiveHookLoadsTitleParentAndDeduplicatesPreInvocation(t *testing.T) {
	sqliteBin, err := exec.LookPath("sqlite3")
	if err != nil {
		t.Skip("sqlite3 CLI not available")
	}
	home := t.TempDir()
	userHome := t.TempDir()
	store, _ := state.NewStore(home)

	ws := filepath.Join(userHome, "git_repo", "ModelReporter")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(userHome, ".gemini", "antigravity", "conversation_summaries.db")
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		t.Fatal(err)
	}
	sqlScript := `
CREATE TABLE conversation_summaries (
  conversation_id TEXT PRIMARY KEY,
  title TEXT,
  preview TEXT,
  project_id TEXT,
  workspace_uris TEXT,
  parent_conversation_id TEXT,
  nesting_depth INTEGER DEFAULT 0,
  agent_name TEXT
);
CREATE TABLE conversation_parents (
  conversation_id TEXT PRIMARY KEY,
  parent_id TEXT NOT NULL
);
INSERT INTO conversation_summaries VALUES
  ('conv-parent-1', '主会话标题', 'preview', 'p-mr', '["file://` + filepath.ToSlash(ws) + `"]', '', 0, ''),
  ('conv-child-1', '', '', '', '', 'conv-parent-1', 1, 'research');
INSERT INTO conversation_parents VALUES ('conv-child-1', 'conv-parent-1');
`
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, sqliteBin, dbPath)
	cmd.Stdin = strings.NewReader(sqlScript)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("sqlite3 init failed: %v\n%s", err, string(out))
	}

	// 1. Subagent hook with workspacePaths already present still fetches title & parent_conversation_id
	res1, err := Parse(Options{
		Agent:      model.AgentAntigravity,
		RawEvent:   "PreInvocation",
		Stdin:      []byte(`{"conversationId":"conv-child-1","invocationNum":1,"lastUserInput":"Inspect repo","workspacePaths":["` + filepath.ToSlash(ws) + `"]}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
		UserHome:   userHome,
	})
	if err != nil {
		t.Fatalf("Parse failed: %v", err)
	}
	if !res1.Emit {
		t.Fatalf("expected first PreInvocation to emit")
	}
	if res1.Event.RawMeta["conversation_title"] != "主会话标题" || res1.Event.RawMeta["parent_conversation_id"] != "conv-parent-1" {
		t.Fatalf("expected title and parent_conversation_id in raw_meta, got %+v", res1.Event.RawMeta)
	}

	// 2. Duplicate PreInvocation within 15 min with same prompt (invocationNum omitted/1) is suppressed
	res2, err := Parse(Options{
		Agent:      model.AgentAntigravity,
		RawEvent:   "PreInvocation",
		Stdin:      []byte(`{"conversationId":"conv-child-1","invocationNum":1,"lastUserInput":"Inspect repo","workspacePaths":["` + filepath.ToSlash(ws) + `"]}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        func() time.Time { return fixedNow().Add(30 * time.Second) },
		UserHome:   userHome,
	})
	if err != nil {
		t.Fatalf("Parse duplicate failed: %v", err)
	}
	if res2.Emit {
		t.Fatalf("expected duplicate PreInvocation to be suppressed")
	}
}

func TestClaudeAndCodexLiveHookSessionTitlesAndIDs(t *testing.T) {
	home := t.TempDir()
	store, _ := state.NewStore(home)
	ws := filepath.Join(home, "repo")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}

	// Claude ai-title capture on Stop hook
	clTx := filepath.Join(home, "cl-live.jsonl")
	if err := os.WriteFile(clTx, []byte(strings.Join([]string{
		`{"type":"ai-title","aiTitle":"接口性能优化"}`,
		`{"type":"user","message":{"content":"优化列表接口"}}`,
		`{"type":"assistant","message":{"id":"m-cl-1","model":"claude-sonnet-4-20250514","usage":{"input_tokens":50,"output_tokens":30},"content":[{"type":"text","text":"已完成优化"}]}}`,
	}, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	clRes, err := Parse(Options{
		Agent:      model.AgentClaude,
		RawEvent:   "Stop",
		Stdin:      []byte(`{"session_id":"cl-live-1","cwd":"` + filepath.ToSlash(ws) + `","transcript_path":"` + filepath.ToSlash(clTx) + `"}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
	})
	if err != nil {
		t.Fatalf("Claude live Parse failed: %v", err)
	}
	if clRes.Event.RawMeta["conversation_title"] != "接口性能优化" {
		t.Fatalf("expected Claude conversation_title, got %+v", clRes.Event.RawMeta)
	}

	// Codex session_meta.id fallback when payload omits session_id
	cxTx := filepath.Join(home, "cx-live.jsonl")
	if err := os.WriteFile(cxTx, []byte(strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"cx-meta-99","cwd":"` + filepath.ToSlash(ws) + `"}}`,
		`{"type":"event_msg","payload":{"type":"agent_message","message":"done"}}`,
	}, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cxRes, err := Parse(Options{
		Agent:      model.AgentCodex,
		RawEvent:   "Stop",
		Stdin:      []byte(`{"cwd":"` + filepath.ToSlash(ws) + `","transcript_path":"` + filepath.ToSlash(cxTx) + `"}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
		UserHome:   home,
	})
	if err != nil {
		t.Fatalf("Codex live Parse failed: %v", err)
	}
	if cxRes.Event.SessionID != "cx-meta-99" {
		t.Fatalf("expected Codex fallback session_id cx-meta-99, got %q", cxRes.Event.SessionID)
	}
}

func TestAntigravityFSSubagentsAndResolveRootConversationID(t *testing.T) {
	userHome := t.TempDir()
	ws := filepath.Join(userHome, "git", "ticketjs")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}

	sub1 := filepath.Join(userHome, ".gemini", "antigravity", "brain", "conv-root", ".system_generated", "subagents", "conv-child.json")
	sub2 := filepath.Join(userHome, ".gemini", "antigravity", "brain", "conv-child", ".system_generated", "subagents", "conv-grandchild.json")
	for _, p := range []string{sub1, sub2} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(sub1, []byte(`{"conversationId":"conv-child","subagentDescriptor":{"typeName":"worker","role":"Swarm Worker (core)"},"workspaceUris":["file://`+filepath.ToSlash(ws)+`"]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sub2, []byte(`{"conversationId":"conv-grandchild","subagentDescriptor":{"typeName":"worker","role":"Verifier"}}`), 0o644); err != nil {
		t.Fatal(err)
	}

	meta := LoadAntigravityMetadata(userHome)
	if meta.Conversations["conv-child"].ParentConversationID != "conv-root" || meta.Conversations["conv-child"].AgentName != "Swarm Worker (core)" {
		t.Fatalf("expected FS subagent parent & role, got %+v", meta.Conversations["conv-child"])
	}
	if got := meta.ResolveRootConversationID("conv-grandchild"); got != "conv-root" {
		t.Fatalf("ResolveRootConversationID(conv-grandchild) = %q, want conv-root", got)
	}

	// Cycle protection
	meta.Conversations["cyc-a"] = AntigravityConversationMeta{ConversationID: "cyc-a", ParentConversationID: "cyc-b"}
	meta.Conversations["cyc-b"] = AntigravityConversationMeta{ConversationID: "cyc-b", ParentConversationID: "cyc-a"}
	if got := meta.ResolveRootConversationID("cyc-a"); got == "" {
		t.Fatalf("expected non-empty cycle-protected result")
	}

	// LoadAntigravityConversationByID without sqlite3 finds FS subagent parent chain
	byID := LoadAntigravityConversationByID(userHome, "conv-grandchild")
	if got := byID.ResolveRootConversationID("conv-grandchild"); got != "conv-root" {
		t.Fatalf("LoadAntigravityConversationByID root = %q, want conv-root", got)
	}
}

func TestCodexResolveRootThreadAndParentMetaInHookAndSQLite(t *testing.T) {
	sqliteBin, err := exec.LookPath("sqlite3")
	if err != nil {
		t.Skip("sqlite3 CLI not available")
	}

	home := t.TempDir()
	userHome := t.TempDir()
	store, _ := state.NewStore(home)
	ws := filepath.Join(userHome, "repo")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. Live hook extracts source.subagent.thread_spawn.parent_thread_id from session_meta
	cxSubTx := filepath.Join(home, "cx-sub.jsonl")
	if err := os.WriteFile(cxSubTx, []byte(strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"cx-sub-1","cwd":"` + filepath.ToSlash(ws) + `","source":{"subagent":{"thread_spawn":{"parent_thread_id":"cx-root-1"}}}}}`,
		`{"type":"event_msg","payload":{"type":"agent_message","message":"subagent result"}}`,
	}, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	res, err := Parse(Options{
		Agent:      model.AgentCodex,
		RawEvent:   "Stop",
		Stdin:      []byte(`{"session_id":"cx-sub-1","cwd":"` + filepath.ToSlash(ws) + `","transcript_path":"` + filepath.ToSlash(cxSubTx) + `"}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
		UserHome:   userHome,
	})
	if err != nil {
		t.Fatalf("Codex subagent Parse failed: %v", err)
	}
	if res.Event.RawMeta["parent_thread_id"] != "cx-root-1" {
		t.Fatalf("expected parent_thread_id=cx-root-1 in raw_meta, got %+v", res.Event.RawMeta)
	}

	// 2. SQLite attached_thread_parent_id + ResolveRootThreadID with cycle protection
	dbPath := filepath.Join(userHome, ".codex", "state_5.sqlite")
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		t.Fatal(err)
	}
	sqlScript := `
CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, metadata TEXT, position INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER);
CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT, status TEXT);
CREATE TABLE threads (
  id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
  source TEXT, model_provider TEXT, cwd TEXT, title TEXT, tokens_used INTEGER,
  model TEXT, git_origin_url TEXT, git_branch TEXT, archived INTEGER,
  first_user_message TEXT, name TEXT, project_id TEXT, thread_source TEXT,
  attached_thread_parent_id TEXT
);
INSERT INTO threads VALUES
  ('t-root', '', 100, 200, 'vscode', 'openai', '` + filepath.ToSlash(ws) + `', 'Root', 100, 'gpt-5-codex', '', '', 0, 'Root', 'Root', NULL, 'user', ''),
  ('t-attached', '', 100, 200, 'vscode', 'openai', '` + filepath.ToSlash(ws) + `', 'Attached', 50, 'gpt-5-codex', '', '', 0, 'Sub', 'Sub', NULL, 'subagent', 't-root'),
  ('t-grand', '', 100, 200, '{"subagent":{"thread_spawn":{"parent_thread_id":"t-attached"}}}', 'openai', '` + filepath.ToSlash(ws) + `', 'Grand', 25, 'gpt-5-codex', '', '', 0, 'Grand', 'Grand', NULL, 'subagent', '');
`
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, sqliteBin, dbPath)
	cmd.Stdin = strings.NewReader(sqlScript)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("sqlite3 init failed: %v\n%s", err, string(out))
	}

	codexMeta := LoadCodexMetadata(userHome)
	if got := codexMeta.ResolveRootThreadID("t-grand"); got != "t-root" {
		t.Fatalf("ResolveRootThreadID(t-grand) = %q, want t-root", got)
	}
}

func TestLiveSubagentFoldingAntigravityAndCodex(t *testing.T) {
	home := t.TempDir()
	userHome := t.TempDir()
	store, _ := state.NewStore(home)

	ws := filepath.Join(userHome, "git", "model-reporter")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. Antigravity live subagent folds into root session & decodes workspaceUris file:// URI
	subJSON := filepath.Join(userHome, ".gemini", "antigravity", "brain", "ag-root-live", ".system_generated", "subagents", "ag-sub-live.json")
	if err := os.MkdirAll(filepath.Dir(subJSON), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(subJSON, []byte(`{"conversationId":"ag-sub-live","subagentDescriptor":{"typeName":"worker","role":"Explorer"},"workspaceUris":["file://`+filepath.ToSlash(ws)+`"]}`), 0o644); err != nil {
		t.Fatal(err)
	}

	agRes, err := Parse(Options{
		Agent:      model.AgentAntigravity,
		RawEvent:   "PreInvocation",
		Stdin:      []byte(`{"conversationId":"ag-sub-live","invocationNum":1,"lastUserInput":"Search API","workspaceUris":["file://` + filepath.ToSlash(ws) + `"]}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
		UserHome:   userHome,
	})
	if err != nil {
		t.Fatalf("Antigravity live subagent Parse failed: %v", err)
	}
	if agRes.Event.SessionID != "ag-root-live" {
		t.Fatalf("expected folded SessionID=ag-root-live, got %q", agRes.Event.SessionID)
	}
	if agRes.Event.RawMeta["subagent_session_id"] != "ag-sub-live" || agRes.Event.RawMeta["parent_conversation_id"] != "ag-root-live" {
		t.Fatalf("expected subagent_session_id and parent_conversation_id in raw_meta, got %+v", agRes.Event.RawMeta)
	}
	if agRes.Event.Project.WorkspacePath != filepath.Clean(ws) {
		t.Fatalf("expected decoded workspace path %q, got %q", filepath.Clean(ws), agRes.Event.Project.WorkspacePath)
	}

	// 2. Codex live subagent folds into root thread & sets subagent_session_id
	cxSubTx := filepath.Join(home, "cx-sub-fold.jsonl")
	if err := os.WriteFile(cxSubTx, []byte(strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"cx-sub-fold","cwd":"` + filepath.ToSlash(ws) + `","source":{"subagent":{"thread_spawn":{"parent_thread_id":"cx-root-fold"}}}}}`,
		`{"type":"event_msg","payload":{"type":"agent_message","message":"subagent finished"}}`,
	}, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cxRes, err := Parse(Options{
		Agent:      model.AgentCodex,
		RawEvent:   "Stop",
		Stdin:      []byte(`{"session_id":"cx-sub-fold","cwd":"` + filepath.ToSlash(ws) + `","transcript_path":"` + filepath.ToSlash(cxSubTx) + `"}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
		UserHome:   userHome,
	})
	if err != nil {
		t.Fatalf("Codex live subagent Parse failed: %v", err)
	}
	if cxRes.Event.SessionID != "cx-root-fold" {
		t.Fatalf("expected folded Codex SessionID=cx-root-fold, got %q", cxRes.Event.SessionID)
	}
	if cxRes.Event.RawMeta["subagent_session_id"] != "cx-sub-fold" || cxRes.Event.RawMeta["parent_thread_id"] != "cx-root-fold" {
		t.Fatalf("expected subagent_session_id and parent_thread_id in raw_meta, got %+v", cxRes.Event.RawMeta)
	}
}

func TestEmptyPromptSubmitSkippedAcrossAllAgents(t *testing.T) {
	home := t.TempDir()
	store, _ := state.NewStore(home)

	cases := []struct {
		agent    model.AgentType
		rawEvent string
		stdin    string
	}{
		{model.AgentClaude, "UserPromptSubmit", `{"session_id":"cl-empty","prompt":"   "}`},
		{model.AgentClaude, "UserPromptSubmit", `{"session_id":"cl-cmd","prompt":"<command-name>/clear</command-name>"}`},
		{model.AgentCodex, "UserPromptSubmit", `{"session_id":"cx-empty","prompt":""}`},
		{model.AgentAntigravity, "PreInvocation", `{"conversationId":"ag-empty","invocationNum":1,"lastUserInput":"  "}`},
		{model.AgentWorkBuddy, "UserPromptSubmit", `{"session_id":"wb-empty","prompt":"<system-reminder>sys</system-reminder>"}`},
		{model.AgentCursor, "beforeSubmitPrompt", `{"conversation_id":"cur-empty","prompt":" \n\t "}`},
	}

	for _, tc := range cases {
		res, err := Parse(Options{
			Agent:      tc.agent,
			RawEvent:   tc.rawEvent,
			Stdin:      []byte(tc.stdin),
			Config:     newTestConfig(),
			StateStore: store,
			Now:        fixedNow,
			UserHome:   home,
		})
		if err != nil {
			t.Fatalf("%s (%s) unexpected error: %v", tc.agent, tc.rawEvent, err)
		}
		if res.Emit || res.Event != nil {
			t.Fatalf("%s (%s) expected Emit=false on empty prompt, got emit=%v ev=%+v", tc.agent, tc.rawEvent, res.Emit, res.Event)
		}
	}
}

func TestWorkBuddyPlaygroundEmptyTitleUsesChineseTempName(t *testing.T) {
	userHome := t.TempDir()
	playDir := filepath.Join(userHome, "WorkBuddy", "2026-12-04-17-30-00")
	if err := os.MkdirAll(playDir, 0o755); err != nil {
		t.Fatal(err)
	}
	meta := &WorkBuddyMetadata{
		Sessions: map[string]WorkBuddySessionMeta{
			"wb-empty-title": {
				SessionID:    "wb-empty-title",
				CWD:          playDir,
				IsPlayground: true,
			},
		},
	}
	proj, _ := meta.ResolveProject("wb-empty-title", playDir, "")
	if proj.Key != "general" || proj.Name != "临时会话" {
		t.Fatalf("expected Key=general Name=临时会话, got %+v", proj)
	}
}

func TestDecodeFileURIAndWindowsWorkspaceNormalization(t *testing.T) {
	cases := []struct {
		raw  string
		want string
	}{
		{"file:///c%3A/Users/alice/repo", filepath.Clean("c:/Users/alice/repo")},
		{"/c:/Users/alice/repo", filepath.Clean("c:/Users/alice/repo")},
		{"FILE:///D:/Work/app", filepath.Clean("D:/Work/app")},
	}
	for _, tc := range cases {
		if got := DecodeFileURI(tc.raw); got != tc.want {
			t.Fatalf("DecodeFileURI(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}

	home := t.TempDir()
	store, _ := state.NewStore(home)
	res, err := Parse(Options{
		Agent:      model.AgentCursor,
		RawEvent:   "beforeSubmitPrompt",
		Stdin:      []byte(`{"conversation_id":"cur-uri","prompt":"Check URI","workspace_roots":["file:///c%3A/Users/alice/my-repo"]}`),
		Config:     newTestConfig(),
		StateStore: store,
		Now:        fixedNow,
		UserHome:   home,
	})
	if err != nil {
		t.Fatalf("Parse cursor file:// URI failed: %v", err)
	}
	wantWS := filepath.Clean("c:/Users/alice/my-repo")
	if res.Event.Project.WorkspacePath != wantWS || res.Event.Project.Name != "my-repo" {
		t.Fatalf("unexpected decoded project: %+v", res.Event.Project)
	}
}

func TestAntigravityResolveProjectNormalizesSubdirToProjectRoot(t *testing.T) {
	root := filepath.Join(t.TempDir(), "ModelReporter")
	sub := filepath.Join(root, "progress-dashboard-server", "src")
	meta := newAntigravityMetadata()
	agProj := AntigravityProject{
		ID:             "proj-mr",
		Name:           "AgentReporter",
		WorkspacePaths: []string{root},
	}
	meta.ProjectsByID[agProj.ID] = agProj
	meta.ProjectsByPath[filepath.Clean(root)] = agProj

	proj, conv := meta.ResolveProject("conv-sub", sub)
	if proj.WorkspacePath != filepath.Clean(root) {
		t.Fatalf("expected normalized WorkspacePath %q, got %q", filepath.Clean(root), proj.WorkspacePath)
	}
	if proj.Name != "AgentReporter" || conv.ProjectID != "proj-mr" {
		t.Fatalf("unexpected project/conv: proj=%+v conv=%+v", proj, conv)
	}
}

func TestAntigravityResolveProjectIgnoresGenericCLIProject(t *testing.T) {
	tmpHome := t.TempDir()
	rootMR := filepath.Join(tmpHome, "git_repo", "ModelReporter")
	subMR := filepath.Join(rootMR, "progress-dashboard-server")
	standaloneDir := filepath.Join(tmpHome, "test-agy")
	for _, dir := range []string{subMR, standaloneDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	projectsDir := filepath.Join(tmpHome, ".gemini", "config", "projects")
	if err := os.MkdirAll(projectsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeJSON := func(name, content string) {
		if err := os.WriteFile(filepath.Join(projectsDir, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	writeJSON("default-cli-project.json", `{
  "id": "default-cli-project",
  "name": "CLI Project",
  "projectResources": {"resources": [{"folderUri": "file://`+filepath.ToSlash(standaloneDir)+`"}]}
}`)
	writeJSON("proj-mr.json", `{
  "id": "proj-mr",
  "name": "AgentReporter",
  "projectResources": {"resources": [{"gitFolder": {"folderUri": "file://`+filepath.ToSlash(rootMR)+`"}}]}
}`)

	meta := LoadAntigravityProjects(tmpHome)
	meta.Conversations["conv-cli-mr"] = AntigravityConversationMeta{
		ConversationID: "conv-cli-mr",
		ProjectID:      "default-cli-project",
		ProjectName:    "CLI Project",
		WorkspacePath:  subMR,
	}
	meta.Conversations["conv-cli-standalone"] = AntigravityConversationMeta{
		ConversationID: "conv-cli-standalone",
		ProjectID:      "default-cli-project",
		ProjectName:    "CLI Project",
		WorkspacePath:  standaloneDir,
	}

	resolveConversationInheritanceAndProjects(meta)

	// 1. CLI conversation under ModelReporter resolves to AgentReporter, not CLI Project
	projMR, convMR := meta.ResolveProject("conv-cli-mr", "")
	if projMR.Name != "AgentReporter" || convMR.ProjectID != "proj-mr" || convMR.ProjectName != "AgentReporter" {
		t.Fatalf("expected AgentReporter for CLI session under ModelReporter, got proj=%+v conv=%+v", projMR, convMR)
	}
	if projMR.WorkspacePath != filepath.Clean(rootMR) {
		t.Fatalf("expected normalized WorkspacePath %q, got %q", filepath.Clean(rootMR), projMR.WorkspacePath)
	}

	// 2. CLI conversation without IDE project JSON falls back to directory basename and strips CLI Project
	projStandalone, convStandalone := meta.ResolveProject("conv-cli-standalone", "")
	if projStandalone.Name != "test-agy" || projStandalone.Key != "test-agy" {
		t.Fatalf("expected test-agy fallback, got proj=%+v", projStandalone)
	}
	if convStandalone.ProjectName != "" {
		t.Fatalf("expected generic conv.ProjectName cleared, got %q", convStandalone.ProjectName)
	}

	// 3. Direct ResolveProject call even if conv wasn't pre-enriched ignores generic CLI Project
	rawMeta := LoadAntigravityProjects(tmpHome)
	rawMeta.Conversations["conv-direct"] = AntigravityConversationMeta{
		ConversationID: "conv-direct",
		ProjectID:      "default-cli-project",
		ProjectName:    "CLI Project",
	}
	projDirect, convDirect := rawMeta.ResolveProject("conv-direct", subMR)
	if projDirect.Name != "AgentReporter" || convDirect.ProjectID != "proj-mr" {
		t.Fatalf("expected direct ResolveProject to override generic CLI Project, got proj=%+v conv=%+v", projDirect, convDirect)
	}
}

func TestLoadCodexHistoryTurnsProjectedLargePayloadsAndCutoff(t *testing.T) {
	sqliteBin, err := exec.LookPath("sqlite3")
	if err != nil {
		t.Skip("sqlite3 CLI not available")
	}

	dbPath := filepath.Join(t.TempDir(), "thread_history_1.sqlite")
	tsOld := time.Date(2026, 11, 1, 10, 0, 0, 0, time.UTC).Unix()
	tsNew := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC).Unix()
	cutoff := time.Date(2026, 11, 15, 0, 0, 0, 0, time.UTC).Unix()

	hugeBlob := strings.Repeat("X", 20000)
	sqlScript := `
CREATE TABLE thread_turns (
  thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, rollout_ordinal INTEGER NOT NULL,
  status TEXT NOT NULL, error_json TEXT, started_at INTEGER, completed_at INTEGER, duration_ms INTEGER
);
CREATE TABLE thread_items (
  thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_id TEXT NOT NULL, rollout_ordinal INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL, item_json TEXT NOT NULL, item_type TEXT NOT NULL DEFAULT ''
);
INSERT INTO thread_turns VALUES
  ('th-1', 'turn-old', 1, 'completed', NULL, ` + itoa64Test(tsOld) + `, ` + itoa64Test(tsOld) + `, 100),
  ('th-1', 'turn-new', 2, 'completed', NULL, ` + itoa64Test(tsNew) + `, ` + itoa64Test(tsNew) + `, 250);
INSERT INTO thread_items VALUES
  ('th-1', 'turn-old', 'i0', 1, 1000, '{"content":[{"type":"text","text":"Old question"}]}', 'userMessage'),
  ('th-1', 'turn-new', 'i1', 1, 2000, '{"content":[{"type":"text","text":"Update billing handler"}]}', 'userMessage'),
  ('th-1', 'turn-new', 'i2', 2, 2001, '{"command":"ls","aggregatedOutput":"` + hugeBlob + `"}', 'commandExecution'),
  ('th-1', 'turn-new', 'i3', 3, 2002, '{"b64":"` + hugeBlob + `"}', 'imageGeneration'),
  ('th-1', 'turn-new', 'i4', 4, 2003, '{"server":"docs","tool":"read","arguments":{"file_path":"/repo/billing.go","blob":"` + hugeBlob + `"},"result":{"content":"` + hugeBlob + `"}}', 'mcpToolCall'),
  ('th-1', 'turn-new', 'i5', 5, 2004, '{"changes":[{"path":"/repo/billing_test.go","diff":"` + hugeBlob + `"}]}', 'fileChange'),
  ('th-1', 'turn-new', 'i6', 6, 2005, '{"text":"Updated billing handler","phase":"final"}', 'agentMessage');
`
	cmd := exec.Command(sqliteBin, dbPath)
	cmd.Stdin = strings.NewReader(sqlScript)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("seed sqlite failed: %v\n%s", err, string(out))
	}

	got := LoadCodexHistoryTurns(dbPath, []string{"th-1"}, cutoff)
	turns := got["th-1"]
	if len(turns) != 1 || turns[0].TurnID != "turn-new" {
		t.Fatalf("expected only turn-new after cutoff, got %+v", turns)
	}
	tr := turns[0]
	if tr.Prompt != "Update billing handler" || tr.Response != "Updated billing handler" {
		t.Fatalf("unexpected prompt/response: %+v", tr)
	}
	joinedTools := strings.Join(tr.ToolsUsed, ",")
	for _, wantTool := range []string{"shell", "imageGeneration", "docs:read", "fileChange"} {
		if !strings.Contains(joinedTools, wantTool) {
			t.Fatalf("expected tool %q in %v", wantTool, tr.ToolsUsed)
		}
	}
	joinedFiles := strings.Join(tr.FilesTouched, ",")
	if !strings.Contains(joinedFiles, "/repo/billing.go") || !strings.Contains(joinedFiles, "/repo/billing_test.go") {
		t.Fatalf("expected files touched extracted cleanly from projected JSON, got %v", tr.FilesTouched)
	}
}

func itoa64Test(v int64) string {
	return time.Unix(v, 0).UTC().Format("0")[:0] + func() string {
		if v == 0 {
			return "0"
		}
		neg := v < 0
		if neg {
			v = -v
		}
		var buf [32]byte
		pos := len(buf)
		for v > 0 {
			pos--
			buf[pos] = byte('0' + v%10)
			v /= 10
		}
		if neg {
			pos--
			buf[pos] = '-'
		}
		return string(buf[pos:])
	}()
}
