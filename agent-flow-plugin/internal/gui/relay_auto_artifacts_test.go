package gui

import (
	"bufio"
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
	"sync"
	"testing"
	"time"

	"modelreporter/agent-flow/internal/assistant"
	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/installer"
)

func TestParseRelayArtifactPlan(t *testing.T) {
	fenced := "经过只读分析，本轮交付物如下：\n```json\n{\"summary\":\"识别到 2 个设计文档\",\"artifacts\":[{\"path\":\"/tmp/prd.md\",\"note\":\"需求文档\"},{\"path\":\"docs/arch.md\",\"note\":\"架构说明\"}]}\n```\n"
	plan, err := parseRelayArtifactPlan(fenced)
	if err != nil {
		t.Fatalf("parseRelayArtifactPlan fenced failed: %v", err)
	}
	if plan.Summary != "识别到 2 个设计文档" || len(plan.Artifacts) != 2 {
		t.Fatalf("unexpected plan: %+v", plan)
	}

	rawObj := `分析完成：{"summary":"无独立交付产物","artifacts":[]}`
	plan2, err := parseRelayArtifactPlan(rawObj)
	if err != nil {
		t.Fatalf("parseRelayArtifactPlan raw object failed: %v", err)
	}
	if len(plan2.Artifacts) != 0 || plan2.Summary != "无独立交付产物" {
		t.Fatalf("unexpected plan2: %+v", plan2)
	}

	arrOnly := `[{"path":"/tmp/spec.pdf","note":"验收文档"}]`
	plan3, err := parseRelayArtifactPlan(arrOnly)
	if err != nil {
		t.Fatalf("parseRelayArtifactPlan array failed: %v", err)
	}
	if len(plan3.Artifacts) != 1 || plan3.Artifacts[0].Path != "/tmp/spec.pdf" {
		t.Fatalf("unexpected plan3: %+v", plan3)
	}

	if _, err := parseRelayArtifactPlan("plain text without json"); err == nil {
		t.Fatalf("expected error for non-JSON output")
	}
}

func TestIsSensitiveOrForbiddenArtifactPath(t *testing.T) {
	homeDir := "/Users/alice/.model-reporter"
	blocked := []string{
		"/repo/.env",
		"/repo/.env.production",
		"/Users/alice/.ssh/id_rsa",
		"/repo/certs/server.pem",
		"/repo/secrets/private.key",
		"/repo/.git/config",
		"/repo/node_modules/pkg/index.js",
		"/Users/alice/.model-reporter/config.json",
		"/repo/credentials.json",
	}
	for _, p := range blocked {
		if !isSensitiveOrForbiddenArtifactPath(p, homeDir) {
			t.Errorf("expected path %q to be blocked", p)
		}
	}

	allowed := []string{
		"/repo/.env.example",
		"/repo/docs/PRD.md",
		"/repo/design/checkout-flow.png",
		"/repo/api/openapi.yaml",
		"/repo/migrations/001_init.sql",
	}
	for _, p := range allowed {
		if isSensitiveOrForbiddenArtifactPath(p, homeDir) {
			t.Errorf("expected path %q to be allowed", p)
		}
	}
}

func TestResolveAndValidateRelayArtifactPath(t *testing.T) {
	ws := t.TempDir()
	homeDir := t.TempDir()

	prdPath := filepath.Join(ws, "docs", "PRD.md")
	if err := os.MkdirAll(filepath.Dir(prdPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(prdPath, []byte("# PRD content\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	envPath := filepath.Join(ws, ".env")
	if err := os.WriteFile(envPath, []byte("SECRET=123\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Relative path resolves against workspace
	abs, rel, reason := resolveAndValidateRelayArtifactPath("docs/PRD.md", ws, nil, homeDir)
	if reason != "" || abs != prdPath || rel != "docs/PRD.md" {
		t.Fatalf("unexpected resolve result: abs=%q rel=%q reason=%q", abs, rel, reason)
	}

	// Sensitive .env is rejected
	if _, _, r := resolveAndValidateRelayArtifactPath(envPath, ws, nil, homeDir); r == "" {
		t.Fatalf("expected .env to be rejected")
	}

	// Missing file is rejected
	if _, _, r := resolveAndValidateRelayArtifactPath(filepath.Join(ws, "missing.md"), ws, nil, homeDir); r == "" {
		t.Fatalf("expected missing file to be rejected")
	}
}

func TestAssistantConfigPartialUpdatePreservesRelayAutoArtifacts(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	_, ts := newTestServer(t, homeDir, userHome, nil)

	// 1. Save daily report schedule first
	resp1 := doLocalRequest(t, ts, http.MethodPut, "/api/local/assistant/config", map[string]any{
		"default_engine": "claude-code",
		"auto_sync_mcp":  true,
		"daily_report": map[string]any{
			"enabled":       true,
			"time":          "18:30",
			"workdays_only": true,
		},
	})
	resp1.Body.Close()
	if resp1.StatusCode != http.StatusOK {
		t.Fatalf("initial config PUT status=%d", resp1.StatusCode)
	}

	// 2. Partial update for relay auto-artifact preference must NOT wipe daily_report or auto_sync_mcp
	resp2 := doLocalRequest(t, ts, http.MethodPut, "/api/local/assistant/config", map[string]any{
		"relay_auto_analyze_artifacts": true,
		"relay_auto_analyze_engine":    "codex",
	})
	var out2 struct {
		OK     bool                        `json:"ok"`
		Config assistant.AssistantSettings `json:"config"`
	}
	if err := json.NewDecoder(resp2.Body).Decode(&out2); err != nil {
		t.Fatal(err)
	}
	resp2.Body.Close()
	if !out2.OK || !out2.Config.RelayAutoAnalyzeArtifacts || out2.Config.RelayAutoAnalyzeEngine != assistant.EngineCodex {
		t.Fatalf("relay auto-artifact prefs not persisted: %+v", out2.Config)
	}
	if !out2.Config.DailyReport.Enabled || out2.Config.DailyReport.Time != "18:30" || !out2.Config.AutoSyncMCP {
		t.Fatalf("partial update clobbered existing fields: %+v", out2.Config)
	}

	// 3. Updating daily report without sending relay fields must preserve relay_auto_analyze_artifacts
	resp3 := doLocalRequest(t, ts, http.MethodPut, "/api/local/assistant/config", map[string]any{
		"daily_report": map[string]any{
			"enabled": false,
			"time":    "19:00",
		},
	})
	var out3 struct {
		OK     bool                        `json:"ok"`
		Config assistant.AssistantSettings `json:"config"`
	}
	if err := json.NewDecoder(resp3.Body).Decode(&out3); err != nil {
		t.Fatal(err)
	}
	resp3.Body.Close()
	if !out3.Config.RelayAutoAnalyzeArtifacts || out3.Config.RelayAutoAnalyzeEngine != assistant.EngineCodex {
		t.Fatalf("schedule update clobbered relay prefs: %+v", out3.Config)
	}
}

func TestRelayAutoArtifactsEngineNotInstalled(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	_ = config.Save(homeDir, config.Config{
		ServerURL: "http://127.0.0.1:18787",
		APIKey:    "mr_pat_test_relay_auto",
	})

	srv, ts := newTestServer(t, homeDir, userHome, nil)
	srv.assistant.detectEngines = func(string, []installer.DoctorItem, assistant.MCPConfig) []assistant.EngineInfo {
		return []assistant.EngineInfo{
			{ID: assistant.EngineClaude, Name: "Claude Code", Command: "claude", Available: false},
		}
	}

	resp := doLocalRequest(t, ts, http.MethodPost, "/api/local/remote/shares/auto-artifacts", map[string]any{
		"share_id": "shr_test_1",
		"engine":   "claude-code",
	})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 when engine unavailable, got %d", resp.StatusCode)
	}
	var payload map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if payload["code"] != "engine_not_installed" {
		t.Fatalf("expected code=engine_not_installed, got %+v", payload)
	}
}

type sseReceivedEvent struct {
	Event string
	Data  map[string]any
}

func subscribeTestSSE(t *testing.T, ts *httptest.Server) (<-chan sseReceivedEvent, func()) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/api/local/events", nil)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	req.Header.Set("X-Local-Token", "test-local-token-abc123")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	ch := make(chan sseReceivedEvent, 32)
	ready := make(chan struct{}, 1)
	go func() {
		defer close(ch)
		defer resp.Body.Close()
		scanner := bufio.NewScanner(resp.Body)
		var curEvent string
		signaled := false
		for scanner.Scan() {
			line := scanner.Text()
			if !signaled && strings.HasPrefix(line, ":") {
				signaled = true
				ready <- struct{}{}
				continue
			}
			if strings.HasPrefix(line, "event:") {
				curEvent = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			} else if strings.HasPrefix(line, "data:") {
				raw := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
				var data map[string]any
				_ = json.Unmarshal([]byte(raw), &data)
				ch <- sseReceivedEvent{Event: curEvent, Data: data}
				curEvent = ""
			}
		}
	}()
	// Wait briefly for initial ": connected" comment so subscriber is registered before triggering job
	select {
	case <-ready:
	case <-time.After(2 * time.Second):
		cancel()
		t.Fatal("timed out waiting for SSE connected event")
	}
	return ch, cancel
}

func TestRelayAutoArtifactsEndToEndUpload(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	wsDir := t.TempDir()

	prdFile := filepath.Join(wsDir, "docs", "handoff-prd.md")
	specFile := filepath.Join(wsDir, "api-spec.yaml")
	dupFile := filepath.Join(wsDir, "already.md")
	envFile := filepath.Join(wsDir, ".env")
	if err := os.MkdirAll(filepath.Dir(prdFile), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(prdFile, []byte("# Handoff PRD\nDetails here.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(specFile, []byte("openapi: 3.0.0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dupFile, []byte("already uploaded\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(envFile, []byte("API_SECRET=xyz\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	type uploadedRecord struct {
		FileName string
		Stage    string
		Note     string
		Body     string
	}
	var upMu sync.Mutex
	var uploads []uploadedRecord

	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/api/v1/sessions/"):
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"session": map[string]any{
					"session_id":     "sess-relay-1",
					"workspace_path": wsDir,
				},
				"events": []map[string]any{
					{
						"prompt":           "整理登录改版 PRD 和 OpenAPI 接口定义",
						"response_summary": "已生成 docs/handoff-prd.md 和 api-spec.yaml",
					},
				},
				"files_touched": []map[string]any{
					{"path": "docs/handoff-prd.md", "touch_count": 1},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/shares/shr_auto_1/artifacts":
			bodyBytes, _ := io.ReadAll(r.Body)
			q := r.URL.Query()
			upMu.Lock()
			uploads = append(uploads, uploadedRecord{
				FileName: q.Get("filename"),
				Stage:    q.Get("stage"),
				Note:     q.Get("note"),
				Body:     string(bodyBytes),
			})
			artIdx := len(uploads)
			upMu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"artifact": map[string]any{
					"id":       fmt.Sprintf("art_%d", artIdx),
					"filename": q.Get("filename"),
				},
				"mcp_prompt": `请调用 get_shared_session(share_id="shr_auto_1")`,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer remoteSrv.Close()

	_ = config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_pat_test_auto_upload",
	})

	srv, ts := newTestServer(t, homeDir, userHome, nil)
	srv.assistant.detectEngines = func(string, []installer.DoctorItem, assistant.MCPConfig) []assistant.EngineInfo {
		return []assistant.EngineInfo{
			{
				ID:            assistant.EngineClaude,
				Name:          "Claude Code",
				Command:       "claude",
				BinaryPath:    "/usr/local/bin/claude",
				Available:     true,
				HookInstalled: true,
			},
		}
	}

	planPayload, _ := json.Marshal(relayArtifactPlan{
		Summary: "已识别 PRD 与接口规范 2 份本轮交付文档",
		Artifacts: []relayArtifactPlanItem{
			{Path: prdFile, Note: "登录改版需求文档"},
			{Path: "api-spec.yaml", Note: "接口规范定义"},
			{Path: dupFile, Note: "重复文件应跳过"},
			{Path: envFile, Note: "敏感文件应拦截"},
		},
	})

	srv.assistant.runner.ExecFactory = func(ctx context.Context, binary string, args ...string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=TestGUIRelayAutoArtifactsHelperProcess")
		cmd.Env = append(
			os.Environ(),
			"GO_WANT_RELAY_AUTO_HELPER=1",
			"RELAY_HELPER_JSON="+string(planPayload),
		)
		return cmd
	}

	sseCh, cancelSSE := subscribeTestSSE(t, ts)
	defer cancelSSE()

	resp := doLocalRequest(t, ts, http.MethodPost, "/api/local/remote/shares/auto-artifacts", map[string]any{
		"share_id":               "shr_auto_1",
		"session_id":             "sess-relay-1",
		"session_ids":            []string{"sess-relay-1"},
		"workspace_path":         wsDir,
		"stage":                  "product",
		"title":                  "登录改版需求移交",
		"handoff_note":           "请研发按 PRD 和接口规范开始实现",
		"engine":                 "claude-code",
		"already_uploaded_paths": []string{dupFile},
	})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted, got %d", resp.StatusCode)
	}

	var doneData map[string]any
	deadline := time.After(8 * time.Second)
	for doneData == nil {
		select {
		case ev := <-sseCh:
			if ev.Event == "relay_artifacts_done" {
				doneData = ev.Data
			}
		case <-deadline:
			t.Fatal("timed out waiting for relay_artifacts_done SSE event")
		}
	}

	if doneData["status"] != "done" {
		t.Fatalf("expected status=done, got %+v", doneData)
	}
	if int(doneData["uploaded_count"].(float64)) != 2 {
		t.Fatalf("expected uploaded_count=2, got %+v", doneData)
	}

	upMu.Lock()
	defer upMu.Unlock()
	if len(uploads) != 2 {
		t.Fatalf("expected 2 remote uploads, got %d: %+v", len(uploads), uploads)
	}
	if uploads[0].FileName != "handoff-prd.md" || uploads[0].Stage != "product" || uploads[0].Note != "登录改版需求文档" {
		t.Fatalf("unexpected upload[0]: %+v", uploads[0])
	}
	if uploads[1].FileName != "api-spec.yaml" || uploads[1].Note != "接口规范定义" {
		t.Fatalf("unexpected upload[1]: %+v", uploads[1])
	}
}

func TestRelayAutoArtifactsAuthErrorBroadcast(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	wsDir := t.TempDir()

	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer remoteSrv.Close()

	_ = config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_pat_test_auth_err",
	})

	srv, ts := newTestServer(t, homeDir, userHome, nil)
	srv.assistant.detectEngines = func(string, []installer.DoctorItem, assistant.MCPConfig) []assistant.EngineInfo {
		return []assistant.EngineInfo{
			{
				ID:            assistant.EngineClaude,
				Name:          "Claude Code",
				Command:       "claude",
				BinaryPath:    "/usr/local/bin/claude",
				Available:     true,
				HookInstalled: true,
			},
		}
	}
	srv.assistant.runner.ExecFactory = func(ctx context.Context, binary string, args ...string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=TestGUIRelayAutoArtifactsHelperProcess")
		cmd.Env = append(
			os.Environ(),
			"GO_WANT_RELAY_AUTO_HELPER=1",
			"RELAY_HELPER_AUTH_ERROR=1",
		)
		return cmd
	}

	sseCh, cancelSSE := subscribeTestSSE(t, ts)
	defer cancelSSE()

	resp := doLocalRequest(t, ts, http.MethodPost, "/api/local/remote/shares/auto-artifacts", map[string]any{
		"share_id":       "shr_auth_1",
		"workspace_path": wsDir,
		"engine":         "claude-code",
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted, got %d", resp.StatusCode)
	}

	var doneData map[string]any
	deadline := time.After(8 * time.Second)
	for doneData == nil {
		select {
		case ev := <-sseCh:
			if ev.Event == "relay_artifacts_done" {
				doneData = ev.Data
			}
		case <-deadline:
			t.Fatal("timed out waiting for relay_artifacts_done SSE event")
		}
	}
	if doneData["status"] != "error" || doneData["auth_required"] != true {
		t.Fatalf("expected status=error & auth_required=true, got %+v", doneData)
	}
}

func TestRelayAnalyzeArtifactsPreviewNotInstalled(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	_ = config.Save(homeDir, config.Config{
		ServerURL: "http://127.0.0.1:18787",
		APIKey:    "mr_pat_test_preview_unavail",
	})

	srv, ts := newTestServer(t, homeDir, userHome, nil)
	srv.assistant.detectEngines = func(string, []installer.DoctorItem, assistant.MCPConfig) []assistant.EngineInfo {
		return []assistant.EngineInfo{
			{ID: assistant.EngineClaude, Name: "Claude Code", Command: "claude", Available: false},
		}
	}

	resp := doLocalRequest(t, ts, http.MethodPost, "/api/local/relay/analyze-artifacts", map[string]any{
		"engine": "claude-code",
		"mode":   "relay",
	})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 when engine unavailable, got %d", resp.StatusCode)
	}
	var payload map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if payload["code"] != "engine_not_installed" {
		t.Fatalf("expected code=engine_not_installed, got %+v", payload)
	}
}

func TestRelayAnalyzeArtifactsPreviewSuccessNoUpload(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	wsDir := t.TempDir()

	prdFile := filepath.Join(wsDir, "docs", "prd.md")
	envFile := filepath.Join(wsDir, ".env")
	if err := os.MkdirAll(filepath.Dir(prdFile), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(prdFile, []byte("# Preview PRD\nValidated content.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(envFile, []byte("SECRET_TOKEN=nope\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var upMu sync.Mutex
	var uploadPaths []string
	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/artifacts") {
			upMu.Lock()
			uploadPaths = append(uploadPaths, r.URL.Path)
			upMu.Unlock()
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		if r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/api/v1/sessions/") {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"session": map[string]any{
					"session_id":     "sess-preview-1",
					"workspace_path": wsDir,
				},
				"events": []map[string]any{
					{
						"prompt":           "输出 docs/prd.md 需求文档",
						"response_summary": "已完成 docs/prd.md",
					},
				},
			})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer remoteSrv.Close()

	_ = config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_pat_test_preview_ok",
	})

	srv, ts := newTestServer(t, homeDir, userHome, nil)
	srv.assistant.detectEngines = func(string, []installer.DoctorItem, assistant.MCPConfig) []assistant.EngineInfo {
		return []assistant.EngineInfo{
			{
				ID:            assistant.EngineClaude,
				Name:          "Claude Code",
				Command:       "claude",
				BinaryPath:    "/usr/local/bin/claude",
				Available:     true,
				HookInstalled: true,
			},
		}
	}

	planPayload, _ := json.Marshal(relayArtifactPlan{
		Summary: "已识别需求文档 1 份",
		Artifacts: []relayArtifactPlanItem{
			{Path: "docs/prd.md", Note: "本轮产品需求文档"},
			{Path: envFile, Note: "敏感文件应拦截"},
		},
	})

	srv.assistant.runner.ExecFactory = func(ctx context.Context, binary string, args ...string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=TestGUIRelayAutoArtifactsHelperProcess")
		cmd.Env = append(
			os.Environ(),
			"GO_WANT_RELAY_AUTO_HELPER=1",
			"RELAY_HELPER_JSON="+string(planPayload),
		)
		return cmd
	}

	sseCh, cancelSSE := subscribeTestSSE(t, ts)
	defer cancelSSE()

	resp := doLocalRequest(t, ts, http.MethodPost, "/api/local/relay/analyze-artifacts", map[string]any{
		"session_id":     "sess-preview-1",
		"session_ids":    []string{"sess-preview-1"},
		"workspace_path": wsDir,
		"stage":          "product",
		"title":          "需求交接测试",
		"handoff_note":   "请确认 PRD 交付产物",
		"mode":           "relay",
		"engine":         "claude-code",
	})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted, got %d", resp.StatusCode)
	}

	var doneData map[string]any
	deadline := time.After(8 * time.Second)
	for doneData == nil {
		select {
		case ev := <-sseCh:
			if ev.Event == "relay_analyze_done" {
				doneData = ev.Data
			}
		case <-deadline:
			t.Fatal("timed out waiting for relay_analyze_done SSE event")
		}
	}

	if doneData["status"] != "done" {
		t.Fatalf("expected status=done, got %+v", doneData)
	}
	rawRecs, _ := doneData["recommended"].([]any)
	if len(rawRecs) != 1 {
		t.Fatalf("expected 1 recommended artifact (with .env filtered out), got %d: %+v", len(rawRecs), doneData)
	}
	rec0, _ := rawRecs[0].(map[string]any)
	if filepath.ToSlash(fmt.Sprint(rec0["rel_path"])) != "docs/prd.md" {
		t.Fatalf("expected rel_path=docs/prd.md, got %+v", rec0)
	}
	if rec0["note"] != "本轮产品需求文档" || rec0["ai_recommended"] != true {
		t.Fatalf("unexpected recommended artifact metadata: %+v", rec0)
	}

	upMu.Lock()
	defer upMu.Unlock()
	if len(uploadPaths) != 0 {
		t.Fatalf("expected ZERO remote upload calls during preview analyze, got %+v", uploadPaths)
	}
}

func TestRelayAnalyzeArtifactsPreviewAuthError(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	wsDir := t.TempDir()

	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer remoteSrv.Close()

	_ = config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_pat_test_preview_auth_err",
	})

	srv, ts := newTestServer(t, homeDir, userHome, nil)
	srv.assistant.detectEngines = func(string, []installer.DoctorItem, assistant.MCPConfig) []assistant.EngineInfo {
		return []assistant.EngineInfo{
			{
				ID:            assistant.EngineClaude,
				Name:          "Claude Code",
				Command:       "claude",
				BinaryPath:    "/usr/local/bin/claude",
				Available:     true,
				HookInstalled: true,
			},
		}
	}
	srv.assistant.runner.ExecFactory = func(ctx context.Context, binary string, args ...string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=TestGUIRelayAutoArtifactsHelperProcess")
		cmd.Env = append(
			os.Environ(),
			"GO_WANT_RELAY_AUTO_HELPER=1",
			"RELAY_HELPER_AUTH_ERROR=1",
		)
		return cmd
	}

	sseCh, cancelSSE := subscribeTestSSE(t, ts)
	defer cancelSSE()

	resp := doLocalRequest(t, ts, http.MethodPost, "/api/local/relay/analyze-artifacts", map[string]any{
		"workspace_path": wsDir,
		"engine":         "claude-code",
		"mode":           "relay",
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted, got %d", resp.StatusCode)
	}

	var doneData map[string]any
	deadline := time.After(8 * time.Second)
	for doneData == nil {
		select {
		case ev := <-sseCh:
			if ev.Event == "relay_analyze_done" {
				doneData = ev.Data
			}
		case <-deadline:
			t.Fatal("timed out waiting for relay_analyze_done SSE event")
		}
	}
	if doneData["status"] != "error" || doneData["auth_required"] != true {
		t.Fatalf("expected status=error & auth_required=true, got %+v", doneData)
	}
}

func TestRelayAnalyzeArtifactsPreviewAbort(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	wsDir := t.TempDir()

	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer remoteSrv.Close()

	_ = config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_pat_test_preview_abort",
	})

	srv, ts := newTestServer(t, homeDir, userHome, nil)
	srv.assistant.detectEngines = func(string, []installer.DoctorItem, assistant.MCPConfig) []assistant.EngineInfo {
		return []assistant.EngineInfo{
			{
				ID:            assistant.EngineClaude,
				Name:          "Claude Code",
				Command:       "claude",
				BinaryPath:    "/usr/local/bin/claude",
				Available:     true,
				HookInstalled: true,
			},
		}
	}
	srv.assistant.runner.ExecFactory = func(ctx context.Context, binary string, args ...string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=TestGUIRelayAutoArtifactsHelperProcess")
		cmd.Env = append(
			os.Environ(),
			"GO_WANT_RELAY_AUTO_HELPER=1",
			"RELAY_HELPER_SLEEP=1",
		)
		return cmd
	}

	sseCh, cancelSSE := subscribeTestSSE(t, ts)
	defer cancelSSE()

	resp := doLocalRequest(t, ts, http.MethodPost, "/api/local/relay/analyze-artifacts", map[string]any{
		"workspace_path": wsDir,
		"engine":         "claude-code",
		"mode":           "relay",
	})
	var startBody map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&startBody); err != nil {
		resp.Body.Close()
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted, got %d (%+v)", resp.StatusCode, startBody)
	}
	jobID, _ := startBody["job_id"].(string)
	if jobID == "" {
		t.Fatalf("expected non-empty job_id, got %+v", startBody)
	}

	// Wait until the helper process starts emitting tool activity in the analyzing phase.
	analyzingSeen := false
	startDeadline := time.After(4 * time.Second)
	for !analyzingSeen {
		select {
		case ev := <-sseCh:
			if ev.Event == "relay_analyze_progress" && ev.Data["job_id"] == jobID {
				if _, hasTools := ev.Data["tool_calls"]; hasTools {
					analyzingSeen = true
				}
			}
		case <-startDeadline:
			t.Fatal("timed out waiting for helper tool progress before abort")
		}
	}

	abortResp := doLocalRequest(t, ts, http.MethodPost, "/api/local/relay/analyze-artifacts/abort", map[string]any{
		"job_id": jobID,
	})
	var abortBody map[string]any
	if err := json.NewDecoder(abortResp.Body).Decode(&abortBody); err != nil {
		abortResp.Body.Close()
		t.Fatal(err)
	}
	abortResp.Body.Close()
	if abortResp.StatusCode != http.StatusOK || abortBody["aborted"] != true {
		t.Fatalf("expected 200 with aborted=true, got %d %+v", abortResp.StatusCode, abortBody)
	}

	var doneData map[string]any
	doneDeadline := time.After(5 * time.Second)
	for doneData == nil {
		select {
		case ev := <-sseCh:
			if ev.Event == "relay_analyze_done" && ev.Data["job_id"] == jobID {
				doneData = ev.Data
			}
		case <-doneDeadline:
			t.Fatal("timed out waiting for relay_analyze_done aborted SSE event")
		}
	}
	if doneData["status"] != "aborted" {
		t.Fatalf("expected status=aborted, got %+v", doneData)
	}
}

func TestGUIRelayAutoArtifactsHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_RELAY_AUTO_HELPER") != "1" {
		return
	}
	if os.Getenv("RELAY_HELPER_SLEEP") == "1" {
		if os.Getenv("RELAY_HELPER_GRANDCHILD") == "1" {
			time.Sleep(30 * time.Second)
			os.Exit(0)
		}
		child := exec.Command(os.Args[0], "-test.run=TestGUIRelayAutoArtifactsHelperProcess")
		child.Env = append(
			os.Environ(),
			"GO_WANT_RELAY_AUTO_HELPER=1",
			"RELAY_HELPER_SLEEP=1",
			"RELAY_HELPER_GRANDCHILD=1",
		)
		child.Stdout = os.Stdout
		child.Stderr = os.Stderr
		_ = child.Start()

		fmt.Println(`{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Read","input":{}}]}}`)
		time.Sleep(30 * time.Second)
		os.Exit(0)
	}
	if os.Getenv("RELAY_HELPER_AUTH_ERROR") == "1" {
		fmt.Fprintln(os.Stderr, "Error: Not logged in. Please run /login or claude auth login.")
		os.Exit(1)
	}
	rawJSON := os.Getenv("RELAY_HELPER_JSON")
	text := "已完成只读产物分析：\n```json\n" + rawJSON + "\n```"
	ev, _ := json.Marshal(map[string]any{
		"type":   "result",
		"result": text,
	})
	fmt.Println(string(ev))
	os.Exit(0)
}
