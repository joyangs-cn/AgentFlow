package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/model"
	"modelreporter/agent-flow/internal/policy"
	"modelreporter/agent-flow/internal/queue"
)

func TestCLIInitInstallDoctorHookFlushUninstall(t *testing.T) {
	t.Setenv(config.EnvOrg, "")
	dataDir := t.TempDir()
	userHome := t.TempDir()
	var spawned atomic.Int32

	var uploadedCount atomic.Int32
	var mu sync.Mutex
	var uploadedEvents []model.Event
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req model.BatchRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		uploadedEvents = append(uploadedEvents, req.Events...)
		mu.Unlock()
		uploadedCount.Add(int32(len(req.Events)))
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	deps := appDeps{
		homeDir:  dataDir,
		userHome: userHome,
		now:      func() time.Time { return time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC) },
		spawnFlush: func(string) error {
			spawned.Add(1)
			return nil
		},
	}

	var out, errBuf bytes.Buffer

	// 1. version
	if code := run([]string{"version"}, bytes.NewReader(nil), &out, &errBuf, deps); code != 0 || !strings.Contains(out.String(), "agent-flow") {
		t.Fatalf("version failed: code=%d out=%q err=%q", code, out.String(), errBuf.String())
	}

	// 2. init
	out.Reset()
	errBuf.Reset()
	code := run([]string{
		"init",
		"--server", srv.URL,
		"--token", "tok-123",
		"--org", "geekcloud",
		"--employee-id", "e-1",
		"--employee-name", "Alice",
		"--email", "alice@corp.test",
		"--department", "AI",
	}, bytes.NewReader(nil), &out, &errBuf, deps)
	if code != 0 || !strings.Contains(out.String(), "org=geekcloud") {
		t.Fatalf("init failed: code=%d out=%q err=%q", code, out.String(), errBuf.String())
	}

	// 3. install + doctor + uninstall
	out.Reset()
	code = run([]string{"install", "--targets", "claude-code,antigravity", "--binary", "/usr/local/bin/agent-flow"}, bytes.NewReader(nil), &out, &errBuf, deps)
	if code != 0 {
		t.Fatalf("install failed: %s", errBuf.String())
	}

	out.Reset()
	code = run([]string{"doctor", "--targets", "claude-code,antigravity"}, bytes.NewReader(nil), &out, &errBuf, deps)
	if code != 0 || !strings.Contains(out.String(), "org=geekcloud") || !strings.Contains(out.String(), "hook[claude-code]: OK") || !strings.Contains(out.String(), "hook[antigravity]: OK") {
		t.Fatalf("doctor unexpected: code=%d out=%q", code, out.String())
	}

	// 4. hook (Antigravity Stop -> {"decision":"allow"}, fast & enqueues + spawns flush)
	out.Reset()
	ws := filepath.Join(t.TempDir(), "demo-repo")
	start := time.Now()
	code = run([]string{"hook", "--agent", "antigravity", "--event", "Stop"}, strings.NewReader(`{"conversationId":"c-1","workspacePaths":["`+ws+`"]}`), &out, &errBuf, deps)
	elapsed := time.Since(start)
	if code != 0 || strings.TrimSpace(out.String()) != `{"decision":"allow"}` {
		t.Fatalf("hook antigravity stop unexpected: code=%d out=%q", code, out.String())
	}
	if spawned.Load() != 1 {
		t.Fatalf("expected spawnFlush called once, got %d", spawned.Load())
	}
	if elapsed > 200*time.Millisecond {
		t.Fatalf("hook took too long: %v", elapsed)
	}

	q, _ := queue.New(dataDir)
	if cnt, _ := q.Count(); cnt != 1 {
		t.Fatalf("queue count=%d, want 1", cnt)
	}

	// 5. flush --once
	out.Reset()
	code = run([]string{"flush", "--once"}, bytes.NewReader(nil), &out, &errBuf, deps)
	if code != 0 || uploadedCount.Load() != 1 {
		t.Fatalf("flush failed: code=%d uploaded=%d out=%q err=%q", code, uploadedCount.Load(), out.String(), errBuf.String())
	}
	mu.Lock()
	if len(uploadedEvents) != 1 || uploadedEvents[0].OrgSlug != "geekcloud" || uploadedEvents[0].Employee.Org != "geekcloud" {
		mu.Unlock()
		t.Fatalf("expected org_slug and employee.org to be geekcloud, got %+v", uploadedEvents)
	}
	mu.Unlock()

	// 6. env override MODEL_REPORTER_ORG during hook
	t.Setenv(config.EnvOrg, "starfleet")
	out.Reset()
	code = run([]string{"hook", "--agent", "claude-code", "--event", "UserPromptSubmit"}, strings.NewReader(`{"session_id":"s-env","prompt":"hello","cwd":"`+ws+`"}`), &out, &errBuf, deps)
	if code != 0 || strings.TrimSpace(out.String()) != `{}` {
		t.Fatalf("hook claude-code unexpected: code=%d out=%q", code, out.String())
	}
	out.Reset()
	code = run([]string{"flush", "--once"}, bytes.NewReader(nil), &out, &errBuf, deps)
	if code != 0 || uploadedCount.Load() != 2 {
		t.Fatalf("second flush failed: code=%d uploaded=%d out=%q err=%q", code, uploadedCount.Load(), out.String(), errBuf.String())
	}
	mu.Lock()
	if len(uploadedEvents) != 2 || uploadedEvents[1].OrgSlug != "starfleet" || uploadedEvents[1].Employee.Org != "starfleet" {
		mu.Unlock()
		t.Fatalf("expected env-overridden org starfleet, got %+v", uploadedEvents)
	}
	mu.Unlock()

	// 7. uninstall
	out.Reset()
	code = run([]string{"uninstall", "--targets", "claude-code,antigravity"}, bytes.NewReader(nil), &out, &errBuf, deps)
	if code != 0 {
		t.Fatalf("uninstall failed: %s", errBuf.String())
	}
}

func TestCLILoginAndAutoBackfillSync(t *testing.T) {
	dataDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)

	// Seed a recent Claude Code transcript in temp userHome
	claudeFile := filepath.Join(userHome, ".claude", "projects", "demo", "s1.jsonl")
	if err := os.MkdirAll(filepath.Dir(claudeFile), 0o755); err != nil {
		t.Fatal(err)
	}
	tx := strings.Join([]string{
		`{"type":"user","sessionId":"s1","cwd":"/tmp/demo","timestamp":"2026-11-29T10:00:00Z","message":{"content":"Build login command"}}`,
		`{"type":"assistant","timestamp":"2026-11-29T10:01:00Z","message":{"model":"claude-sonnet-4-20250514","usage":{"input_tokens":50,"output_tokens":20},"content":[{"type":"text","text":"Done"}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(claudeFile, []byte(tx), 0o644); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var authHeaders []string
	var uploaded []model.Event

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/auth/cli/start":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"request_id":       "req-cli-1",
				"poll_secret":      "sec-cli-1",
				"user_code":        "MR-2026",
				"authorize_url":    "https://agent-reporter.modelpk.cn/?cli_auth=req-cli-1&code=MR-2026",
				"expires_in":       600,
				"poll_interval_ms": 10,
			})
		case "/api/auth/cli/poll":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": "approved",
				"config": map[string]any{
					"server_url":      "",
					"api_key":         "mr_pat_cli_sync_key",
					"org":             "geekcloud",
					"enterprise_name": "极客云科技",
					"employee": map[string]any{
						"id":         "emp-001",
						"name":       "张伟",
						"email":      "zhangwei@geekcloud.cn",
						"department": "平台架构组",
					},
				},
			})
		case "/api/v1/events/batch":
			var req model.BatchRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			mu.Lock()
			authHeaders = append(authHeaders, r.Header.Get("Authorization"))
			uploaded = append(uploaded, req.Events...)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"accepted": len(req.Events), "deduplicated": 0})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	var openedURL string
	deps := appDeps{
		homeDir:  dataDir,
		userHome: userHome,
		now:      func() time.Time { return now },
		openBrowser: func(u string) error {
			openedURL = u
			return nil
		},
	}

	var out, errBuf bytes.Buffer
	code := run([]string{"login", "--server", srv.URL, "--install"}, bytes.NewReader(nil), &out, &errBuf, deps)
	if code != 0 {
		t.Fatalf("login failed: code=%d out=%q err=%q", code, out.String(), errBuf.String())
	}
	if !strings.Contains(openedURL, "cli_auth=req-cli-1") {
		t.Fatalf("expected browser opened with cli_auth URL, got %q", openedURL)
	}

	cfg, err := config.LoadFrom(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.APIKey != "mr_pat_cli_sync_key" || cfg.Org != "geekcloud" || cfg.InitialSyncAt == "" {
		t.Fatalf("unexpected saved config after login: %+v", cfg)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(uploaded) != 1 || uploaded[0].OrgSlug != "geekcloud" || authHeaders[0] != "Bearer mr_pat_cli_sync_key" {
		t.Fatalf("expected 1 backfilled event uploaded with mr_pat_, got len=%d headers=%v events=%+v",
			len(uploaded), authHeaders, uploaded)
	}
}

func TestCLIHookPolicyGovernanceAndSelectiveSync(t *testing.T) {
	dataDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)

	pol, err := policy.EnsureFrontendInitialized(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	pol.UploadMode = policy.ModeAsk
	pol.CustomRedactTerms = []string{"corp-secret-codename"}
	deniedDir := filepath.Join(userHome, "private-repo")
	allowedDir := filepath.Join(userHome, "public-repo")
	policy.UpsertProjectRule(&pol, policy.ProjectRule{
		Path:     deniedDir,
		Decision: policy.DecisionDeny,
	})
	policy.UpsertProjectRule(&pol, policy.ProjectRule{
		Path:     allowedDir,
		Decision: policy.DecisionAllow,
	})
	if err := policy.Save(dataDir, pol); err != nil {
		t.Fatal(err)
	}

	var uploaded []model.Event
	var mu sync.Mutex
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/events/batch" {
			var req model.BatchRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			uploaded = append(uploaded, req.Events...)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"accepted": len(req.Events)})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()
	if err := config.Save(dataDir, config.Config{ServerURL: srv.URL, APIKey: "mr_pat_cli_gov"}); err != nil {
		t.Fatal(err)
	}

	var notified []string
	var spawned atomic.Int32
	deps := appDeps{
		homeDir:  dataDir,
		userHome: userHome,
		now:      func() time.Time { return now },
		spawnFlush: func(string) error {
			spawned.Add(1)
			return nil
		},
		notifyConsent: func(_ string, sessionKey, _, _ string) error {
			notified = append(notified, sessionKey)
			return nil
		},
	}

	var out, errBuf bytes.Buffer
	// 1. Unknown project in ModeAsk -> holds pending & calls notifyConsent, queue remains 0
	askDir := filepath.Join(userHome, "unknown-repo")
	code := run([]string{"hook", "--agent", "claude-code", "--event", "UserPromptSubmit"},
		strings.NewReader(`{"session_id":"s-ask","prompt":"Analyze corp-secret-codename","cwd":"`+askDir+`"}`),
		&out, &errBuf, deps)
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("hook ask unexpected: code=%d out=%q", code, out.String())
	}
	if len(notified) != 1 || notified[0] != "claude-code:s-ask" {
		t.Fatalf("expected notifyConsent for claude-code:s-ask, got %v", notified)
	}
	q, _ := queue.New(dataDir)
	if cnt, _ := q.Count(); cnt != 0 {
		t.Fatalf("expected queue=0 when held pending, got %d", cnt)
	}

	// 2. Denied project -> skipped fast without pending or queue
	out.Reset()
	code = run([]string{"hook", "--agent", "claude-code", "--event", "UserPromptSubmit"},
		strings.NewReader(`{"session_id":"s-deny","prompt":"secret","cwd":"`+deniedDir+`"}`),
		&out, &errBuf, deps)
	if code != 0 {
		t.Fatalf("hook deny failed: code=%d", code)
	}
	if cnt, _ := q.Count(); cnt != 0 {
		t.Fatalf("expected queue=0 for denied project, got %d", cnt)
	}

	// 3. Allowed project -> enqueues with custom term redacted
	out.Reset()
	code = run([]string{"hook", "--agent", "claude-code", "--event", "UserPromptSubmit"},
		strings.NewReader(`{"session_id":"s-allow","prompt":"Check corp-secret-codename now","cwd":"`+allowedDir+`"}`),
		&out, &errBuf, deps)
	if code != 0 || spawned.Load() != 1 {
		t.Fatalf("hook allow unexpected: code=%d spawned=%d", code, spawned.Load())
	}
	items, _ := q.List()
	if len(items) != 1 || strings.Contains(items[0].Event.Prompt, "corp-secret-codename") || !strings.Contains(items[0].Event.Prompt, "[REDACTED]") {
		t.Fatalf("expected custom redacted queued event, got %+v", items)
	}
	_ = q.Remove([]string{items[0].Path})

	// 4. Sync --list --json & selective --sessions
	for _, s := range []string{"hist-1", "hist-2"} {
		txPath := filepath.Join(userHome, ".claude", "projects", "demo", s+".jsonl")
		if err := os.MkdirAll(filepath.Dir(txPath), 0o755); err != nil {
			t.Fatal(err)
		}
		tx := strings.Join([]string{
			`{"type":"user","sessionId":"` + s + `","cwd":"` + allowedDir + `","timestamp":"2026-12-03T10:00:00Z","message":{"content":"Task ` + s + `"}}`,
			`{"type":"assistant","timestamp":"2026-12-03T10:01:00Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":10,"output_tokens":5},"content":[{"type":"text","text":"OK"}]}}`,
		}, "\n") + "\n"
		if err := os.WriteFile(txPath, []byte(tx), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	out.Reset()
	code = run([]string{"sync", "--since", "2026-12-01", "--until", "2026-12-04", "--list", "--json"}, bytes.NewReader(nil), &out, &errBuf, deps)
	if code != 0 {
		t.Fatalf("sync --list --json failed: code=%d err=%s", code, errBuf.String())
	}
	var scanOut struct {
		Total int `json:"total"`
	}
	if err := json.Unmarshal(out.Bytes(), &scanOut); err != nil || scanOut.Total != 2 {
		t.Fatalf("unexpected sync --list output: err=%v out=%s", err, out.String())
	}

	out.Reset()
	code = run([]string{"sync", "--sessions", "claude-code:hist-1", "--json"}, bytes.NewReader(nil), &out, &errBuf, deps)
	if code != 0 {
		t.Fatalf("sync --sessions failed: code=%d err=%s", code, errBuf.String())
	}
	mu.Lock()
	defer mu.Unlock()
	if len(uploaded) != 1 || uploaded[0].SessionID != "hist-1" {
		t.Fatalf("expected ONLY claude-code:hist-1 uploaded, got %+v", uploaded)
	}
}

func TestCLIHelpAndLangFlagBilingual(t *testing.T) {
	deps := appDeps{
		homeDir:  t.TempDir(),
		userHome: t.TempDir(),
	}

	var out, errBuf bytes.Buffer
	if code := run([]string{"--lang", "en", "help"}, bytes.NewReader(nil), &out, &errBuf, deps); code != 0 || !strings.Contains(out.String(), "Usage: agent-flow") {
		t.Fatalf("expected English usage with --lang en help, code=%d out=%q err=%q", code, out.String(), errBuf.String())
	}

	out.Reset()
	errBuf.Reset()
	if code := run([]string{"help", "--lang=zh-CN"}, bytes.NewReader(nil), &out, &errBuf, deps); code != 0 || !strings.Contains(out.String(), "用法: agent-flow") {
		t.Fatalf("expected Chinese usage with help --lang=zh-CN, code=%d out=%q err=%q", code, out.String(), errBuf.String())
	}

	out.Reset()
	errBuf.Reset()
	if code := run([]string{"doctor", "--lang", "en", "--targets", "claude-code"}, bytes.NewReader(nil), &out, &errBuf, deps); code != 0 || !strings.Contains(out.String(), "config file not found") {
		t.Fatalf("expected English doctor output with post-subcommand --lang en, code=%d out=%q err=%q", code, out.String(), errBuf.String())
	}

	out.Reset()
	errBuf.Reset()
	if code := run([]string{"--lang", "fr", "help"}, bytes.NewReader(nil), &out, &errBuf, deps); code == 0 {
		t.Fatalf("expected non-zero exit for invalid --lang fr, out=%q err=%q", out.String(), errBuf.String())
	}
}

func TestCLIMCPSubcommand(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	for _, key := range []string{
		"CLAUDE_CONFIG_DIR",
		"CODEX_HOME",
		"ANTIGRAVITY_CONFIG_DIR",
		"GEMINI_CONFIG_DIR",
		"CURSOR_CONFIG_DIR",
		"WORKBUDDY_CONFIG_DIR",
		"CODEBUDDY_CONFIG_DIR",
	} {
		t.Setenv(key, "")
	}

	homeDir := t.TempDir()
	userHome := t.TempDir()
	for _, dir := range []string{
		filepath.Join(userHome, ".claude", "projects"),
		filepath.Join(userHome, ".codex", "sessions"),
	} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	if err := config.Save(homeDir, config.Config{
		ServerURL: "https://flow.example.com",
		APIKey:    "mr_pat_cli_123",
	}); err != nil {
		t.Fatal(err)
	}

	deps := appDeps{
		homeDir:  homeDir,
		userHome: userHome,
	}

	var out, errBuf bytes.Buffer
	if code := run([]string{"mcp", "status"}, bytes.NewReader(nil), &out, &errBuf, deps); code != 0 {
		t.Fatalf("mcp status failed: code=%d err=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "mcp[claude-code]: not_installed") || strings.Contains(out.String(), "mr_pat_cli_123") {
		t.Fatalf("unexpected mcp status output:\n%s", out.String())
	}

	// Default install selects detected tools without failing on absent targets.
	out.Reset()
	errBuf.Reset()
	if code := run([]string{"mcp", "install"}, bytes.NewReader(nil), &out, &errBuf, deps); code != 0 {
		t.Fatalf("mcp install failed: code=%d out=%s err=%s", code, out.String(), errBuf.String())
	}
	if !strings.Contains(out.String(), "[installed] claude-code") || !strings.Contains(out.String(), "[installed] codex") {
		t.Fatalf("unexpected mcp install output:\n%s", out.String())
	}
	claudeBytes, err := os.ReadFile(filepath.Join(userHome, ".claude.json"))
	if err != nil || !strings.Contains(string(claudeBytes), "Bearer mr_pat_cli_123") {
		t.Fatalf("unexpected ~/.claude.json after CLI install: err=%v body=%s", err, string(claudeBytes))
	}

	out.Reset()
	errBuf.Reset()
	if code := run([]string{"mcp", "status", "--json"}, bytes.NewReader(nil), &out, &errBuf, deps); code != 0 {
		t.Fatalf("mcp status --json failed: code=%d err=%s", code, errBuf.String())
	}
	if strings.Contains(out.String(), "mr_pat_cli_123") {
		t.Fatalf("mcp status --json leaked token!\n%s", out.String())
	}
	var statusPayload struct {
		OK       bool   `json:"ok"`
		Endpoint string `json:"endpoint"`
		HasToken bool   `json:"has_token"`
	}
	if err := json.Unmarshal(out.Bytes(), &statusPayload); err != nil || !statusPayload.OK || !statusPayload.HasToken || statusPayload.Endpoint != "https://flow.example.com/mcp" {
		t.Fatalf("unexpected mcp status --json payload: err=%v out=%s", err, out.String())
	}

	out.Reset()
	errBuf.Reset()
	if code := run([]string{"mcp", "uninstall", "--targets", "claude-code,codex"}, bytes.NewReader(nil), &out, &errBuf, deps); code != 0 {
		t.Fatalf("mcp uninstall failed: code=%d err=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "[uninstalled] claude-code") || !strings.Contains(out.String(), "[uninstalled] codex") {
		t.Fatalf("unexpected mcp uninstall output:\n%s", out.String())
	}
}
