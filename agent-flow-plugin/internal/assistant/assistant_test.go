package assistant

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/i18n"
	"modelreporter/agent-flow/internal/installer"
	"modelreporter/agent-flow/internal/remote"
)

func writeFakeExecutable(t *testing.T, dir, name, body string) string {
	t.Helper()
	if runtime.GOOS == "windows" && !strings.HasSuffix(strings.ToLower(name), ".cmd") && !strings.HasSuffix(strings.ToLower(name), ".exe") {
		name += ".cmd"
	}
	p := filepath.Join(dir, name)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestDetectEnginesAndCursorPrecedence(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script executable test targets unix PATH behavior")
	}

	fakeBin := t.TempDir()
	userHome := t.TempDir()
	t.Setenv("PATH", fakeBin)

	writeFakeExecutable(t, fakeBin, "claude", "#!/bin/sh\necho claude\n")
	writeFakeExecutable(t, fakeBin, "codex", "#!/bin/sh\necho codex\n")
	// Non-cursor "agent" binary should NOT be mistaken for cursor-agent.
	writeFakeExecutable(t, fakeBin, "agent", "#!/bin/sh\necho 'Grok CLI agent'\n")

	mcpCfg := BuildMCPConfig(config.Config{ServerURL: "http://127.0.0.1:8787", APIKey: "mr_pat_test"})
	hooks := []installer.DoctorItem{
		{Target: installer.TargetCodex, Installed: true},
	}

	engines := DetectEngines(userHome, hooks, mcpCfg)
	byID := make(map[EngineID]EngineInfo, len(engines))
	for _, e := range engines {
		byID[e.ID] = e
	}

	if !byID[EngineClaude].Available {
		t.Fatalf("expected claude to be detected")
	}
	if byID[EngineClaude].InstallCmd == "" || byID[EngineClaude].InstallURL == "" || len(byID[EngineClaude].InstallSteps) == 0 {
		t.Fatalf("expected install metadata on EngineClaude, got %+v", byID[EngineClaude])
	}
	if byID[EngineAntigravity].InstallCmd != "" || byID[EngineAntigravity].InstallURL == "" || len(byID[EngineAntigravity].InstallSteps) == 0 {
		t.Fatalf("expected IDE steps and URL on EngineAntigravity, got %+v", byID[EngineAntigravity])
	}
	if !byID[EngineCodex].Available || !byID[EngineCodex].HookInstalled {
		t.Fatalf("expected codex available and hook_installed=true, got %+v", byID[EngineCodex])
	}
	if byID[EngineCursor].Available {
		t.Fatalf("expected non-cursor 'agent' binary to be rejected, got %+v", byID[EngineCursor])
	}
	if picked := PickDefaultEngine(engines, ""); picked != EngineCodex {
		t.Fatalf("PickDefaultEngine = %q, want %q (hook-installed engine)", picked, EngineCodex)
	}

	// Now place cursor-agent and verify it is detected cleanly.
	writeFakeExecutable(t, fakeBin, "cursor-agent", "#!/bin/sh\necho cursor\n")
	engines2 := DetectEngines(userHome, hooks, mcpCfg)
	for _, e := range engines2 {
		if e.ID == EngineCursor && (!e.Available || !strings.HasSuffix(e.BinaryPath, "cursor-agent")) {
			t.Fatalf("expected cursor-agent to be detected, got %+v", e)
		}
	}
}

func TestPrepareCommandAllEngines(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	runner := NewRunner()
	mcpCfg := BuildMCPConfig(config.Config{
		ServerURL: "http://127.0.0.1:8787",
		APIKey:    "secret-pat-token",
	})

	fakeBin := filepath.Join(t.TempDir(), "fake-cli")
	if err := os.WriteFile(fakeBin, []byte("x"), 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. Claude read-only scheduled
	prepClaude, err := runner.PrepareCommand(context.Background(), RunRequest{
		Engine:      EngineClaude,
		BinaryPath:  fakeBin,
		Prompt:      "hello",
		Permission:  ModeReadOnly,
		IsScheduled: true,
		HomeDir:     homeDir,
		UserHome:    userHome,
		MCP:         mcpCfg,
	})
	if err != nil {
		t.Fatalf("claude PrepareCommand: %v", err)
	}
	defer prepClaude.Cleanup()
	joinedClaude := strings.Join(prepClaude.Args, " ")
	for _, want := range []string{"-p", "--output-format stream-json", "--mcp-config", "--strict-mcp-config", "--disallowedTools Edit,Write,NotebookEdit,Bash,WebFetch,WebSearch"} {
		if !strings.Contains(joinedClaude, want) {
			t.Fatalf("claude args %q missing %q", joinedClaude, want)
		}
	}
	if !hasEnvPair(prepClaude.Env, "AGENT_FLOW_INTERNAL", "1") {
		t.Fatalf("expected AGENT_FLOW_INTERNAL=1 in env")
	}

	// 2. Codex read-only with bearer env var
	prepCodex, err := runner.PrepareCommand(context.Background(), RunRequest{
		Engine:      EngineCodex,
		BinaryPath:  fakeBin,
		Prompt:      "check status",
		Permission:  ModeReadOnly,
		IsScheduled: true,
		HomeDir:     homeDir,
		UserHome:    userHome,
		MCP:         mcpCfg,
	})
	if err != nil {
		t.Fatalf("codex PrepareCommand: %v", err)
	}
	defer prepCodex.Cleanup()
	joinedCodex := strings.Join(prepCodex.Args, " ")
	for _, want := range []string{"exec", "--json", "-s read-only", "--ephemeral", "mcp_servers.agentflow.url=", "mcp_servers.agentflow.bearer_token_env_var="} {
		if !strings.Contains(joinedCodex, want) {
			t.Fatalf("codex args %q missing %q", joinedCodex, want)
		}
	}
	if !hasEnvPair(prepCodex.Env, "AGENTFLOW_MCP_TOKEN", "secret-pat-token") {
		t.Fatalf("expected AGENTFLOW_MCP_TOKEN in codex env")
	}
	if prepCodex.Stdin != "check status" {
		t.Fatalf("expected prompt in codex stdin, got %q", prepCodex.Stdin)
	}

	// 3. Antigravity read-only resume
	prepAgy, err := runner.PrepareCommand(context.Background(), RunRequest{
		Engine:            EngineAntigravity,
		BinaryPath:        fakeBin,
		Prompt:            "continue",
		ExternalSessionID: "conv-123",
		Permission:        ModeReadOnly,
		HomeDir:           homeDir,
		UserHome:          userHome,
		MCP:               mcpCfg,
		AutoSyncMCP:       false,
	})
	if err != nil {
		t.Fatalf("agy PrepareCommand: %v", err)
	}
	if hasExactArg(prepAgy.Args, "-p") {
		t.Fatalf("agy args %v must not contain standalone -p", prepAgy.Args)
	}
	if !hasExactArg(prepAgy.Args, "-p=continue") {
		t.Fatalf("agy args %v missing exact -p=continue", prepAgy.Args)
	}
	joinedAgy := strings.Join(prepAgy.Args, " ")
	for _, want := range []string{"--output-format stream-json", "--resume conv-123", "--mode plan"} {
		if !strings.Contains(joinedAgy, want) {
			t.Fatalf("agy args %q missing %q", joinedAgy, want)
		}
	}

	// 4. Cursor read-only vs full
	prepCursor, err := runner.PrepareCommand(context.Background(), RunRequest{
		Engine:      EngineCursor,
		BinaryPath:  fakeBin,
		Prompt:      "hi",
		Permission:  ModeReadOnly,
		HomeDir:     homeDir,
		UserHome:    userHome,
		MCP:         mcpCfg,
		AutoSyncMCP: false,
	})
	if err != nil {
		t.Fatalf("cursor PrepareCommand: %v", err)
	}
	joinedCursor := strings.Join(prepCursor.Args, " ")
	if !strings.Contains(joinedCursor, "--mode ask") || !strings.Contains(joinedCursor, "--stream-partial-output") {
		t.Fatalf("unexpected cursor args: %q", joinedCursor)
	}

	// 5. WorkBuddy / CodeBuddy
	prepWB, err := runner.PrepareCommand(context.Background(), RunRequest{
		Engine:      EngineWorkBuddy,
		BinaryPath:  fakeBin,
		Prompt:      "report",
		Permission:  ModeReadOnly,
		IsScheduled: true,
		HomeDir:     homeDir,
		UserHome:    userHome,
		MCP:         mcpCfg,
	})
	if err != nil {
		t.Fatalf("workbuddy PrepareCommand: %v", err)
	}
	defer prepWB.Cleanup()
	joinedWB := strings.Join(prepWB.Args, " ")
	if !strings.Contains(joinedWB, "--mcp-config") || !strings.Contains(joinedWB, "--strict-mcp-config") {
		t.Fatalf("unexpected workbuddy args: %q", joinedWB)
	}
}

func TestStreamParserAllSchemas(t *testing.T) {
	// Claude / stream_event + cumulative assistant + result dedup
	var p StreamParser
	p.ParseLine(`{"type":"system","session_id":"sess-claude-1"}`)
	p.ParseLine(`{"type":"stream_event","event":{"delta":{"type":"text_delta","text":"Hello "}}}`)
	p.ParseLine(`{"type":"stream_event","event":{"delta":{"type":"text_delta","text":"World"}}}`)
	p.ParseLine(`{"type":"assistant","message":{"content":[{"type":"tool_use","name":"get_team_overview"}]}}`)
	p.ParseLine(`{"type":"user","message":{"content":[{"type":"tool_result","tool_name":"get_team_overview"}]}}`)
	p.ParseLine(`{"type":"assistant","message":{"content":[{"type":"text","text":"Hello World"}]}}`)
	p.ParseLine(`{"type":"result","session_id":"sess-claude-1","result":"Hello World"}`)
	if got := p.Text(); got != "Hello World" {
		t.Fatalf("claude dedup failed: got %q, want %q", got, "Hello World")
	}

	// Codex JSONL
	var pCodex StreamParser
	ev1 := pCodex.ParseLine(`{"type":"thread.started","thread_id":"thr_999"}`)
	if len(ev1) == 0 || ev1[0].SessionID != "thr_999" {
		t.Fatalf("expected thread_id thr_999, got %+v", ev1)
	}
	evTool := pCodex.ParseLine(`{"type":"item.completed","item":{"type":"mcp_tool_call","server":"agentflow","tool":"list_projects","status":"completed"}}`)
	if len(evTool) == 0 || evTool[0].ToolEvent == nil || evTool[0].ToolEvent.Name != "list_projects" || evTool[0].ToolEvent.Status != "done" {
		t.Fatalf("unexpected codex tool event: %+v", evTool)
	}
	pCodex.ParseLine(`{"type":"item.completed","item":{"type":"agent_message","text":"Codex 报告完成"}}`)
	if got := pCodex.Text(); got != "Codex 报告完成" {
		t.Fatalf("codex text = %q", got)
	}

	// Plain-text fallback
	var pPlain StreamParser
	pPlain.ParseLine("plain line 1")
	pPlain.ParseLine("plain line 2")
	if !strings.Contains(pPlain.Text(), "plain line 1\nplain line 2\n") {
		t.Fatalf("plain fallback text = %q", pPlain.Text())
	}
}

func TestPromptsRoleAwareAndPlaceholders(t *testing.T) {
	t.Cleanup(i18n.WithLang(i18n.LangZH))

	empRC := RoleContextFromAuth(&remote.AuthMeResponse{
		User: &remote.AuthUser{
			Role:           "employee",
			DisplayName:    "李雷",
			EmployeeID:     "emp-002",
			DepartmentName: "客户端组",
			EnterpriseName: "极客云",
		},
	}, config.Config{})
	if empRC.IsAdmin {
		t.Fatalf("employee should not be admin")
	}
	empPrompt := DefaultReportPrompt("daily", empRC)
	if strings.Contains(empPrompt, "二、团队/部门整体进展") {
		t.Fatalf("employee prompt should not include admin team section")
	}

	adminRC := RoleContextFromAuth(&remote.AuthMeResponse{
		User: &remote.AuthUser{
			Role:           "dept_admin",
			DisplayName:    "张伟",
			EmployeeID:     "emp-001",
			DepartmentName: "平台研发部",
			EnterpriseName: "极客云",
		},
	}, config.Config{})
	if !adminRC.IsAdmin {
		t.Fatalf("dept_admin should be admin")
	}
	adminPrompt := DefaultReportPrompt("weekly", adminRC)
	if !strings.Contains(adminPrompt, "## 一、个人工作进展") || !strings.Contains(adminPrompt, "## 二、团队/部门整体进展") {
		t.Fatalf("admin prompt missing combined 2-section format: %s", adminPrompt)
	}

	now := time.Date(2026, 12, 7, 18, 5, 0, 0, time.Local)
	custom := BuildReportPrompt("daily", "日期={{date}} 员工={{employee_name}} 范围={{scope_label}}", adminRC, now)
	if !strings.Contains(custom, "日期=2026-12-07") || !strings.Contains(custom, "员工=张伟") || !strings.Contains(custom, "极客云 · 仅平台研发部及下级部门") {
		t.Fatalf("placeholder interpolation failed: %s", custom)
	}

	restoreEN := i18n.WithLang(i18n.LangEN)
	defer restoreEN()
	adminEN := RoleContextFromAuth(&remote.AuthMeResponse{
		User: &remote.AuthUser{
			Role:           "dept_admin",
			DisplayName:    "Wei Zhang",
			EmployeeID:     "emp-001",
			DepartmentName: "Platform R&D",
			EnterpriseName: "GeekCloud",
		},
	}, config.Config{})
	promptEN := DefaultReportPrompt("weekly", adminEN)
	if !strings.Contains(promptEN, "## I. Personal Work Progress") || !strings.Contains(promptEN, "## II. Team / Department Overview") {
		t.Fatalf("english admin prompt missing sections: %s", promptEN)
	}
	if !strings.Contains(adminEN.ScopeLabel, "Platform R&D & Sub-departments Only") {
		t.Fatalf("unexpected English ScopeLabel: %q", adminEN.ScopeLabel)
	}
}

func TestEvaluateDueAndCatchUp(t *testing.T) {
	loc := time.FixedZone("CST", 8*3600)
	settings := DefaultSettings()
	settings.DailyReport.Enabled = true
	settings.DailyReport.Time = "18:00"
	settings.DailyReport.WorkdaysOnly = true
	settings.WeeklyReport.Enabled = true
	settings.WeeklyReport.Weekday = int(time.Friday)
	settings.WeeklyReport.Time = "17:30"

	// Monday 18:02 -> daily due ("schedule"), weekly not due yet.
	mon := time.Date(2026, 12, 7, 18, 2, 0, 0, loc)
	jobs := EvaluateDue(settings, mon, loc)
	if len(jobs) != 1 || jobs[0].Kind != "daily" || jobs[0].TriggeredBy != "schedule" || jobs[0].PeriodKey != "2026-12-07" {
		t.Fatalf("unexpected Monday 18:02 jobs: %+v", jobs)
	}

	// Monday 20:00 -> daily due as catchup if not yet run.
	monLate := time.Date(2026, 12, 7, 20, 0, 0, 0, loc)
	jobsLate := EvaluateDue(settings, monLate, loc)
	if len(jobsLate) != 1 || jobsLate[0].TriggeredBy != "catchup" {
		t.Fatalf("expected catchup trigger, got %+v", jobsLate)
	}

	// Idempotent once LastRunPeriod matches.
	settings.DailyReport.LastRunPeriod = "2026-12-07"
	if jobsDone := EvaluateDue(settings, monLate, loc); len(jobsDone) != 0 {
		t.Fatalf("expected 0 jobs after LastRunPeriod set, got %+v", jobsDone)
	}

	// Saturday 19:00 -> daily skipped (WorkdaysOnly=true), weekly catchup triggers!
	sat := time.Date(2026, 12, 12, 19, 0, 0, 0, loc)
	jobsSat := EvaluateDue(settings, sat, loc)
	if len(jobsSat) != 1 || jobsSat[0].Kind != "weekly" || jobsSat[0].TriggeredBy != "catchup" || jobsSat[0].PeriodKey != "2026-W50" {
		t.Fatalf("expected Saturday weekly catchup 2026-W50, got %+v", jobsSat)
	}
}

func TestStoreCRUDAndMCPProbeAndCursorMerge(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	st, err := NewStore(homeDir)
	if err != nil {
		t.Fatal(err)
	}

	// Settings
	if err := st.SaveSettings(AssistantSettings{
		DefaultEngine:     EngineCodex,
		DefaultPermission: ModeReadOnly,
		AutoSyncMCP:       true,
		DailyReport:       ReportSchedule{Enabled: true, Time: "18:30", WorkdaysOnly: true},
		WeeklyReport:      ReportSchedule{Enabled: true, Weekday: 5, Time: "17:00"},
	}); err != nil {
		t.Fatal(err)
	}
	loaded, err := st.LoadSettings()
	if err != nil || loaded.DefaultEngine != EngineCodex || loaded.DailyReport.Time != "18:30" {
		t.Fatalf("unexpected loaded settings: %+v err=%v", loaded, err)
	}

	// Chats
	chat := ChatSession{
		ID:        NewID("chat"),
		Title:     "测试对话",
		Engine:    EngineClaude,
		CreatedAt: "2026-12-07T10:00:00Z",
		UpdatedAt: "2026-12-07T10:00:00Z",
		Messages:  []ChatMessage{{ID: "m1", Role: "user", Content: "hi", CreatedAt: "2026-12-07T10:00:00Z"}},
	}
	if err := st.SaveChat(chat); err != nil {
		t.Fatal(err)
	}
	chats, err := st.ListChats()
	if err != nil || len(chats) != 1 || chats[0].ID != chat.ID {
		t.Fatalf("ListChats = %+v err=%v", chats, err)
	}
	if err := st.DeleteChat(chat.ID); err != nil {
		t.Fatal(err)
	}

	// Reports
	rep := ReportRecord{
		ID:        NewID("rep"),
		Kind:      "daily",
		PeriodKey: "2026-12-07",
		Title:     "日报",
		Status:    "done",
		Content:   "# 今日日报\n完成测试",
		CreatedAt: "2026-12-07T10:00:00Z",
	}
	if err := st.SaveReport(rep); err != nil {
		t.Fatal(err)
	}
	reps, err := st.ListReports("daily", 10)
	if err != nil || len(reps) != 1 || reps[0].ID != rep.ID {
		t.Fatalf("ListReports = %+v err=%v", reps, err)
	}

	// Mock MCP Server
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer pat-123" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		method, _ := req["method"].(string)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Mcp-Session-Id", "mcp-sess-1")
		if method == "initialize" {
			_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": req["id"], "result": map[string]any{"protocolVersion": "2025-03-26"}})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0",
			"id":      req["id"],
			"result": map[string]any{
				"tools": []map[string]any{{"name": "get_team_overview"}, {"name": "list_projects"}},
			},
		})
	}))
	defer srv.Close()

	mcpCfg := BuildMCPConfig(config.Config{ServerURL: srv.URL, APIKey: "pat-123"})
	res := TestMCPConnection(context.Background(), mcpCfg)
	if !res.Connected || res.ToolCount != 2 {
		t.Fatalf("TestMCPConnection failed: %+v", res)
	}

	// Lossless merge into ~/.cursor/mcp.json
	cursorPath := filepath.Join(userHome, ".cursor", "mcp.json")
	if err := os.MkdirAll(filepath.Dir(cursorPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cursorPath, []byte(`{"mcpServers":{"other":{"url":"http://example.com"}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := mergeCursorMCPConfig(cursorPath, mcpCfg); err != nil {
		t.Fatal(err)
	}
	mergedRaw, _ := os.ReadFile(cursorPath)
	if !strings.Contains(string(mergedRaw), `"other"`) || !strings.Contains(string(mergedRaw), `"agentflow"`) {
		t.Fatalf("cursor mcp merge lost existing keys: %s", string(mergedRaw))
	}
}

func TestRunnerExecutionWithHelperSubprocess(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	runner := NewRunner()
	runner.ExecFactory = func(ctx context.Context, binary string, args ...string) *exec.Cmd {
		cs := append([]string{"-test.run=TestAssistantHelperProcess", "--"}, args...)
		cmd := exec.CommandContext(ctx, os.Args[0], cs...)
		cmd.Env = append(os.Environ(), "GO_WANT_ASSISTANT_HELPER=1")
		return cmd
	}

	var deltas []string
	res, err := runner.Run(context.Background(), RunRequest{
		Engine:     EngineClaude,
		BinaryPath: os.Args[0],
		Prompt:     "hello",
		Permission: ModeReadOnly,
		HomeDir:    homeDir,
		UserHome:   userHome,
		MCP:        BuildMCPConfig(config.Config{ServerURL: "http://127.0.0.1:8787"}),
		OnEvent: func(ev StreamEvent) {
			if ev.DeltaText != "" {
				deltas = append(deltas, ev.DeltaText)
			}
		},
	})
	if err != nil {
		t.Fatalf("Runner.Run failed: %v", err)
	}
	if res.ExternalSessionID != "helper-sess-1" || res.Content != "Part1 Part2" {
		t.Fatalf("unexpected RunResult: %+v", res)
	}
	if strings.Join(deltas, "") != "Part1 Part2" {
		t.Fatalf("unexpected streamed deltas: %v", deltas)
	}
}

func TestAssistantHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_ASSISTANT_HELPER") != "1" {
		return
	}
	fmt.Println(`{"type":"system","session_id":"helper-sess-1"}`)
	fmt.Println(`{"type":"stream_event","event":{"delta":{"type":"text_delta","text":"Part1 "}}}`)
	fmt.Println(`{"type":"stream_event","event":{"delta":{"type":"text_delta","text":"Part2"}}}`)
	fmt.Println(`{"type":"result","session_id":"helper-sess-1","result":"Part1 Part2"}`)
	os.Exit(0)
}

func TestPrepareCommandAntigravityPromptVerbatim(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	runner := NewRunner()
	fakeBin := filepath.Join(t.TempDir(), "fake-cli")
	if err := os.WriteFile(fakeBin, []byte("x"), 0o755); err != nil {
		t.Fatal(err)
	}

	prompt := "- check --status\nline 2"
	prep, err := runner.PrepareCommand(context.Background(), RunRequest{
		Engine:      EngineAntigravity,
		BinaryPath:  fakeBin,
		Prompt:      prompt,
		Permission:  ModeFull,
		HomeDir:     homeDir,
		UserHome:    userHome,
		AutoSyncMCP: false,
	})
	if err != nil {
		t.Fatalf("agy PrepareCommand: %v", err)
	}
	defer prep.Cleanup()

	if hasExactArg(prep.Args, "-p") {
		t.Fatalf("agy args %v must not contain standalone -p", prep.Args)
	}
	wantArg := "-p=" + prompt
	if !hasExactArg(prep.Args, wantArg) {
		t.Fatalf("agy args %v missing exact verbatim prompt arg %q", prep.Args, wantArg)
	}
}

func hasExactArg(args []string, want string) bool {
	for _, a := range args {
		if a == want {
			return true
		}
	}
	return false
}

func hasEnvPair(env []string, key, want string) bool {
	prefix := key + "="
	for _, entry := range env {
		if strings.HasPrefix(entry, prefix) {
			return strings.TrimPrefix(entry, prefix) == want
		}
	}
	return false
}

func TestRunnerCancelKillsSubprocessHoldingStdout(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	runner := NewRunner()
	runner.ExecFactory = func(ctx context.Context, binary string, args ...string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=TestAssistantSleepChildHelperProcess")
		cmd.Env = append(os.Environ(), "GO_WANT_ASSISTANT_SLEEP_HELPER=1")
		return cmd
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	startedCh := make(chan struct{}, 1)
	doneCh := make(chan error, 1)
	go func() {
		_, err := runner.Run(ctx, RunRequest{
			Engine:     EngineClaude,
			BinaryPath: os.Args[0],
			Prompt:     "hang-test",
			Permission: ModeReadOnly,
			HomeDir:    homeDir,
			UserHome:   userHome,
			OnEvent: func(ev StreamEvent) {
				if ev.SessionID == "sleep-sess-1" {
					select {
					case startedCh <- struct{}{}:
					default:
					}
				}
			},
		})
		doneCh <- err
	}()

	select {
	case <-startedCh:
	case <-time.After(3 * time.Second):
		cancel()
		t.Fatal("timed out waiting for helper process startup event")
	}

	cancelAt := time.Now()
	cancel()

	select {
	case err := <-doneCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
		if elapsed := time.Since(cancelAt); elapsed > 4*time.Second {
			t.Fatalf("cancel took too long (%v), child pipe likely hung", elapsed)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("runner.Run hung after context cancellation while child held stdout open")
	}
}

func TestAssistantSleepChildHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_ASSISTANT_SLEEP_HELPER") != "1" {
		return
	}
	if os.Getenv("GO_WANT_ASSISTANT_SLEEP_GRANDCHILD") == "1" {
		time.Sleep(30 * time.Second)
		os.Exit(0)
	}
	child := exec.Command(os.Args[0], "-test.run=TestAssistantSleepChildHelperProcess")
	child.Env = append(os.Environ(), "GO_WANT_ASSISTANT_SLEEP_HELPER=1", "GO_WANT_ASSISTANT_SLEEP_GRANDCHILD=1")
	child.Stdout = os.Stdout
	child.Stderr = os.Stderr
	_ = child.Start()

	fmt.Println(`{"type":"system","session_id":"sleep-sess-1"}`)
	time.Sleep(30 * time.Second)
	os.Exit(0)
}
