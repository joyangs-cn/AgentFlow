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

	"modelreporter/agent-reporter/internal/config"
	"modelreporter/agent-reporter/internal/model"
	"modelreporter/agent-reporter/internal/queue"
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
	if code := run([]string{"version"}, bytes.NewReader(nil), &out, &errBuf, deps); code != 0 || !strings.Contains(out.String(), "agent-reporter") {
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
	code = run([]string{"install", "--targets", "claude-code,antigravity", "--binary", "/usr/local/bin/agent-reporter"}, bytes.NewReader(nil), &out, &errBuf, deps)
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
