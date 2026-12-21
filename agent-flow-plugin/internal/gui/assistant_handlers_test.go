package gui

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"modelreporter/agent-flow/internal/assistant"
	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/installer"
	"modelreporter/agent-flow/internal/policy"
	"modelreporter/agent-flow/internal/queue"
)

func TestMain(m *testing.M) {
	notifyDesktopFn = func(_, _, _ string) {}
	os.Exit(m.Run())
}

func doLocalRequest(t *testing.T, ts *httptest.Server, method, path string, body any) *http.Response {
	t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, ts.URL+path, reader)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-Local-Token", "test-local-token-abc123")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func TestExecuteHookCommandSkipsWhenInternalEnvSet(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	t.Setenv("AGENT_FLOW_INTERNAL", "1")

	var stdout, stderr bytes.Buffer
	stdin := strings.NewReader(`{"session_id":"internal-1","cwd":"/tmp/proj","prompt":"secret prompt"}`)
	code := ExecuteHookCommand([]string{"--agent", "claude-code", "--event", "UserPromptSubmit"}, stdin, &stdout, &stderr, CLIDeps{
		HomeDir:  homeDir,
		UserHome: userHome,
		Now:      func() time.Time { return time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC) },
	})
	if code != 0 {
		t.Fatalf("ExecuteHookCommand exit=%d, want 0", code)
	}
	if strings.TrimSpace(stdout.String()) != "{}" {
		t.Fatalf("expected {}, got %q", stdout.String())
	}

	pending, err := policy.ListPendingSessions(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(pending) != 0 {
		t.Fatalf("expected 0 pending sessions, got %d", len(pending))
	}
	if q, err := queue.New(homeDir); err == nil {
		if cnt, _ := q.Count(); cnt != 0 {
			t.Fatalf("expected 0 queued events, got %d", cnt)
		}
	}
}

func TestIsAssistantWorkspacePath(t *testing.T) {
	homeDir := t.TempDir()
	ws := assistant.AssistantWorkspaceDir(homeDir)
	if !isAssistantWorkspacePath(homeDir, ws) {
		t.Fatalf("expected assistant workspace itself to match")
	}
	if !isAssistantWorkspacePath(homeDir, filepath.Join(ws, "nested")) {
		t.Fatalf("expected nested dir inside assistant workspace to match")
	}
	if isAssistantWorkspacePath(homeDir, t.TempDir()) {
		t.Fatalf("unrelated directory must not match")
	}
}

func TestAssistantHTTPEndpointsAndChatSend(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	fakeBinDir := t.TempDir()
	t.Setenv("PATH", fakeBinDir)

	fakeClaude := filepath.Join(fakeBinDir, "claude")
	if err := os.WriteFile(fakeClaude, []byte("#!/bin/sh\necho ok\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = config.Save(homeDir, config.Config{
		ServerURL: "http://127.0.0.1:18787",
		Employee:  config.Config{}.Employee,
	})

	srv, ts := newTestServer(t, homeDir, userHome, nil)
	srv.assistant.runner.ExecFactory = func(ctx context.Context, binary string, args ...string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=TestGUIAssistantHelperProcess")
		cmd.Env = append(os.Environ(), "GO_WANT_GUI_ASSISTANT_HELPER=1")
		return cmd
	}

	// 1. GET /api/local/assistant/status
	resp := doLocalRequest(t, ts, http.MethodGet, "/api/local/assistant/status", nil)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status endpoint returned %d", resp.StatusCode)
	}
	var statusPayload map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&statusPayload); err != nil {
		t.Fatal(err)
	}
	if _, ok := statusPayload["engines"]; !ok {
		t.Fatalf("missing engines in status payload")
	}

	// 2. PUT /api/local/assistant/config
	cfgResp := doLocalRequest(t, ts, http.MethodPut, "/api/local/assistant/config", map[string]any{
		"default_engine":     "claude-code",
		"default_permission": "read-only",
		"auto_sync_mcp":      true,
		"daily_report": map[string]any{
			"enabled":       true,
			"time":          "18:15",
			"workdays_only": true,
		},
	})
	cfgResp.Body.Close()
	if cfgResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT config status=%d", cfgResp.StatusCode)
	}

	// 3. POST /api/local/assistant/chat/send
	sendResp := doLocalRequest(t, ts, http.MethodPost, "/api/local/assistant/chat/send", map[string]any{
		"prompt":          "请生成今日日报",
		"engine":          "claude-code",
		"permission_mode": "read-only",
	})
	var sendPayload struct {
		OK     bool   `json:"ok"`
		ChatID string `json:"chat_id"`
		RunID  string `json:"run_id"`
	}
	if err := json.NewDecoder(sendResp.Body).Decode(&sendPayload); err != nil {
		t.Fatal(err)
	}
	sendResp.Body.Close()
	if sendResp.StatusCode != http.StatusOK || !sendPayload.OK || sendPayload.ChatID == "" {
		t.Fatalf("chat send failed: status=%d payload=%+v", sendResp.StatusCode, sendPayload)
	}

	// Poll chat detail until background runner finishes.
	deadline := time.Now().Add(5 * time.Second)
	var finalContent string
	for time.Now().Before(deadline) {
		detailResp := doLocalRequest(t, ts, http.MethodGet, "/api/local/assistant/chats/detail?id="+sendPayload.ChatID, nil)
		var detail struct {
			Chat assistant.ChatSession `json:"chat"`
		}
		_ = json.NewDecoder(detailResp.Body).Decode(&detail)
		detailResp.Body.Close()
		if len(detail.Chat.Messages) == 2 && detail.Chat.Messages[1].Status == "done" {
			finalContent = detail.Chat.Messages[1].Content
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if finalContent != "GUI mock reply" {
		t.Fatalf("expected mock reply from background chat run, got %q", finalContent)
	}

	// 4. Reports save + list + export
	rep := assistant.ReportRecord{
		ID:        "rep_test_001",
		Kind:      "daily",
		PeriodKey: "2026-12-07",
		Title:     "测试日报",
		Status:    "done",
		Content:   "# 今日日报\n- 完成联调",
		CreatedAt: "2026-12-07T10:00:00Z",
	}
	if err := srv.assistant.store.SaveReport(rep); err != nil {
		t.Fatal(err)
	}
	expResp := doLocalRequest(t, ts, http.MethodGet, "/api/local/assistant/reports/export?id=rep_test_001", nil)
	expBytes, _ := io.ReadAll(expResp.Body)
	expResp.Body.Close()
	if expResp.StatusCode != http.StatusOK || !strings.Contains(string(expBytes), "# 今日日报") {
		t.Fatalf("report export unexpected: status=%d body=%q", expResp.StatusCode, string(expBytes))
	}
}

func TestAssistantUninstalledEngineReturnsInstallGuidance(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	_ = config.Save(homeDir, config.Config{ServerURL: "http://127.0.0.1:18787"})

	srv, ts := newTestServer(t, homeDir, userHome, nil)
	srv.assistant.detectEngines = func(uh string, hookTargets []installer.DoctorItem, mcpCfg assistant.MCPConfig) []assistant.EngineInfo {
		return []assistant.EngineInfo{
			{
				ID:           assistant.EngineClaude,
				Name:         "Claude Code",
				Command:      "claude",
				BinaryPath:   "/usr/local/bin/claude",
				Available:    true,
				InstallHint:  "npm install -g @anthropic-ai/claude-code",
				InstallCmd:   "npm install -g @anthropic-ai/claude-code",
				InstallURL:   "https://docs.anthropic.com/en/docs/claude-code/overview",
				InstallSteps: []string{"step 1"},
			},
			{
				ID:           assistant.EngineCodex,
				Name:         "Codex",
				Command:      "codex",
				Available:    false,
				InstallHint:  "npm install -g @openai/codex",
				InstallCmd:   "npm install -g @openai/codex",
				InstallURL:   "https://github.com/openai/codex",
				InstallSteps: []string{"安装 Node.js", "执行 npm install -g @openai/codex"},
			},
		}
	}

	// 1. Chat send targeting uninstalled engine must return HTTP 400 with engine_not_installed + install metadata.
	resp := doLocalRequest(t, ts, http.MethodPost, "/api/local/assistant/chat/send", map[string]any{
		"prompt": "帮我查询今天的工作进展",
		"engine": "codex",
	})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("chat send uninstalled status=%d, want 400", resp.StatusCode)
	}
	var chatErr struct {
		Error  string                `json:"error"`
		Code   string                `json:"code"`
		Engine *assistant.EngineInfo `json:"engine"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&chatErr); err != nil {
		t.Fatal(err)
	}
	if chatErr.Code != "engine_not_installed" {
		t.Fatalf("chat error code=%q, want engine_not_installed", chatErr.Code)
	}
	if chatErr.Engine == nil || chatErr.Engine.ID != assistant.EngineCodex || chatErr.Engine.InstallCmd == "" || len(chatErr.Engine.InstallSteps) == 0 {
		t.Fatalf("expected codex install metadata, got %+v", chatErr.Engine)
	}

	// 2. Manual report generation explicitly targeting uninstalled engine must NOT silently fall back.
	repResp := doLocalRequest(t, ts, http.MethodPost, "/api/local/assistant/reports/generate", map[string]any{
		"kind":   "daily",
		"engine": "codex",
	})
	defer repResp.Body.Close()
	if repResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("manual report uninstalled status=%d, want 400", repResp.StatusCode)
	}
	var repErr struct {
		Code   string                `json:"code"`
		Engine *assistant.EngineInfo `json:"engine"`
	}
	if err := json.NewDecoder(repResp.Body).Decode(&repErr); err != nil {
		t.Fatal(err)
	}
	if repErr.Code != "engine_not_installed" || repErr.Engine == nil || repErr.Engine.ID != assistant.EngineCodex {
		t.Fatalf("unexpected report error payload: %+v", repErr)
	}
}

func TestAssistantEngineLoginEndpointAndAuthRequiredFlow(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	_ = config.Save(homeDir, config.Config{ServerURL: "http://127.0.0.1:18787"})

	srv, ts := newTestServer(t, homeDir, userHome, nil)
	srv.assistant.detectEngines = func(uh string, hookTargets []installer.DoctorItem, mcpCfg assistant.MCPConfig) []assistant.EngineInfo {
		return []assistant.EngineInfo{
			{
				ID:         assistant.EngineClaude,
				Name:       "Claude Code",
				Command:    "claude",
				BinaryPath: "/usr/local/bin/claude",
				Available:  true,
				LoginCmd:   "claude auth login",
				LoginSteps: []string{"run claude auth login"},
			},
			{
				ID:        assistant.EngineCodex,
				Name:      "Codex",
				Command:   "codex",
				Available: false,
				LoginCmd:  "codex login",
			},
		}
	}

	var launchedReq assistant.TerminalLoginRequest
	srv.assistant.launchTerminalLogin = func(ctx context.Context, req assistant.TerminalLoginRequest) (assistant.TerminalLoginResult, error) {
		launchedReq = req
		return assistant.TerminalLoginResult{
			Engine:     req.Engine,
			EngineName: "Claude Code",
			LoginCmd:   "claude auth login",
			Terminal:   "Terminal.app",
			ScriptPath: "/tmp/login-claude.command",
		}, nil
	}

	// 1. Method validation
	getResp := doLocalRequest(t, ts, http.MethodGet, "/api/local/assistant/engine/login", nil)
	getResp.Body.Close()
	if getResp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("GET engine/login status=%d, want 405", getResp.StatusCode)
	}

	// 2. Invalid engine
	badResp := doLocalRequest(t, ts, http.MethodPost, "/api/local/assistant/engine/login", map[string]any{"engine": "unknown-cli"})
	badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid engine status=%d, want 400", badResp.StatusCode)
	}

	// 3. Uninstalled engine returns engine_not_installed
	missingResp := doLocalRequest(t, ts, http.MethodPost, "/api/local/assistant/engine/login", map[string]any{"engine": "codex"})
	var missingPayload struct {
		Code string `json:"code"`
	}
	_ = json.NewDecoder(missingResp.Body).Decode(&missingPayload)
	missingResp.Body.Close()
	if missingResp.StatusCode != http.StatusBadRequest || missingPayload.Code != "engine_not_installed" {
		t.Fatalf("uninstalled engine login status=%d payload=%+v", missingResp.StatusCode, missingPayload)
	}

	// 4. Installed engine opens terminal login launcher
	okResp := doLocalRequest(t, ts, http.MethodPost, "/api/local/assistant/engine/login", map[string]any{"engine": "claude"})
	var okPayload struct {
		OK       bool   `json:"ok"`
		Engine   string `json:"engine"`
		LoginCmd string `json:"login_cmd"`
		Terminal string `json:"terminal"`
		Message  string `json:"message"`
	}
	if err := json.NewDecoder(okResp.Body).Decode(&okPayload); err != nil {
		t.Fatal(err)
	}
	okResp.Body.Close()
	if okResp.StatusCode != http.StatusOK || !okPayload.OK || okPayload.Terminal != "Terminal.app" || okPayload.LoginCmd != "claude auth login" {
		t.Fatalf("unexpected login response: status=%d payload=%+v", okResp.StatusCode, okPayload)
	}
	if launchedReq.Engine != assistant.EngineClaude || launchedReq.BinaryPath != "/usr/local/bin/claude" {
		t.Fatalf("unexpected launchedReq: %+v", launchedReq)
	}

	// 5. Subscribe SSE + run chat returning "Invalid API key · Please run /login"
	sseCtx, cancelSSE := context.WithCancel(context.Background())
	defer cancelSSE()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/api/local/events?token="+srv.Token(), nil)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatal(err)
	}
	defer sseResp.Body.Close()

	sseEvents := make(chan string, 32)
	go func() {
		buf := make([]byte, 4096)
		var acc strings.Builder
		for {
			n, rErr := sseResp.Body.Read(buf)
			if n > 0 {
				acc.Write(buf[:n])
				for {
					s := acc.String()
					idx := strings.Index(s, "\n\n")
					if idx < 0 {
						break
					}
					sseEvents <- s[:idx]
					acc.Reset()
					acc.WriteString(s[idx+2:])
				}
			}
			if rErr != nil {
				return
			}
		}
	}()

	srv.assistant.runner.ExecFactory = func(ctx context.Context, binary string, args ...string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=TestGUIAssistantHelperProcess")
		cmd.Env = append(os.Environ(), "GO_WANT_GUI_ASSISTANT_HELPER=1", "GO_WANT_GUI_ASSISTANT_MODE=auth_error")
		return cmd
	}

	sendResp := doLocalRequest(t, ts, http.MethodPost, "/api/local/assistant/chat/send", map[string]any{
		"prompt": "帮我总结今天进度",
		"engine": "claude-code",
	})
	var sendPayload struct {
		ChatID string `json:"chat_id"`
	}
	_ = json.NewDecoder(sendResp.Body).Decode(&sendPayload)
	sendResp.Body.Close()

	// Wait for persisted ChatMessage with AuthRequired == true
	deadline := time.Now().Add(5 * time.Second)
	var chatDone bool
	for time.Now().Before(deadline) {
		detailResp := doLocalRequest(t, ts, http.MethodGet, "/api/local/assistant/chats/detail?id="+sendPayload.ChatID, nil)
		var detail struct {
			Chat assistant.ChatSession `json:"chat"`
		}
		_ = json.NewDecoder(detailResp.Body).Decode(&detail)
		detailResp.Body.Close()
		if len(detail.Chat.Messages) == 2 && detail.Chat.Messages[1].Status == "error" {
			if !detail.Chat.Messages[1].AuthRequired {
				t.Fatalf("expected ChatMessage.AuthRequired=true, got false (err=%q)", detail.Chat.Messages[1].Error)
			}
			chatDone = true
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !chatDone {
		t.Fatalf("timed out waiting for auth-error chat completion")
	}

	// Verify SSE assistant_chat_done contains auth_required: true
	foundChatSSE := false
	sseDeadline := time.After(3 * time.Second)
	for !foundChatSSE {
		select {
		case frame := <-sseEvents:
			if strings.Contains(frame, "event: assistant_chat_done") && strings.Contains(frame, `"auth_required":true`) {
				foundChatSSE = true
			}
		case <-sseDeadline:
			t.Fatalf("did not receive assistant_chat_done SSE with auth_required=true")
		}
	}

	// 6. Report generation hitting auth error persists ReportRecord.AuthRequired == true
	repResp := doLocalRequest(t, ts, http.MethodPost, "/api/local/assistant/reports/generate", map[string]any{
		"kind":   "daily",
		"engine": "claude-code",
	})
	var repStart struct {
		Report assistant.ReportRecord `json:"report"`
	}
	_ = json.NewDecoder(repResp.Body).Decode(&repStart)
	repResp.Body.Close()

	repDeadline := time.Now().Add(5 * time.Second)
	var repDone bool
	for time.Now().Before(repDeadline) {
		rResp := doLocalRequest(t, ts, http.MethodGet, "/api/local/assistant/reports/detail?id="+repStart.Report.ID, nil)
		var rPayload struct {
			Report assistant.ReportRecord `json:"report"`
		}
		_ = json.NewDecoder(rResp.Body).Decode(&rPayload)
		rResp.Body.Close()
		if rPayload.Report.Status == "error" {
			if !rPayload.Report.AuthRequired {
				t.Fatalf("expected ReportRecord.AuthRequired=true, got false (err=%q)", rPayload.Report.Error)
			}
			repDone = true
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !repDone {
		t.Fatalf("timed out waiting for auth-error report completion")
	}
}

func TestGUIAssistantHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_GUI_ASSISTANT_HELPER") != "1" {
		return
	}
	if os.Getenv("GO_WANT_GUI_ASSISTANT_MODE") == "auth_error" {
		fmt.Println(`{"type":"system","session_id":"gui-helper-auth"}`)
		fmt.Println(`{"type":"result","session_id":"gui-helper-auth","is_error":true,"result":"Invalid API key · Please run /login"}`)
		os.Exit(1)
	}
	fmt.Println(`{"type":"system","session_id":"gui-helper-sess"}`)
	fmt.Println(`{"type":"result","session_id":"gui-helper-sess","result":"GUI mock reply"}`)
	os.Exit(0)
}
