package sync

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/installer"
	"modelreporter/agent-flow/internal/model"
	"modelreporter/agent-flow/internal/parser"
	"modelreporter/agent-flow/internal/policy"
	"modelreporter/agent-flow/internal/queue"
	"modelreporter/agent-flow/internal/state"
)

func TestBackfillRecentSessionsAcrossAgentsAndOffsets(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)

	// 1. Claude Code recent session (contains secret to verify redaction)
	claudePath := filepath.Join(userHome, ".claude", "projects", "proj-a", "sess-claude-1.jsonl")
	writeFile(t, claudePath, strings.Join([]string{
		`{"type":"user","sessionId":"sess-claude-1","cwd":"/tmp/demo-app","timestamp":"2026-11-28T10:00:00Z","message":{"content":"Fix login with sk-ant-secret1234567890"}}`,
		`{"type":"assistant","timestamp":"2026-11-28T10:01:00Z","message":{"model":"claude-sonnet-4-20250514","usage":{"input_tokens":100,"output_tokens":40,"cache_read_input_tokens":200},"content":[{"type":"text","text":"Fixed auth flow"},{"type":"tool_use","name":"Edit","input":{"file_path":"src/auth.ts"}}]}}`,
	}, "\n")+"\n")

	// 2. Old Claude session (> 30 days ago) should be skipped
	oldPath := filepath.Join(userHome, ".claude", "projects", "proj-a", "sess-old.jsonl")
	writeFile(t, oldPath, `{"type":"user","timestamp":"2026-09-01T10:00:00Z","message":{"content":"Old task"}}`+"\n")
	oldTime := now.Add(-45 * 24 * time.Hour)
	_ = os.Chtimes(oldPath, oldTime, oldTime)

	// 3. Antigravity recent session
	agyPath := filepath.Join(userHome, ".gemini", "antigravity", "brain", "conv-agy-1", ".system_generated", "logs", "transcript.jsonl")
	writeFile(t, agyPath, strings.Join([]string{
		`{"type":"USER_INPUT","created_at":"2026-11-29T08:00:00Z","content":"<USER_REQUEST>\nRefactor API\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>"}`,
		`{"type":"PLANNER_RESPONSE","created_at":"2026-11-29T08:01:00Z","status":"DONE","model":"gemini-2.5-pro","input_tokens":300,"output_tokens":90,"content":"Refactored cleanly","tool_calls":[{"name":"edit_file","arguments":{"path":"api.go"}}]}`,
	}, "\n")+"\n")

	// 4. Codex recent session (cumulative token_count diff)
	codexPath := filepath.Join(userHome, ".codex", "sessions", "2026", "11", "29", "rollout-1.jsonl")
	writeFile(t, codexPath, strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"sess-codex-1","cwd":"/tmp/codex-app"}}`,
		`{"type":"event_msg","timestamp":"2026-11-29T09:00:00Z","payload":{"type":"user_message","message":"Add tests"}}`,
		`{"type":"event_msg","timestamp":"2026-11-29T09:01:00Z","payload":{"type":"agent_message","message":"Added unit tests"}}`,
		`{"type":"event_msg","timestamp":"2026-11-29T09:01:01Z","payload":{"type":"token_count","info":{"model":"gpt-5-codex","total_token_usage":{"input_tokens":400,"output_tokens":100,"total_tokens":500}}}}`,
		`{"type":"event_msg","timestamp":"2026-11-29T09:05:00Z","payload":{"type":"user_message","message":"Run tests"}}`,
		`{"type":"event_msg","timestamp":"2026-11-29T09:06:00Z","payload":{"type":"agent_message","message":"All pass"}}`,
		`{"type":"event_msg","timestamp":"2026-11-29T09:06:01Z","payload":{"type":"token_count","info":{"model":"gpt-5-codex","total_token_usage":{"input_tokens":600,"output_tokens":180,"total_tokens":780}}}}`,
	}, "\n")+"\n")

	cfg := config.Config{
		ServerURL: "https://agent-reporter.modelpk.cn",
		APIKey:    "mr_pat_test",
		Org:       "geekcloud",
		Employee:  model.Employee{ID: "emp-001", Name: "张伟", Department: "研发部"},
	}

	summary, err := Run(Options{
		HomeDir:  homeDir,
		UserHome: userHome,
		Config:   cfg,
		Days:     30,
		Now:      func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	if summary.SessionsScanned != 3 || summary.TurnsParsed != 4 || summary.EventsQueued != 4 {
		t.Fatalf("unexpected summary: %+v", summary)
	}

	q, err := queue.New(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	items, err := q.List()
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 4 {
		t.Fatalf("queued items=%d, want 4", len(items))
	}

	var codexTotalSum int64
	for _, item := range items {
		ev := item.Event
		if !strings.HasPrefix(ev.EventUID, "sync_") {
			t.Fatalf("expected deterministic sync_ UID, got %q", ev.EventUID)
		}
		if strings.Contains(ev.Prompt, "sk-ant-secret") {
			t.Fatalf("secret leaked in backfilled prompt: %q", ev.Prompt)
		}
		if ev.AgentType == model.AgentCodex {
			codexTotalSum += ev.Tokens.TotalTokens
		}
	}
	if codexTotalSum != 780 {
		t.Fatalf("codex total tokens across 2 turns = %d, want 780 (diffed, not double-counted)", codexTotalSum)
	}

	// Verify state offsets were advanced so future live hooks won't replay history.
	stStore, _ := state.NewStore(homeDir)
	stCodex, _ := stStore.Load(model.AgentCodex, "sess-codex-1")
	infoCodex, _ := os.Stat(codexPath)
	if stCodex.TranscriptOffset != infoCodex.Size() || stCodex.LastCodexTotal == nil || stCodex.LastCodexTotal.TotalTokens != 780 {
		t.Fatalf("codex state not advanced cleanly: %+v (fileSize=%d)", stCodex, infoCodex.Size())
	}
}

func writeFile(t *testing.T, p, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestParseWorkspaceURIList(t *testing.T) {
	cases := []struct {
		raw  string
		want string
	}{
		{raw: `["file:///Users/dev/my%20repo"]`, want: filepath.Clean("/Users/dev/my repo")},
		{raw: `["file:///C:/work/demo"]`, want: filepath.Clean("C:/work/demo")},
		{raw: `/Users/dev/plain-proj`, want: filepath.Clean("/Users/dev/plain-proj")},
		{raw: `[]`, want: ""},
		{raw: "", want: ""},
	}
	for _, tc := range cases {
		if got := parseWorkspaceURIList(tc.raw); got != tc.want {
			t.Fatalf("parseWorkspaceURIList(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}
}

func TestAntigravityHistoryResolvesProjectFromMetadataAndToolCalls(t *testing.T) {
	now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	cutoff := now.Add(-30 * 24 * time.Hour)
	cfg := config.Config{
		ServerURL: "https://agent-reporter.modelpk.cn",
		Org:       "geekcloud",
		Employee:  model.Employee{ID: "emp-001", Name: "张伟", Department: "研发部"},
	}

	// 1. Metadata map (conversation_summaries.db) resolves workspace even with no tool calls
	entriesNoTools := []map[string]any{
		{"type": "USER_INPUT", "created_at": "2026-12-01T08:00:00Z", "content": "Explain project layout"},
		{"type": "PLANNER_RESPONSE", "created_at": "2026-12-01T08:01:00Z", "status": "DONE", "model": "gemini-2.5-pro", "input_tokens": 100, "output_tokens": 50, "content": "Here is the layout"},
	}
	sess1 := parseAntigravityHistory(
		"/Users/dev/.gemini/antigravity/brain/conv-meta-1/.system_generated/logs/transcript.jsonl",
		entriesNoTools,
		cfg,
		cutoff,
		now,
		&parser.AntigravityMetadata{
			Conversations: map[string]parser.AntigravityConversationMeta{
				"conv-meta-1": {
					ConversationID: "conv-meta-1",
					WorkspacePath:  "/Users/dev/git/awesome-service",
				},
			},
		},
	)
	if len(sess1.Events) != 1 || sess1.Events[0].Project.Key != "awesome-service" {
		t.Fatalf("expected project awesome-service from agMeta, got %+v", sess1.Events)
	}

	// 2. Fallback to tool_calls while skipping internal ~/.gemini/ paths
	entriesWithTools := []map[string]any{
		{"type": "USER_INPUT", "created_at": "2026-12-01T08:10:00Z", "content": "Check main.go"},
		{
			"type":          "PLANNER_RESPONSE",
			"created_at":    "2026-12-01T08:11:00Z",
			"status":        "DONE",
			"model":         "gemini-2.5-pro",
			"input_tokens":  200,
			"output_tokens": 80,
			"content":       "Checked",
			"tool_calls": []any{
				map[string]any{"name": "read_file", "args": map[string]any{"Path": "/Users/dev/.gemini/antigravity/brain/conv-tool-1/.system_generated/steps/1/output.txt"}},
				map[string]any{"name": "read_file", "args": map[string]any{"Path": "/Users/dev/git/ticket-portal/index.ts"}},
			},
		},
	}
	sess2 := parseAntigravityHistory(
		"/Users/dev/.gemini/antigravity/brain/conv-tool-1/.system_generated/logs/transcript.jsonl",
		entriesWithTools,
		cfg,
		cutoff,
		now,
		nil,
	)
	if len(sess2.Events) != 1 || sess2.Events[0].Project.Key != "ticket-portal" {
		t.Fatalf("expected project ticket-portal from tool_calls fallback, got %+v", sess2.Events)
	}

	// 3. Only internal .gemini paths -> stays general
	entriesOnlyInternal := []map[string]any{
		{"type": "USER_INPUT", "created_at": "2026-12-01T08:20:00Z", "content": "General question"},
		{
			"type":          "PLANNER_RESPONSE",
			"created_at":    "2026-12-01T08:21:00Z",
			"status":        "DONE",
			"model":         "gemini-2.5-pro",
			"input_tokens":  50,
			"output_tokens": 20,
			"content":       "Answer",
			"tool_calls": []any{
				map[string]any{"name": "read_file", "args": map[string]any{"Path": "/Users/dev/.gemini/antigravity/brain/conv-gen-1/notes.md"}},
			},
		},
	}
	sess3 := parseAntigravityHistory(
		"/Users/dev/.gemini/antigravity/brain/conv-gen-1/.system_generated/logs/transcript.jsonl",
		entriesOnlyInternal,
		cfg,
		cutoff,
		now,
		nil,
	)
	if len(sess3.Events) != 1 || sess3.Events[0].Project.Key != "general" {
		t.Fatalf("expected project general for internal-only paths, got %+v", sess3.Events)
	}
}

func TestAntigravitySyncLoadsProjectsJSONSQLiteAndParentInheritance(t *testing.T) {
	sqliteBin, err := exec.LookPath("sqlite3")
	if err != nil {
		t.Skip("sqlite3 CLI not available")
	}

	homeDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)

	// Create workspace dirs on disk
	wsCLI := filepath.Join(userHome, "备份", "sso-cli-helper")
	wsSrvA := filepath.Join(userHome, "git", "traincomm")
	wsSrvB := filepath.Join(userHome, "git", "trainwapv2")
	wsTicket := filepath.Join(userHome, "git", "ticketjs")
	wsStandalone := filepath.Join(userHome, "test-agy")
	for _, dir := range []string{wsCLI, wsSrvA, wsSrvB, wsTicket, wsStandalone} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// Write ~/.gemini/config/projects/*.json
	writeFile(t, filepath.Join(userHome, ".gemini", "config", "projects", "default-cli-project.json"), `{
  "id": "default-cli-project",
  "name": "CLI Project",
  "projectResources": {"resources": [{"folderUri": "file://`+filepath.ToSlash(userHome)+`/%E5%A4%87%E4%BB%BD/sso-cli-helper"}]}
}`)
	writeFile(t, filepath.Join(userHome, ".gemini", "config", "projects", "proj-srv.json"), `{
  "id": "proj-srv",
  "name": "高铁服务端项目",
  "projectResources": {"resources": [
    {"gitFolder": {"folderUri": "file://`+filepath.ToSlash(wsSrvA)+`"}},
    {"gitFolder": {"folderUri": "file://`+filepath.ToSlash(wsSrvB)+`"}}
  ]}
}`)
	writeFile(t, filepath.Join(userHome, ".gemini", "config", "projects", "proj-ticket.json"), `{
  "id": "proj-ticket",
  "name": "TicketJS",
  "projectResources": {"resources": [{"gitFolder": {"folderUri": "file://`+filepath.ToSlash(wsTicket)+`"}}]}
}`)
	writeFile(t, filepath.Join(userHome, ".gemini", "config", "projects", "sidecar-1.json"), `{
  "id": "sidecar-1",
  "name": "swarm/swarm_board",
  "projectResources": {},
  "sidecar": {"sidecarId": "swarm/swarm_board"}
}`)

	// Create real SQLite conversation_summaries.db
	dbPath := filepath.Join(userHome, ".gemini", "antigravity", "conversation_summaries.db")
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		t.Fatal(err)
	}
	sqlScript := `
CREATE TABLE conversation_summaries (
  conversation_id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT "",
  preview TEXT NOT NULL DEFAULT "",
  project_id TEXT NOT NULL DEFAULT "",
  workspace_uris TEXT NOT NULL DEFAULT "",
  parent_conversation_id TEXT NOT NULL DEFAULT "",
  nesting_depth INTEGER NOT NULL DEFAULT 0,
  agent_name TEXT NOT NULL DEFAULT ""
);
CREATE TABLE conversation_parents (
  conversation_id TEXT PRIMARY KEY,
  parent_id TEXT NOT NULL
);
INSERT INTO conversation_summaries VALUES
  ('conv-cli', '刷新全局配置', '', 'default-cli-project', '', '', 0, ''),
  ('conv-cli-ticket', 'CLI Ticket Task', '', 'default-cli-project', '["file://` + filepath.ToSlash(wsTicket) + `"]', '', 0, ''),
  ('conv-cli-standalone', 'CLI Adhoc Task', '', 'default-cli-project', '["file://` + filepath.ToSlash(wsStandalone) + `"]', '', 0, ''),
  ('conv-srv', 'MySQL Table Schema Analysis', '', 'proj-srv', '["file://` + filepath.ToSlash(wsSrvA) + `","file://` + filepath.ToSlash(wsSrvB) + `"]', '', 0, ''),
  ('conv-ticket-root', 'Reviewing Modifications', '', 'proj-ticket', '["file://` + filepath.ToSlash(wsTicket) + `"]', '', 0, ''),
  ('conv-ticket-sub', '', '', 'proj-ticket', '', 'conv-ticket-root', 1, 'v2-auditor'),
  ('conv-standalone', '生成月度绩效完成情况', '', 'outside-of-project', '', '', 0, '');
INSERT INTO conversation_parents VALUES
  ('conv-parent-only-sub', 'conv-ticket-root');
`
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, sqliteBin, dbPath)
	cmd.Stdin = strings.NewReader(sqlScript)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("sqlite3 init failed: %v\n%s", err, string(out))
	}

	// Write transcript.jsonl for all 6 conversations
	writeAgyTx := func(cid, prompt, resp string) {
		p := filepath.Join(userHome, ".gemini", "antigravity", "brain", cid, ".system_generated", "logs", "transcript.jsonl")
		writeFile(t, p, strings.Join([]string{
			`{"type":"USER_INPUT","created_at":"2026-12-01T08:00:00Z","content":"` + prompt + `"}`,
			`{"type":"PLANNER_RESPONSE","created_at":"2026-12-01T08:01:00Z","status":"DONE","model":"gemini-4-neon","input_tokens":100,"output_tokens":50,"content":"` + resp + `"}`,
		}, "\n")+"\n")
	}
	writeAgyTx("conv-cli", "刷新配置", "已刷新")
	writeAgyTx("conv-cli-ticket", "Inspect ticketjs via CLI", "Checked")
	writeAgyTx("conv-cli-standalone", "Init standalone script", "Done")
	writeAgyTx("conv-srv", "分析表结构", "已分析")
	writeAgyTx("conv-ticket-root", "Review code", "Reviewed")
	writeAgyTx("conv-ticket-sub", "Audit module", "Audited")
	writeAgyTx("conv-parent-only-sub", "Check edge case", "Checked")
	writeAgyTx("conv-standalone", "帮我生成月度绩效报告", "已生成")

	cfg := config.Config{
		ServerURL: "https://agent-reporter.modelpk.cn",
		Org:       "geekcloud",
		Employee:  model.Employee{ID: "emp-001", Name: "张伟", Department: "研发部"},
	}

	summary, err := Run(Options{
		HomeDir:  homeDir,
		UserHome: userHome,
		Config:   cfg,
		Days:     30,
		Targets:  []installer.Target{installer.TargetAntigravity},
		Now:      func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	if summary.SessionsScanned != 8 || summary.EventsQueued != 8 {
		t.Fatalf("unexpected summary: %+v", summary)
	}

	q, err := queue.New(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	items, err := q.List()
	if err != nil {
		t.Fatal(err)
	}
	bySession := make(map[string]model.Event)
	for _, it := range items {
		bySession[it.Event.SessionID] = it.Event
	}

	// 1. CLI Project with empty workspace_uris recovers wsCLI via default-cli-project.json without using generic "CLI Project" name
	if ev := bySession["conv-cli"]; ev.Project.Name != "sso-cli-helper" || ev.Project.Key == "general" || ev.Project.WorkspacePath != wsCLI {
		t.Fatalf("conv-cli unexpected project: %+v", ev.Project)
	}
	// 1b. Antigravity CLI session under TicketJS workspace resolves to IDE project TicketJS (not CLI Project)
	if ev := bySession["conv-cli-ticket"]; ev.Project.Name != "TicketJS" || ev.Project.Key != "ticketjs" {
		t.Fatalf("conv-cli-ticket unexpected project: %+v", ev.Project)
	}
	// 1c. Antigravity CLI session in standalone workspace without IDE JSON resolves to directory basename
	if ev := bySession["conv-cli-standalone"]; ev.Project.Name != "test-agy" || ev.Project.Key != "test-agy" {
		t.Fatalf("conv-cli-standalone unexpected project: %+v", ev.Project)
	}
	// 2. Multi-repo project unified under antigravity:<project_id> with project display name
	if ev := bySession["conv-srv"]; ev.Project.Name != "高铁服务端项目" || ev.Project.Key != "antigravity:proj-srv" {
		t.Fatalf("conv-srv unexpected project: %+v", ev.Project)
	}
	// 3. Root and both subagents (from parent_conversation_id & conversation_parents) share TicketJS
	for _, sid := range []string{"conv-ticket-root", "conv-ticket-sub", "conv-parent-only-sub"} {
		ev := bySession[sid]
		if ev.Project.Name != "TicketJS" || ev.Project.Key != "ticketjs" {
			t.Fatalf("%s unexpected project: %+v", sid, ev.Project)
		}
	}
	// 4. Standalone outside-of-project preserves clean title
	if ev := bySession["conv-standalone"]; ev.Project.Key != "general" || ev.Project.Name != "临时会话 · 生成月度绩效完成情况" {
		t.Fatalf("conv-standalone unexpected project: %+v", ev.Project)
	}
}

func TestWorkBuddySyncScansDotWorkbuddyAndResolvesSpacesAndPlayground(t *testing.T) {
	sqliteBin, err := exec.LookPath("sqlite3")
	if err != nil {
		t.Skip("sqlite3 CLI not available")
	}

	homeDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	ts1 := now.Add(-2 * time.Hour).UnixMilli()
	ts2 := now.Add(-110 * time.Minute).UnixMilli()
	ts3 := now.Add(-100 * time.Minute).UnixMilli()

	wsPlay := filepath.Join(userHome, "WorkBuddy", "2026-12-01-11-19-36")
	wsSpace := filepath.Join(userHome, "WorkBuddy", "空间2")
	for _, dir := range []string{wsPlay, wsSpace} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	writeFile(t, filepath.Join(userHome, ".workbuddy", "workspace-display-names.json"), `{
  "version": 1,
  "workspaces": {
    "`+filepath.ToSlash(wsSpace)+`": {
      "id": "`+filepath.ToSlash(wsSpace)+`",
      "path": "`+filepath.ToSlash(wsSpace)+`",
      "displayName": "企业咨询相关任务"
    }
  }
}`)

	dbPath := filepath.Join(userHome, ".workbuddy", "workbuddy.db")
	sqlScript := `
CREATE TABLE spaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  primary_folder_path TEXT,
  create_folder_path TEXT
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  cwd TEXT NOT NULL,
  title TEXT,
  custom_title TEXT,
  model TEXT,
  is_playground INTEGER NOT NULL DEFAULT 0,
  space_id TEXT
);
INSERT INTO spaces VALUES ('sp-2', '企业咨询相关任务', NULL, '` + filepath.ToSlash(wsSpace) + `');
INSERT INTO sessions VALUES
  ('wb-play-1', '` + filepath.ToSlash(wsPlay) + `', '五行模型PPT', NULL, 'glm-5.4', 1, NULL),
  ('wb-space-1', '` + filepath.ToSlash(wsSpace) + `', '咨询方案', NULL, 'deepseek-v4.1-flash', 0, 'sp-2');
`
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, sqliteBin, dbPath)
	cmd.Stdin = strings.NewReader(sqlScript)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("sqlite3 init failed: %v\n%s", err, string(out))
	}

	// Playground transcript
	writeFile(t, filepath.Join(userHome, ".workbuddy", "projects", "Users-dev-WorkBuddy-2026-12-01-11-19-36", "wb-play-1.jsonl"), strings.Join([]string{
		`{"type":"session-meta","sessionId":"wb-play-1","timestamp":` + itoa64(ts1) + `}`,
		`{"type":"ai-title","aiTitle":"五行模型PPT","sessionId":"wb-play-1","cwd":"` + filepath.ToSlash(wsPlay) + `"}`,
		`{"type":"message","role":"user","timestamp":` + itoa64(ts1) + `,"cwd":"` + filepath.ToSlash(wsPlay) + `","content":[{"type":"input_text","text":"<system-reminder data-role=\"user-context\">ctx</system-reminder><user_query>制作PPT</user_query>"}]}`,
		`{"type":"function_call","name":"Skill","timestamp":` + itoa64(ts2) + `,"arguments":"{\"skill\":\"pptx\"}","providerData":{"messageId":"m1","model":"glm-5.4","rawUsage":{"prompt_tokens":500,"completion_tokens":50,"total_tokens":550,"prompt_cache_hit_tokens":400,"prompt_cache_miss_tokens":100}}}`,
		`{"type":"message","role":"assistant","timestamp":` + itoa64(ts3) + `,"providerData":{"skipRun":true},"content":[{"type":"output_text","text":"aborted"}]}`,
		`{"type":"message","role":"user","timestamp":` + itoa64(ts3) + `,"providerData":{"isMeta":true},"content":[{"type":"input_text","text":"<system-reminder data-role=\"error-recovery\">retry</system-reminder>"}]}`,
		`{"type":"message","role":"assistant","timestamp":` + itoa64(ts3) + `,"providerData":{"messageId":"m2","model":"glm-5.4","rawUsage":{"prompt_tokens":600,"completion_tokens":80,"total_tokens":680,"prompt_cache_hit_tokens":450,"prompt_cache_miss_tokens":150}},"content":[{"type":"output_text","text":"PPT已完成"}]}`,
	}, "\n")+"\n")

	// Named space transcript
	writeFile(t, filepath.Join(userHome, ".workbuddy", "projects", "Users-dev-WorkBuddy-空间2", "wb-space-1.jsonl"), strings.Join([]string{
		`{"type":"message","role":"user","timestamp":` + itoa64(ts1) + `,"cwd":"` + filepath.ToSlash(wsSpace) + `","content":[{"type":"input_text","text":"<user_query>梳理咨询方案</user_query>"}]}`,
		`{"type":"message","role":"assistant","timestamp":` + itoa64(ts2) + `,"providerData":{"messageId":"m3","model":"deepseek-v4.1-flash","rawUsage":{"prompt_tokens":300,"completion_tokens":60,"total_tokens":360}},"content":[{"type":"output_text","text":"已梳理"}]}`,
	}, "\n")+"\n")

	summary, err := Run(Options{
		HomeDir:  homeDir,
		UserHome: userHome,
		Config: config.Config{
			ServerURL: "https://agent-reporter.modelpk.cn",
			Employee:  model.Employee{ID: "emp-001", Name: "张伟"},
		},
		Days:    30,
		Targets: []installer.Target{installer.TargetWorkBuddy},
		Now:     func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	if summary.SessionsScanned != 2 || summary.EventsQueued != 2 {
		t.Fatalf("unexpected summary: %+v", summary)
	}

	q, err := queue.New(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	items, err := q.List()
	if err != nil {
		t.Fatal(err)
	}
	bySession := make(map[string]model.Event)
	for _, it := range items {
		bySession[it.Event.SessionID] = it.Event
	}

	play := bySession["wb-play-1"]
	if play.Project.Key != "general" || play.Project.Name != "临时会话 · 五行模型PPT" {
		t.Fatalf("unexpected playground project: %+v", play.Project)
	}
	if play.Prompt != "制作PPT" || play.ResponseSummary != "PPT已完成" || play.Model != "glm-5.4" {
		t.Fatalf("unexpected playground fields: prompt=%q resp=%q model=%q", play.Prompt, play.ResponseSummary, play.Model)
	}
	if play.Tokens.TotalTokens != 1230 || play.Tokens.InputTokens != 250 || play.Tokens.CacheReadTokens != 850 {
		t.Fatalf("unexpected playground tokens: %+v", play.Tokens)
	}

	sp := bySession["wb-space-1"]
	if sp.Project.Key != "空间2" || sp.Project.Name != "企业咨询相关任务" {
		t.Fatalf("unexpected space project: %+v", sp.Project)
	}
}

func TestRunCodexBackfillFromSQLiteAndRollout(t *testing.T) {
	sqliteBin, err := exec.LookPath("sqlite3")
	if err != nil {
		t.Skip("sqlite3 CLI not available")
	}

	homeDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	tsTurn1 := now.Add(-3 * time.Hour).Unix()
	tsTurn2 := now.Add(-2 * time.Hour).Unix()

	wsTicket := filepath.Join(userHome, "git_repo", "ticketjs")
	wsConsult := filepath.Join(userHome, "HL-HYX合作项目")
	wsScratch := filepath.Join(userHome, "Documents", "Codex", "2026-11-17", "bang-w")
	for _, d := range []string{wsTicket, wsConsult, wsScratch} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	writeFile(t, filepath.Join(userHome, ".codex", ".codex-global-state.json"), `{
  "local-projects": {
    "p-ticket": {"id": "p-ticket", "name": "ticketjs", "rootPaths": ["`+filepath.ToSlash(wsTicket)+`"]},
    "p-consult": {"id": "p-consult", "name": "AI企业咨询合作项目", "rootPaths": ["`+filepath.ToSlash(wsConsult)+`"]}
  },
  "thread-project-assignments": {
    "tid-sqlite-1": {"projectKind": "local", "projectId": "p-consult"}
  },
  "projectless-thread-ids": ["tid-scratch-1"]
}`)
	writeFile(t, filepath.Join(userHome, ".codex", "session_index.jsonl"), `{"id":"tid-scratch-1","thread_name":"生成 Skills Agent 培训开场大纲"}`+"\n")

	// Create state_5.sqlite and thread_history_1.sqlite
	stateDB := filepath.Join(userHome, ".codex", "state_5.sqlite")
	stateSQL := `
CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, metadata TEXT, position INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER);
CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT, status TEXT);
CREATE TABLE threads (
  id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
  source TEXT, model_provider TEXT, cwd TEXT, title TEXT, tokens_used INTEGER,
  model TEXT, git_origin_url TEXT, git_branch TEXT, archived INTEGER,
  first_user_message TEXT, name TEXT, project_id TEXT, thread_source TEXT
);
INSERT INTO projects VALUES ('p-ticket', 'ticketjs', '{}', 0, 1, 1);
INSERT INTO projects VALUES ('p-consult', 'AI企业咨询合作项目', '{}', 1, 1, 1);
INSERT INTO project_roots VALUES ('p-ticket', 0, '` + filepath.ToSlash(wsTicket) + `');
INSERT INTO project_roots VALUES ('p-consult', 0, '` + filepath.ToSlash(wsConsult) + `');
INSERT INTO thread_spawn_edges VALUES ('tid-sqlite-1', 'tid-child-1', 'open');
INSERT INTO threads VALUES
  ('tid-rollout-1', '/nonexistent', ` + itoa64(tsTurn1) + `, ` + itoa64(tsTurn2) + `, 'vscode', 'openai', '` + filepath.ToSlash(wsTicket) + `', '恢复提交订单换bbid逻辑', 1000, 'gpt-6.1-terra', 'github.com/org/ticketjs', 'main', 0, '恢复提交订单换bbid逻辑', '恢复提交订单换bbid逻辑', NULL, 'user'),
  ('tid-sqlite-1', '/deleted/rollout.jsonl', ` + itoa64(tsTurn1) + `, ` + itoa64(tsTurn2) + `, 'vscode', 'openai', '` + filepath.ToSlash(wsConsult) + `', 'AI咨询项目 | 周期计划管理', 45000, 'gpt-6.1-terra', '', '', 0, '整理第三期总结报告', 'AI咨询项目 | 周期计划管理', NULL, 'user'),
  ('tid-scratch-1', '/deleted/scratch.jsonl', ` + itoa64(tsTurn1) + `, ` + itoa64(tsTurn2) + `, 'vscode', 'openai', '` + filepath.ToSlash(wsScratch) + `', '生成培训大纲', 12000, 'deepseek/deepseek-flash', '', '', 0, '生成培训大纲', '生成 Skills Agent 培训开场大纲', NULL, 'user'),
  ('tid-child-1', '/deleted/child.jsonl', ` + itoa64(tsTurn1) + `, ` + itoa64(tsTurn2) + `, '{"subagent":{"thread_spawn":{"parent_thread_id":"tid-sqlite-1"}}}', 'openai', '` + filepath.ToSlash(wsConsult) + `', 'Child research task', 88000, 'gpt-6.1-terra', '', '', 0, 'Survey docs', NULL, NULL, 'subagent');
`
	runSQLiteScript(t, sqliteBin, stateDB, stateSQL)

	histDB := filepath.Join(userHome, ".codex", "thread_history_1.sqlite")
	histSQL := `
CREATE TABLE thread_turns (
  thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, status TEXT,
  started_at INTEGER, completed_at INTEGER, duration_ms INTEGER
);
CREATE TABLE thread_items (
  thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER,
  created_at_ms INTEGER, item_json TEXT, item_type TEXT
);
INSERT INTO thread_turns VALUES
  ('tid-sqlite-1', 'turn-1', 1, 'completed', ` + itoa64(tsTurn1) + `, ` + itoa64(tsTurn1+10) + `, 10000),
  ('tid-sqlite-1', 'turn-2', 2, 'completed', ` + itoa64(tsTurn2-15) + `, ` + itoa64(tsTurn2) + `, 15000),
  ('tid-scratch-1', 'turn-1', 1, 'completed', ` + itoa64(tsTurn1) + `, ` + itoa64(tsTurn2) + `, 5000);
INSERT INTO thread_items VALUES
  ('tid-sqlite-1', 'turn-1', 'i1', 1, 1000, '{"type":"userMessage","content":[{"type":"text","text":"整理第三期总结报告"}]}', 'userMessage'),
  ('tid-sqlite-1', 'turn-1', 'i2', 2, 2000, '{"type":"commandExecution","command":"ls","cwd":"/tmp"}', 'commandExecution'),
  ('tid-sqlite-1', 'turn-1', 'i3', 3, 3000, '{"type":"agentMessage","text":"已完成初稿","phase":"final_answer"}', 'agentMessage'),
  ('tid-sqlite-1', 'turn-2', 'i4', 4, 4000, '{"type":"userMessage","content":[{"type":"text","text":"补充下周计划"}]}', 'userMessage'),
  ('tid-sqlite-1', 'turn-2', 'i5', 5, 5000, '{"type":"fileChange","changes":[{"path":"docs/plan.md"}]}', 'fileChange'),
  ('tid-sqlite-1', 'turn-2', 'i6', 6, 6000, '{"type":"agentMessage","text":"已更新 docs/plan.md","phase":"final_answer"}', 'agentMessage'),
  ('tid-scratch-1', 'turn-1', 'i7', 1, 1000, '{"type":"userMessage","content":[{"type":"text","text":"生成培训开场大纲"}]}', 'userMessage'),
  ('tid-scratch-1', 'turn-1', 'i8', 2, 2000, '{"type":"agentMessage","text":"已生成大纲","phase":"final_answer"}', 'agentMessage');
`
	runSQLiteScript(t, sqliteBin, histDB, histSQL)

	// Existing rollout .jsonl for tid-rollout-1 containing injected AGENTS.md + environment_context boilerplate
	writeFile(t, filepath.Join(userHome, ".codex", "sessions", "2026", "12", "01", "rollout-tid-rollout-1.jsonl"), strings.Join([]string{
		`{"timestamp":"` + now.Add(-3*time.Hour).Format(time.RFC3339) + `","type":"session_meta","payload":{"id":"tid-rollout-1","cwd":"` + filepath.ToSlash(wsTicket) + `","base_instructions":{"provenance":{"model":"gpt-6.1-terra"}}}}`,
		`{"timestamp":"` + now.Add(-3*time.Hour).Format(time.RFC3339) + `","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions for ticketjs\n<INSTRUCTIONS>rules</INSTRUCTIONS>"}]}}`,
		`{"timestamp":"` + now.Add(-3*time.Hour).Format(time.RFC3339) + `","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>\n<cwd>/tmp</cwd>\n</environment_context>"}]}}`,
		`{"timestamp":"` + now.Add(-2*time.Hour).Format(time.RFC3339) + `","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"恢复提交订单换 bbid 逻辑"}]}}`,
		`{"timestamp":"` + now.Add(-2*time.Hour).Format(time.RFC3339) + `","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":800,"output_tokens":200,"total_tokens":1000}}}}`,
		`{"timestamp":"` + now.Add(-2*time.Hour).Format(time.RFC3339) + `","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"已恢复 bbid 逻辑"}]}}`,
	}, "\n")+"\n")

	summary, err := Run(Options{
		HomeDir:  homeDir,
		UserHome: userHome,
		Config: config.Config{
			ServerURL: "https://agent-reporter.modelpk.cn",
			Employee:  model.Employee{ID: "emp-001", Name: "张伟"},
		},
		Days:    30,
		Targets: []installer.Target{installer.TargetCodex},
		Now:     func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("Run codex backfill failed: %v", err)
	}
	// 4 sessions: tid-rollout-1 (1 turn), tid-sqlite-1 (2 turns), tid-scratch-1 (1 turn), tid-child-1 (1 summary turn) = 5 events
	if summary.SessionsScanned != 4 || summary.EventsQueued != 5 {
		t.Fatalf("unexpected codex summary: %+v", summary)
	}

	q, _ := queue.New(homeDir)
	items, _ := q.List()
	bySession := make(map[string][]model.Event)
	for _, it := range items {
		bySession[it.Event.SessionID] = append(bySession[it.Event.SessionID], it.Event)
	}

	// Verify rollout ignored boilerplate and kept real prompt + model + project
	ro := bySession["tid-rollout-1"]
	if len(ro) != 1 || ro[0].Prompt != "恢复提交订单换 bbid 逻辑" || ro[0].Model != "gpt-6.1-terra" || ro[0].Project.Name != "ticketjs" {
		t.Fatalf("unexpected rollout events: %+v", ro)
	}

	// Verify SQLite multi-turn attaches 45000 tokens ONLY once on last turn (not doubled!)
	sq := bySession["tid-sqlite-1"]
	if len(sq) != 2 {
		t.Fatalf("expected 2 sqlite turns, got %d", len(sq))
	}
	if sq[0].Project.Name != "AI企业咨询合作项目" || sq[0].Tokens.TotalTokens != 0 || sq[1].Tokens.TotalTokens != 45000 {
		t.Fatalf("unexpected sqlite turns/tokens: t0=%+v t1=%+v", sq[0], sq[1])
	}
	if len(sq[1].FilesTouched) != 1 || sq[1].FilesTouched[0] != "docs/plan.md" {
		t.Fatalf("expected fileChange extracted from sqlite, got %v", sq[1].FilesTouched)
	}

	// Verify projectless scratch dir uses 临时会话 · <title> instead of bang-w
	sc := bySession["tid-scratch-1"]
	if len(sc) != 1 || sc[0].Project.Key != "general" || sc[0].Project.Name != "临时会话 · 生成 Skills Agent 培训开场大纲" {
		t.Fatalf("unexpected scratch event: %+v", sc)
	}

	// Verify child subagent thread inherits parent project & carries 88000 tokens
	ch := bySession["tid-child-1"]
	if len(ch) != 1 || ch[0].Project.Name != "AI企业咨询合作项目" || ch[0].Tokens.TotalTokens != 88000 {
		t.Fatalf("unexpected child subagent event: %+v", ch)
	}
}

func TestRunClaudeBackfillDeduplicatesTokensAndCapturesAITitle(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

	claudePath := filepath.Join(userHome, ".claude", "projects", "-tmp-repo", "cl-hist-1.jsonl")
	writeFile(t, claudePath, strings.Join([]string{
		`{"type":"ai-title","aiTitle":"sub2api 部署排查","sessionId":"cl-hist-1"}`,
		`{"type":"user","sessionId":"cl-hist-1","cwd":"/tmp/demo-cl","timestamp":"` + now.Add(-1*time.Hour).Format(time.RFC3339) + `","message":{"content":"<command-name>/clear</command-name><command-message>clear</command-message>"}}`,
		`{"type":"user","sessionId":"cl-hist-1","cwd":"/tmp/demo-cl","timestamp":"` + now.Add(-50*time.Minute).Format(time.RFC3339) + `","message":{"content":"<local-command-caveat>caveat</local-command-caveat>\n查看端口占用"}}`,
		`{"type":"assistant","timestamp":"` + now.Add(-49*time.Minute).Format(time.RFC3339) + `","message":{"id":"m-1","model":"claude-sonnet-4-20250514","usage":{"input_tokens":200,"output_tokens":15},"content":[{"type":"tool_use","name":"Bash","input":{"command":"lsof -i :8080"}}]}}`,
		`{"type":"assistant","timestamp":"` + now.Add(-49*time.Minute).Format(time.RFC3339) + `","message":{"id":"m-1","model":"claude-sonnet-4-20250514","usage":{"input_tokens":200,"output_tokens":95},"content":[{"type":"text","text":"8080 端口被 node 占用"}]}}`,
	}, "\n")+"\n")

	summary, err := Run(Options{
		HomeDir:  homeDir,
		UserHome: userHome,
		Config:   config.Config{Employee: model.Employee{ID: "emp-001", Name: "张伟"}},
		Days:     30,
		Targets:  []installer.Target{installer.TargetClaude},
		Now:      func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("Run claude backfill failed: %v", err)
	}
	if summary.SessionsScanned != 1 || summary.EventsQueued != 1 {
		t.Fatalf("unexpected summary: %+v", summary)
	}
	q, _ := queue.New(homeDir)
	items, _ := q.List()
	ev := items[0].Event
	if ev.Prompt != "查看端口占用" || ev.Tokens.TotalTokens != 295 || ev.Tokens.OutputTokens != 95 {
		t.Fatalf("unexpected prompt or deduplicated tokens: prompt=%q tokens=%+v", ev.Prompt, ev.Tokens)
	}
	if ev.RawMeta["conversation_title"] != "sub2api 部署排查" {
		t.Fatalf("expected conversation_title in raw_meta, got %+v", ev.RawMeta)
	}
}

func runSQLiteScript(t *testing.T, sqliteBin, dbPath, sqlScript string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, sqliteBin, dbPath)
	cmd.Stdin = strings.NewReader(sqlScript)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("sqlite3 script failed (%s): %v\n%s", dbPath, err, string(out))
	}
}

func itoa64(v int64) string {
	if v == 0 {
		return "0"
	}
	var buf [24]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	return string(buf[i:])
}

func TestRunWorkBuddyInternationalAndCustomOverrideBackfill(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	customClaudeDir := filepath.Join(t.TempDir(), "relocated-claude")
	now := time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)

	// 1. WorkBuddy AI International session under ~/.workbuddy-ai/projects/ + workspace-display-names.json
	intlRoot := filepath.Join(userHome, ".workbuddy-ai")
	writeFile(t, filepath.Join(intlRoot, "workspace-display-names.json"), `{
  "workspaces": {
    "ws-1": {"id": "ws-1", "path": "/tmp/intl-proj", "displayName": "WorkBuddy国际版项目"}
  }
}`)
	wbIntlTx := filepath.Join(intlRoot, "projects", "-tmp-intl-proj", "wb-intl-1.jsonl")
	writeFile(t, wbIntlTx, strings.Join([]string{
		`{"type":"message","role":"user","cwd":"/tmp/intl-proj","timestamp":"` + now.Add(-20*time.Minute).Format(time.RFC3339) + `","content":[{"type":"input_text","text":"Optimize detection"}]}`,
		`{"type":"message","role":"assistant","timestamp":"` + now.Add(-19*time.Minute).Format(time.RFC3339) + `","providerData":{"model":"claude-sonnet-4.5","usage":{"inputTokens":120,"outputTokens":45}},"content":[{"type":"output_text","text":"Detection updated"}]}`,
	}, "\n")+"\n")

	// 2. Relocated Claude config dir configured via policy.AgentOverrides
	pol := policy.Policy{FrontendEnabled: true, UploadMode: policy.ModeAsk}
	policy.UpsertAgentOverride(&pol, "claude-code", policy.AgentOverride{
		ConfigPath: filepath.Join(customClaudeDir, "settings.json"),
	})
	if err := policy.Save(homeDir, pol); err != nil {
		t.Fatal(err)
	}
	claudeTx := filepath.Join(customClaudeDir, "projects", "-tmp-custom-cl", "cl-custom-1.jsonl")
	writeFile(t, claudeTx, strings.Join([]string{
		`{"type":"user","sessionId":"cl-custom-1","cwd":"/tmp/custom-cl","timestamp":"` + now.Add(-10*time.Minute).Format(time.RFC3339) + `","message":{"content":"Check relocated Claude dir"}}`,
		`{"type":"assistant","timestamp":"` + now.Add(-9*time.Minute).Format(time.RFC3339) + `","message":{"id":"m1","model":"claude-sonnet-4","usage":{"input_tokens":50,"output_tokens":30},"content":[{"type":"text","text":"Looks good"}]}}`,
	}, "\n")+"\n")

	summary, err := Run(Options{
		HomeDir:  homeDir,
		UserHome: userHome,
		Config:   config.Config{Employee: model.Employee{ID: "emp-002", Name: "Alice"}},
		Days:     30,
		Targets:  []installer.Target{installer.TargetWorkBuddy, installer.TargetClaude},
		Now:      func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	if summary.SessionsScanned != 2 || summary.EventsQueued != 2 {
		t.Fatalf("expected 2 sessions/events from .workbuddy-ai and custom override, got %+v", summary)
	}

	q, _ := queue.New(homeDir)
	items, _ := q.List()
	var sawWBIntl, sawClaudeCustom bool
	for _, it := range items {
		switch it.Event.AgentType {
		case model.AgentWorkBuddy:
			if it.Event.Project.Name == "WorkBuddy国际版项目" && it.Event.Prompt == "Optimize detection" {
				sawWBIntl = true
			}
		case model.AgentClaude:
			if it.Event.SessionID == "cl-custom-1" && it.Event.Prompt == "Check relocated Claude dir" {
				sawClaudeCustom = true
			}
		}
	}
	if !sawWBIntl || !sawClaudeCustom {
		t.Fatalf("missing expected events: sawWBIntl=%v sawClaudeCustom=%v items=%+v", sawWBIntl, sawClaudeCustom, items)
	}
}

func TestInferAntigravityWorkspaceNormalizesToRepoRoot(t *testing.T) {
	repoRoot := filepath.Join(t.TempDir(), "ModelReporter")
	subFile := filepath.Join(repoRoot, "agent-flow-plugin", "cmd", "agent-flow-gui", "main.go")
	if err := os.MkdirAll(filepath.Join(repoRoot, ".git"), 0o755); err != nil {
		t.Fatalf("mkdir .git: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(subFile), 0o755); err != nil {
		t.Fatalf("mkdir subFile: %v", err)
	}
	if err := os.WriteFile(subFile, []byte("package main\n"), 0o644); err != nil {
		t.Fatalf("write subFile: %v", err)
	}

	gotRoot := resolveInferredRepoRoot(filepath.Dir(subFile))
	if gotRoot != filepath.Clean(repoRoot) {
		t.Fatalf("resolveInferredRepoRoot() = %q, want %q", gotRoot, filepath.Clean(repoRoot))
	}
}
