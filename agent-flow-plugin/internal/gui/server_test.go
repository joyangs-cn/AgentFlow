package gui

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"modelreporter/agent-flow/internal/assistant"
	"modelreporter/agent-flow/internal/authcli"
	"modelreporter/agent-flow/internal/autostart"
	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/i18n"
	"modelreporter/agent-flow/internal/installer"
	"modelreporter/agent-flow/internal/model"
	"modelreporter/agent-flow/internal/policy"
	"modelreporter/agent-flow/internal/queue"
	"modelreporter/agent-flow/internal/state"
	syncer "modelreporter/agent-flow/internal/sync"
	"modelreporter/agent-flow/internal/tray"
	"modelreporter/agent-flow/internal/updater"
)

type mockTray struct {
	mu      sync.Mutex
	states  []tray.State
	popups  []string
	windows []string
}

func (m *mockTray) Run(ctx context.Context) error {
	<-ctx.Done()
	return nil
}

func (m *mockTray) UpdateState(st tray.State) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.states = append(m.states, st)
}

func (m *mockTray) PopupConsent(sessionKey, title, projectPath string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.popups = append(m.popups, sessionKey)
}

func (m *mockTray) OpenAppWindow(u string, width, height int, floating bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.windows = append(m.windows, u)
	return nil
}

func newTestServer(t *testing.T, homeDir, userHome string, tr tray.Controller) (*Server, *httptest.Server) {
	t.Helper()
	srv, err := NewServer(Options{
		HomeDir:              homeDir,
		UserHome:             userHome,
		Token:                "test-local-token-abc123",
		Tray:                 tr,
		SkipPersistGUIConfig: true,
		Now:                  func() time.Time { return time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC) },
	})
	if err != nil {
		t.Fatalf("NewServer failed: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return srv, ts
}

func TestSecurityAuthAndOriginEnforcement(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	srv, ts := newTestServer(t, homeDir, userHome, nil)

	// 1. Static HTML served cleanly
	resp, err := http.Get(ts.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET / status=%d, want 200", resp.StatusCode)
	}

	// 2. Unauthenticated API call rejected
	resp, err = http.Get(ts.URL + "/api/local/status")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET /api/local/status=%d, want 401", resp.StatusCode)
	}

	// 3. ?token= sets HttpOnly cookie and authorizes subsequent calls
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/?token="+srv.Token(), nil)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	cookies := resp.Cookies()
	resp.Body.Close()
	var localCookie *http.Cookie
	for _, c := range cookies {
		if c.Name == localCookieName {
			localCookie = c
		}
	}
	if localCookie == nil || !localCookie.HttpOnly || localCookie.Value != srv.Token() {
		t.Fatalf("expected HttpOnly %s cookie, got %+v", localCookieName, cookies)
	}

	req2, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/local/status", nil)
	req2.AddCookie(localCookie)
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("cookie-authed GET /api/local/status=%d, want 200", resp2.StatusCode)
	}

	// 4. Non-loopback Origin rejected
	req3, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/local/status", nil)
	req3.Header.Set("X-Local-Token", srv.Token())
	req3.Header.Set("Origin", "https://evil.example")
	resp3, err := http.DefaultClient.Do(req3)
	if err != nil {
		t.Fatal(err)
	}
	resp3.Body.Close()
	if resp3.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-origin request status=%d, want 403", resp3.StatusCode)
	}

	// 5. Non-loopback Host rejected
	req4 := httptest.NewRequest(http.MethodGet, "http://evil.example/api/local/status", nil)
	req4.Host = "evil.example:8080"
	req4.Header.Set("X-Local-Token", srv.Token())
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req4)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("non-loopback Host status=%d, want 403", rec.Code)
	}
}

func TestPolicyPendingSSEAndResolveFlow(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	tr := &mockTray{}

	var mu sync.Mutex
	var uploaded []model.Event
	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/auth/me":
			_ = json.NewEncoder(w).Encode(map[string]any{"authenticated": true, "user": map[string]any{"id": 1, "username": "alice"}})
		case "/api/v1/events/batch":
			var req model.BatchRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			uploaded = append(uploaded, req.Events...)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"accepted": len(req.Events)})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer remoteSrv.Close()

	_ = config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_pat_test_key",
		Org:       "geekcloud",
		Employee:  model.Employee{ID: "emp-1", Name: "Alice"},
	})

	_, _ = policy.EnsureFrontendInitialized(homeDir)
	srv, ts := newTestServer(t, homeDir, userHome, tr)

	// Stage a pending event
	ws := filepath.Join(userHome, "projects", "secret-app")
	ev := model.Event{
		EventUID:  "evt-pend-1",
		AgentType: model.AgentClaude,
		HookEvent: model.EventTurnComplete,
		SessionID: "sess-pend-1",
		Timestamp: "2026-12-04T09:50:00Z",
		Project:   model.Project{Key: "secret-app", Name: "secret-app", WorkspacePath: ws},
		Prompt:    "Refactor API auth",
	}
	ps, shouldPrompt, err := policy.StagePendingEvent(homeDir, ev, time.Now().UTC())
	if err != nil || !shouldPrompt {
		t.Fatalf("StagePendingEvent failed: ps=%+v shouldPrompt=%v err=%v", ps, shouldPrompt, err)
	}

	// Subscribe to SSE
	sseCtx, cancelSSE := context.WithCancel(context.Background())
	defer cancelSSE()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/api/local/events?token="+srv.Token(), nil)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatal(err)
	}
	defer sseResp.Body.Close()

	eventsCh := make(chan string, 16)
	go func() {
		scanner := bufio.NewScanner(sseResp.Body)
		for scanner.Scan() {
			line := scanner.Text()
			if line == ": connected" {
				eventsCh <- "connected"
			} else if strings.HasPrefix(line, "event: ") {
				eventsCh <- strings.TrimPrefix(line, "event: ")
			}
		}
	}()

	// Trigger notify/consent
	notifyBody, _ := json.Marshal(map[string]string{
		"session_key":  ps.SessionKey,
		"title":        ps.Title,
		"project_path": ws,
	})
	nReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/local/notify/consent", bytes.NewReader(notifyBody))
	nReq.Header.Set("X-Local-Token", srv.Token())
	nResp, err := http.DefaultClient.Do(nReq)
	if err != nil || nResp.StatusCode != http.StatusOK {
		t.Fatalf("notify/consent failed: err=%v resp=%v", err, nResp)
	}
	nResp.Body.Close()

	// Verify SSE consent_requested arrives
	gotConsentReq := false
	deadline := time.After(2 * time.Second)
	for !gotConsentReq {
		select {
		case evName := <-eventsCh:
			if evName == "consent_requested" {
				gotConsentReq = true
			}
		case <-deadline:
			t.Fatal("timed out waiting for SSE consent_requested")
		}
	}

	// Resolve pending session with project allow
	resolveBody, _ := json.Marshal(map[string]any{
		"session_key":      ps.SessionKey,
		"allow_session":    true,
		"project_decision": "allow",
	})
	rReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/local/pending/resolve", bytes.NewReader(resolveBody))
	rReq.Header.Set("X-Local-Token", srv.Token())
	rResp, err := http.DefaultClient.Do(rReq)
	if err != nil || rResp.StatusCode != http.StatusOK {
		t.Fatalf("pending/resolve failed: err=%v resp=%v", err, rResp)
	}
	rResp.Body.Close()

	// Verify consent_resolved SSE + remote batch upload + project rule created
	gotResolved := false
	deadline2 := time.After(2 * time.Second)
	for !gotResolved {
		select {
		case evName := <-eventsCh:
			if evName == "consent_resolved" {
				gotResolved = true
			}
		case <-deadline2:
			t.Fatal("timed out waiting for SSE consent_resolved")
		}
	}

	// Wait briefly for background queue flush goroutine
	flushDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(flushDeadline) {
		mu.Lock()
		n := len(uploaded)
		mu.Unlock()
		if n == 1 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	mu.Lock()
	if len(uploaded) != 1 || uploaded[0].SessionID != "sess-pend-1" {
		mu.Unlock()
		t.Fatalf("expected background flush to upload 1 event, got %+v", uploaded)
	}
	mu.Unlock()

	pol, _ := policy.LoadFrom(homeDir)
	rule, ok := policy.MatchProjectRule(pol, ws, "secret-app")
	if !ok || rule.Decision != policy.DecisionAllow {
		t.Fatalf("expected project allow rule created, got ok=%v rule=%+v", ok, rule)
	}

	tr.mu.Lock()
	popupCount := len(tr.popups)
	tr.mu.Unlock()
	if popupCount == 0 {
		t.Fatalf("expected tray.PopupConsent to be invoked")
	}
}

func TestSelectiveScanPreviewRunAndRemoteDeletePolicy(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()

	// Seed 2 local Claude sessions
	for _, s := range []struct {
		id     string
		prompt string
	}{
		{"sess-local-1", "Build token=secret123456789012345 feature"},
		{"sess-local-2", "Unselected private session"},
	} {
		p := filepath.Join(userHome, ".claude", "projects", "demo", s.id+".jsonl")
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		tx := strings.Join([]string{
			`{"type":"user","sessionId":"` + s.id + `","cwd":"/tmp/demo","timestamp":"2026-12-04T08:00:00Z","message":{"content":"` + s.prompt + `"}}`,
			`{"type":"assistant","timestamp":"2026-12-04T08:01:00Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":10,"output_tokens":5},"content":[{"type":"text","text":"Done"}]}}`,
		}, "\n") + "\n"
		if err := os.WriteFile(p, []byte(tx), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	var mu sync.Mutex
	var uploaded []model.Event
	var deletedPaths []string
	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/events/batch":
			var req model.BatchRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			uploaded = append(uploaded, req.Events...)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"accepted": len(req.Events)})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/sess-local-1":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"session": map[string]any{
					"session_id":  "sess-local-1",
					"agent_type":  "claude-code",
					"agents_used": []string{"claude-code"},
				},
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/sessions/sess-local-1":
			mu.Lock()
			deletedPaths = append(deletedPaths, r.URL.Path)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":             true,
				"session_id":     "sess-local-1",
				"deleted_events": 1,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer remoteSrv.Close()

	_ = config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_pat_test_key",
		Org:       "geekcloud",
		Employee:  model.Employee{ID: "emp-1", Name: "Alice"},
	})

	srv, ts := newTestServer(t, homeDir, userHome, nil)

	// 1. Scan local sessions
	scanReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/local/sync/scan", strings.NewReader(`{"days":7}`))
	scanReq.Header.Set("X-Local-Token", srv.Token())
	scanResp, err := http.DefaultClient.Do(scanReq)
	if err != nil {
		t.Fatal(err)
	}
	var scanOut struct {
		Total    int `json:"total"`
		Sessions []struct {
			SessionKey string `json:"session_key"`
		} `json:"sessions"`
	}
	_ = json.NewDecoder(scanResp.Body).Decode(&scanOut)
	scanResp.Body.Close()
	if scanOut.Total != 2 {
		t.Fatalf("scan total=%d, want 2", scanOut.Total)
	}

	// 2. Redact preview with custom term
	redReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/local/redact/preview", strings.NewReader(`{"text":"secret corp-internal-host","custom_terms":["corp-internal-host"]}`))
	redReq.Header.Set("X-Local-Token", srv.Token())
	redResp, err := http.DefaultClient.Do(redReq)
	if err != nil {
		t.Fatal(err)
	}
	var redOut struct {
		RedactedText string `json:"redacted_text"`
	}
	_ = json.NewDecoder(redResp.Body).Decode(&redOut)
	redResp.Body.Close()
	if strings.Contains(redOut.RedactedText, "corp-internal-host") || !strings.Contains(redOut.RedactedText, "[REDACTED]") {
		t.Fatalf("unexpected redaction output: %q", redOut.RedactedText)
	}

	// 3. Selective sync ONLY sess-local-1
	runReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/local/sync/run", strings.NewReader(`{"session_keys":["claude-code:sess-local-1"],"flush":true}`))
	runReq.Header.Set("X-Local-Token", srv.Token())
	runResp, err := http.DefaultClient.Do(runReq)
	if err != nil {
		t.Fatal(err)
	}
	runResp.Body.Close()
	if runResp.StatusCode != http.StatusOK {
		t.Fatalf("sync/run status=%d, want 200", runResp.StatusCode)
	}

	mu.Lock()
	if len(uploaded) != 1 || uploaded[0].SessionID != "sess-local-1" {
		mu.Unlock()
		t.Fatalf("expected only sess-local-1 uploaded, got %+v", uploaded)
	}
	mu.Unlock()

	// 4. Delete remote session and verify DeletedRemote policy mark
	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/local/remote/sessions?session_id=sess-local-1", nil)
	delReq.Header.Set("X-Local-Token", srv.Token())
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatal(err)
	}
	delResp.Body.Close()
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE remote/sessions status=%d, want 200", delResp.StatusCode)
	}

	pol, _ := policy.LoadFrom(homeDir)
	sd, ok := pol.SessionDecisions["claude-code:sess-local-1"]
	if !ok || !sd.DeletedRemote || sd.Decision != policy.DecisionDeny {
		t.Fatalf("expected DeletedRemote=true and DecisionDeny after remote delete, got ok=%v sd=%+v", ok, sd)
	}

	// Hook evaluation must now deny re-upload of deleted remote session
	act := policy.EvaluateHook(pol, &model.Event{AgentType: model.AgentClaude, SessionID: "sess-local-1"}, time.Now().UTC())
	if act != policy.ActionDeny {
		t.Fatalf("expected EvaluateHook=ActionDeny for deleted remote session, got %s", act)
	}
}

func TestNotifyHookConsentFastAndFallback(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()

	// Case 1: GUI daemon is NOT running -> spawns fallback prompt-session
	origSpawn := spawnPromptSession
	defer func() { spawnPromptSession = origSpawn }()

	var spawnedKeys []string
	spawnPromptSession = func(_ string, key string) error {
		spawnedKeys = append(spawnedKeys, key)
		return nil
	}

	if err := NotifyHookConsent(homeDir, "claude-code:s-fallback", "Title", "/tmp/proj"); err != nil {
		t.Fatalf("NotifyHookConsent fallback error: %v", err)
	}
	if len(spawnedKeys) != 1 || spawnedKeys[0] != "claude-code:s-fallback" {
		t.Fatalf("expected fallback spawn for claude-code:s-fallback, got %v", spawnedKeys)
	}

	// Case 2: GUI daemon IS running -> HTTP notify succeeds without fallback
	spawnedKeys = nil
	tr := &mockTray{}
	srv, err := NewServer(Options{
		HomeDir:  homeDir,
		UserHome: userHome,
		Tray:     tr,
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := srv.Start(ctx); err != nil {
		t.Fatal(err)
	}

	start := time.Now()
	if err := NotifyHookConsent(homeDir, "codex:s-live", "Live Session", "/tmp/live"); err != nil {
		t.Fatalf("NotifyHookConsent live error: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 200*time.Millisecond {
		t.Fatalf("NotifyHookConsent took too long: %v", elapsed)
	}
	if len(spawnedKeys) != 0 {
		t.Fatalf("did not expect fallback spawn when GUI running, got %v", spawnedKeys)
	}

	// Case 3: RunPromptSession resolves pending session, enqueues, and flushes to configured server
	var flushedEvents atomic.Int32
	mockRemote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/events/batch" {
			var req model.BatchRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			flushedEvents.Add(int32(len(req.Events)))
			_ = json.NewEncoder(w).Encode(map[string]any{"accepted": len(req.Events)})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer mockRemote.Close()
	if err := config.Save(homeDir, config.Config{ServerURL: mockRemote.URL, APIKey: "mr_pat_dlg"}); err != nil {
		t.Fatal(err)
	}

	ps, _, err := policy.StagePendingEvent(homeDir, model.Event{
		EventUID:  "evt-dlg-1",
		AgentType: model.AgentCodex,
		HookEvent: model.EventTurnComplete,
		SessionID: "s-dlg-1",
		Timestamp: "2026-12-04T10:00:00Z",
		Project:   model.Project{Key: "proj", Name: "proj", WorkspacePath: "/tmp/proj"},
		Prompt:    "Test dialog",
	}, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}

	origRunner := promptRunner
	defer func() { promptRunner = origRunner }()
	promptRunner = func(_ context.Context, _ policy.PendingSession, _ policy.Policy) (dialogChoice, error) {
		return choiceAllowProject, nil
	}

	if err := RunPromptSession(context.Background(), homeDir, ps.SessionKey); err != nil {
		t.Fatalf("RunPromptSession failed: %v", err)
	}
	if flushedEvents.Load() != 1 {
		t.Fatalf("expected 1 flushed event after RunPromptSession allow, got %d", flushedEvents.Load())
	}
	q, _ := queue.New(homeDir)
	if cnt, _ := q.Count(); cnt != 0 {
		t.Fatalf("expected queue empty after flush, got %d", cnt)
	}
}

func TestPingStatusCacheStringDeptAuthErrorAndIngestKey(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()

	var authMeCalls atomic.Int32
	var healthCalls atomic.Int32
	var failAuth atomic.Bool

	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/auth/me":
			authMeCalls.Add(1)
			if failAuth.Load() {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"authenticated":  false,
					"login_required": true,
					"user":           nil,
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"authenticated":  true,
				"login_required": true,
				"auth_method":    "pat",
				"user": map[string]any{
					"id":            7,
					"username":      "zhangwei",
					"display_name":  "张伟",
					"role":          "employee",
					"enterprise_id": "ent-1",
					"department_id": "dept-14903ac123ba",
				},
			})
		case "/api/health":
			healthCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":  "ok",
				"version": "0.1.0",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer remoteSrv.Close()

	if err := config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_pat_valid_user_key",
		Org:       "geekcloud",
		Employee:  model.Employee{ID: "emp-1", Name: "张伟"},
	}); err != nil {
		t.Fatal(err)
	}

	srv, ts := newTestServer(t, homeDir, userHome, nil)

	// 1. /api/local/ping auth & response
	unauthResp, err := http.Get(ts.URL + "/api/local/ping")
	if err != nil {
		t.Fatal(err)
	}
	unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated /api/local/ping=%d, want 401", unauthResp.StatusCode)
	}

	pingReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/local/ping", nil)
	pingReq.Header.Set("X-Local-Token", srv.Token())
	pingResp, err := http.DefaultClient.Do(pingReq)
	if err != nil {
		t.Fatal(err)
	}
	var pingOut struct {
		OK  bool `json:"ok"`
		PID int  `json:"pid"`
	}
	_ = json.NewDecoder(pingResp.Body).Decode(&pingOut)
	pingResp.Body.Close()
	if pingResp.StatusCode != http.StatusOK || !pingOut.OK || pingOut.PID <= 0 {
		t.Fatalf("unexpected ping response: status=%d body=%+v", pingResp.StatusCode, pingOut)
	}
	if !isLocalDaemonAlive(ts.URL, srv.Token()) {
		t.Fatal("expected isLocalDaemonAlive to return true via /api/local/ping")
	}

	// 2. /api/local/status parses string department_id and caches for 30s
	getStatus := func(query string) map[string]any {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/local/status"+query, nil)
		req.Header.Set("X-Local-Token", srv.Token())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status HTTP=%d", resp.StatusCode)
		}
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return out
	}

	st1 := getStatus("")
	if connected, _ := st1["connected"].(bool); !connected {
		t.Fatalf("expected connected=true, got %+v", st1)
	}
	if authErr, _ := st1["auth_error"].(string); authErr != "" {
		t.Fatalf("expected empty auth_error, got %q", authErr)
	}
	authMe, _ := st1["auth_me"].(map[string]any)
	userObj, _ := authMe["user"].(map[string]any)
	if deptID, _ := userObj["department_id"].(string); deptID != "dept-14903ac123ba" {
		t.Fatalf("expected string department_id 'dept-14903ac123ba', got %#v", userObj["department_id"])
	}
	if authMeCalls.Load() != 1 {
		t.Fatalf("expected 1 remote auth/me call, got %d", authMeCalls.Load())
	}

	// Second call within TTL must hit cache
	_ = getStatus("")
	if authMeCalls.Load() != 1 {
		t.Fatalf("expected cached status to avoid extra auth/me call, got %d", authMeCalls.Load())
	}

	// ?refresh=1 must bypass cache
	failAuth.Store(true)
	stRefreshed := getStatus("?refresh=1")
	if authMeCalls.Load() != 2 {
		t.Fatalf("expected ?refresh=1 to call remote auth/me again, got %d", authMeCalls.Load())
	}
	if connected, _ := stRefreshed["connected"].(bool); connected {
		t.Fatalf("expected connected=false when auth fails, got %+v", stRefreshed)
	}
	if authErr, _ := stRefreshed["auth_error"].(string); authErr == "" {
		t.Fatalf("expected non-empty auth_error when auth fails, got %+v", stRefreshed)
	}

	// 3. mr_ing_ ingest key falls back to /api/health
	if err := config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_ing_enterprise_key_123",
		Org:       "geekcloud",
		Employee:  model.Employee{ID: "emp-1", Name: "张伟"},
	}); err != nil {
		t.Fatal(err)
	}
	stIng := getStatus("?refresh=1")
	if connected, _ := stIng["connected"].(bool); !connected {
		t.Fatalf("expected mr_ing_ key with ok health to be connected=true, got %+v", stIng)
	}
	if authErr, _ := stIng["auth_error"].(string); authErr != "" {
		t.Fatalf("expected empty auth_error for healthy mr_ing_ key, got %q", authErr)
	}
	if healthCalls.Load() != 1 {
		t.Fatalf("expected /api/health called once for mr_ing_ fallback, got %d", healthCalls.Load())
	}
}

func TestPendingDismissWindowOpenLatestPromptAndHookBinarySync(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	tr := &mockTray{}
	srv, ts := newTestServer(t, homeDir, userHome, tr)

	// 1. Stage two prompts on the same session and verify LatestPrompt propagation in /api/local/pending/detail
	ws := filepath.Join(userHome, "proj-latest")
	_, _, err := policy.StagePendingEvent(homeDir, model.Event{
		EventUID:  "evt-lp-1",
		AgentType: model.AgentClaude,
		HookEvent: model.EventPromptSubmit,
		SessionID: "sess-lp-1",
		Timestamp: "2026-12-04T10:00:00Z",
		Project:   model.Project{Key: "proj-latest", Name: "proj-latest", WorkspacePath: ws},
		Prompt:    "First prompt text",
	}, time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	ps2, shouldPrompt, err := policy.StagePendingEvent(homeDir, model.Event{
		EventUID:  "evt-lp-2",
		AgentType: model.AgentClaude,
		HookEvent: model.EventPromptSubmit,
		SessionID: "sess-lp-1",
		Timestamp: "2026-12-04T10:01:00Z",
		Project:   model.Project{Key: "proj-latest", Name: "proj-latest", WorkspacePath: ws},
		Prompt:    "Second latest prompt text",
	}, time.Date(2026, 12, 4, 10, 1, 0, 0, time.UTC))
	if err != nil || !shouldPrompt {
		t.Fatalf("StagePendingEvent #2 failed: shouldPrompt=%v err=%v", shouldPrompt, err)
	}

	detReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/local/pending/detail?session_key="+ps2.SessionKey, nil)
	detReq.Header.Set("X-Local-Token", srv.Token())
	detResp, err := http.DefaultClient.Do(detReq)
	if err != nil {
		t.Fatal(err)
	}
	var detOut struct {
		Session policy.PendingSession `json:"session"`
	}
	_ = json.NewDecoder(detResp.Body).Decode(&detOut)
	detResp.Body.Close()
	if detOut.Session.FirstPrompt != "First prompt text" || detOut.Session.LatestPrompt != "Second latest prompt text" {
		t.Fatalf("unexpected pending detail prompts: %+v", detOut.Session)
	}

	// 2. Subscribe to SSE and verify /api/local/pending/dismiss & /api/local/window/open
	sseCtx, cancelSSE := context.WithCancel(context.Background())
	defer cancelSSE()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/api/local/events?token="+srv.Token(), nil)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatal(err)
	}
	defer sseResp.Body.Close()

	eventsCh := make(chan string, 16)
	go func() {
		scanner := bufio.NewScanner(sseResp.Body)
		for scanner.Scan() {
			line := scanner.Text()
			if line == ": connected" {
				eventsCh <- "connected"
			} else if strings.HasPrefix(line, "event: ") {
				eventsCh <- strings.TrimPrefix(line, "event: ")
			}
		}
	}()

	disReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/local/pending/dismiss", strings.NewReader(`{"session_key":"`+ps2.SessionKey+`"}`))
	disReq.Header.Set("X-Local-Token", srv.Token())
	disResp, err := http.DefaultClient.Do(disReq)
	if err != nil || disResp.StatusCode != http.StatusOK {
		t.Fatalf("pending/dismiss failed: err=%v resp=%v", err, disResp)
	}
	disResp.Body.Close()

	winReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/local/window/open", strings.NewReader(`{"tab":"overview"}`))
	winReq.Header.Set("X-Local-Token", srv.Token())
	winResp, err := http.DefaultClient.Do(winReq)
	if err != nil || winResp.StatusCode != http.StatusOK {
		t.Fatalf("window/open failed: err=%v resp=%v", err, winResp)
	}
	winResp.Body.Close()

	gotDismiss, gotOpen := false, false
	deadline := time.After(2 * time.Second)
	for !(gotDismiss && gotOpen) {
		select {
		case evName := <-eventsCh:
			if evName == "consent_dismissed" {
				gotDismiss = true
			}
			if evName == "open_window" {
				gotOpen = true
			}
		case <-deadline:
			t.Fatalf("timed out waiting for SSE events: gotDismiss=%v gotOpen=%v", gotDismiss, gotOpen)
		}
	}

	// Verify tray.OpenAppWindow was triggered asynchronously
	trDeadline := time.Now().Add(1 * time.Second)
	for time.Now().Before(trDeadline) {
		tr.mu.Lock()
		n := len(tr.windows)
		tr.mu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	tr.mu.Lock()
	winCount := len(tr.windows)
	tr.mu.Unlock()
	if winCount == 0 {
		t.Fatal("expected tray.OpenAppWindow to be called by /api/local/window/open")
	}
}

func TestAutoHealAppTranslocationHooksAndFirstRunInstall(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()

	// 1. Seed .claude/settings.json & .codex/hooks.json with an ephemeral AppTranslocation path
	translocatedBin := "/var/folders/j2/4_74698d3fz0s47bzdftysr80000gn/T/AppTranslocation/0FB7BE-4BB1-8D73-F84B7A7EA7AF/d/AgentFlow 2.app/Contents/MacOS/agent-flow"
	if _, err := installer.Install(installer.Options{
		BinaryPath: translocatedBin,
		HomeDir:    userHome,
		Targets:    []installer.Target{installer.TargetClaude, installer.TargetCodex},
	}); err != nil {
		t.Fatalf("seed translocated hooks failed: %v", err)
	}

	srv, _ := newTestServer(t, homeDir, userHome, nil)

	// doctorDTOs must flag AppTranslocation warning before healing
	dtosBefore := srv.doctorDTOs()
	warned := map[installer.Target]bool{}
	for _, d := range dtosBefore {
		if d.Warning != "" {
			warned[d.Target] = true
		}
	}
	if !warned[installer.TargetClaude] || !warned[installer.TargetCodex] {
		t.Fatalf("expected doctorDTOs to flag warning for translocated Claude and Codex hooks, got %+v", dtosBefore)
	}

	// 2. Run healAndSyncHooksWithSource -> stages stable binary & rewrites Claude + Codex hooks
	srcDir := t.TempDir()
	srcBin := filepath.Join(srcDir, "agent-flow")
	if err := os.WriteFile(srcBin, []byte("new-binary-v0.2.1"), 0o755); err != nil {
		t.Fatal(err)
	}
	healAndSyncHooksWithSource(userHome, homeDir, srcBin, false)

	wantStable := installer.StableBinaryPath(userHome, homeDir)
	gotBytes, err := os.ReadFile(wantStable)
	if err != nil || string(gotBytes) != "new-binary-v0.2.1" {
		t.Fatalf("expected stable binary at %s, got %q err=%v", wantStable, string(gotBytes), err)
	}

	dtosAfter := srv.doctorDTOs()
	for _, d := range dtosAfter {
		if d.Target == installer.TargetClaude || d.Target == installer.TargetCodex {
			if !d.Installed || d.Warning != "" {
				t.Fatalf("expected healed %s hook without warning, got %+v", d.Target, d)
			}
			paths := installer.ExtractBinaryPathsFromDetail(d.Detail)
			if len(paths) == 0 || filepath.Clean(paths[0]) != filepath.Clean(wantStable) {
				t.Fatalf("expected %s hook path rewritten to %s, got %v (detail=%q)", d.Target, wantStable, paths, d.Detail)
			}
		}
	}

	// 3. Empty userHome0 with autoInstallIfNone=false keeps 0 hooks installed (v0.2.2 guided onboarding)
	userHome0 := t.TempDir()
	mrHome0 := t.TempDir()
	healAndSyncHooksWithSource(userHome0, mrHome0, srcBin, false)
	items0, err := installer.Doctor(installer.Options{HomeDir: userHome0, Targets: installer.AllTargets()})
	if err != nil {
		t.Fatal(err)
	}
	for _, it := range items0 {
		if it.Installed {
			t.Fatalf("expected 0 auto-installed hooks when autoInstallIfNone=false, got %+v", it)
		}
	}

	// 4. userHome2 with only Claude and WorkBuddy AI (International) detected:
	// autoInstallIfNone=true auto-installs ONLY detected targets pointing to stable binary,
	// without creating orphan configs for undetected agents.
	userHome2 := t.TempDir()
	mrHome2 := t.TempDir()
	if err := os.MkdirAll(filepath.Join(userHome2, ".claude", "projects"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(userHome2, ".workbuddy-ai"), 0o755); err != nil {
		t.Fatal(err)
	}
	healAndSyncHooksWithSource(userHome2, mrHome2, srcBin, true)
	wantStable2 := installer.StableBinaryPath(userHome2, mrHome2)
	items2, err := installer.Doctor(installer.Options{HomeDir: userHome2, Targets: installer.AllTargets()})
	if err != nil {
		t.Fatal(err)
	}
	if len(items2) != 5 {
		t.Fatalf("expected 5 targets, got %d", len(items2))
	}
	for _, it := range items2 {
		wantInstalled := it.Target == installer.TargetClaude || it.Target == installer.TargetWorkBuddy
		if it.Installed != wantInstalled {
			t.Fatalf("target %s installed=%v, want %v (%+v)", it.Target, it.Installed, wantInstalled, it)
		}
		if wantInstalled {
			paths := installer.ExtractBinaryPathsFromDetail(it.Detail)
			if len(paths) == 0 || filepath.Clean(paths[0]) != filepath.Clean(wantStable2) {
				t.Fatalf("expected %s pointing to %s, got %v (%q)", it.Target, wantStable2, paths, it.Detail)
			}
			if it.Target == installer.TargetWorkBuddy && !strings.Contains(it.ConfigPath, ".workbuddy-ai") {
				t.Fatalf("expected WorkBuddy auto-installed into .workbuddy-ai, got %q", it.ConfigPath)
			}
		} else if _, statErr := os.Stat(it.ConfigPath); !os.IsNotExist(statErr) {
			t.Fatalf("expected no orphan config created for undetected %s at %s", it.Target, it.ConfigPath)
		}
	}
}

func TestPolicyOnboardingCompletedPersistence(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	srv, ts := newTestServer(t, homeDir, userHome, nil)

	putPolicy := func(payload string) policy.Policy {
		t.Helper()
		req, err := http.NewRequest(http.MethodPut, ts.URL+"/api/local/policy", strings.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-Local-Token", srv.Token())
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("PUT /api/local/policy status=%d, want 200", resp.StatusCode)
		}
		var out struct {
			OK     bool          `json:"ok"`
			Policy policy.Policy `json:"policy"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out.Policy
	}

	got1 := putPolicy(`{"upload_mode":"ask","onboarding_completed":true}`)
	if !got1.OnboardingCompleted {
		t.Fatalf("expected onboarding_completed=true in response, got %+v", got1)
	}

	// Reload from disk and verify onboarding_completed=true was persisted
	reloaded, err := policy.LoadFrom(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	if !reloaded.OnboardingCompleted {
		t.Fatalf("expected persisted policy onboarding_completed=true, got %+v", reloaded)
	}

	// Subsequent PUT omitting onboarding_completed must preserve true
	got2 := putPolicy(`{"upload_mode":"auto"}`)
	if !got2.OnboardingCompleted || got2.UploadMode != policy.ModeAuto {
		t.Fatalf("expected onboarding_completed=true preserved and upload_mode=auto, got %+v", got2)
	}
}

func TestRemoteSessionsAndScanForwardMineOnlyAndTzOffset(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()

	// Seed a session strictly yesterday in UTC+8 (2026-12-03 22:00+08:00) and one today (2026-12-04 08:00+08:00)
	for _, s := range []struct {
		id string
		ts string
	}{
		{"sess-today", "2026-12-04T00:00:00Z"},     // 08:00+08:00 on 2026-12-04
		{"sess-yesterday", "2026-12-03T14:00:00Z"}, // 22:00+08:00 on 2026-12-03
	} {
		p := filepath.Join(userHome, ".claude", "projects", "demo", s.id+".jsonl")
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		tx := strings.Join([]string{
			`{"type":"user","sessionId":"` + s.id + `","cwd":"/tmp/demo","timestamp":"` + s.ts + `","message":{"content":"hello ` + s.id + `"}}`,
			`{"type":"assistant","timestamp":"` + s.ts + `","message":{"model":"claude-sonnet-4","usage":{"input_tokens":10,"output_tokens":5},"content":[{"type":"text","text":"ok"}]}}`,
		}, "\n") + "\n"
		if err := os.WriteFile(p, []byte(tx), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	var gotMineOnly, gotTzOffset, gotTzOffsetMin, gotEmpID string
	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/sessions" {
			q := r.URL.Query()
			gotMineOnly = q.Get("mine_only")
			gotTzOffset = q.Get("tz_offset")
			gotTzOffsetMin = q.Get("tz_offset_min")
			gotEmpID = q.Get("employee_id")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"days":       1,
				"start_date": "2026-12-04",
				"end_date":   "2026-12-04",
				"total":      1,
				"viewer": map[string]any{
					"role":         "org_admin",
					"is_admin":     true,
					"employee_id":  "emp-admin",
					"display_name": "Admin",
				},
				"sessions": []map[string]any{
					{
						"session_id":     "rem-1",
						"employee_id":    "emp-admin",
						"employee_name":  "Admin",
						"employee_email": "admin@example.com",
						"is_mine":        true,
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
		APIKey:    "mr_pat_test_key",
		Org:       "geekcloud",
		Employee:  model.Employee{ID: "emp-admin", Name: "Admin"},
	})

	srv, ts := newTestServer(t, homeDir, userHome, nil)

	// 1. Verify /api/local/remote/sessions forwards mine_only, tz_offset, employee_id and decodes viewer/is_mine
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/local/remote/sessions?days=1&tz_offset=-480&mine_only=1&employee_id=emp-admin", nil)
	req.Header.Set("X-Local-Token", srv.Token())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/local/remote/sessions status=%d", resp.StatusCode)
	}
	var body struct {
		Viewer   map[string]any   `json:"viewer"`
		Sessions []map[string]any `json:"sessions"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if gotMineOnly != "1" || gotTzOffset != "-480" || gotTzOffsetMin != "-480" || gotEmpID != "emp-admin" {
		t.Fatalf("forwarded params mismatch: mine_only=%q tz_offset=%q tz_offset_min=%q employee_id=%q", gotMineOnly, gotTzOffset, gotTzOffsetMin, gotEmpID)
	}
	if body.Viewer == nil || body.Viewer["is_admin"] != true {
		t.Fatalf("expected viewer.is_admin=true, got %+v", body.Viewer)
	}
	if len(body.Sessions) != 1 || body.Sessions[0]["is_mine"] != true {
		t.Fatalf("expected 1 session with is_mine=true, got %+v", body.Sessions)
	}

	// 2. Verify /api/local/sync/scan with days=1 & tz_offset=-480 returns only today's session in local UTC+8
	scanReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/local/sync/scan", strings.NewReader(`{"days":1,"tz_offset":-480}`))
	scanReq.Header.Set("X-Local-Token", srv.Token())
	scanResp, err := http.DefaultClient.Do(scanReq)
	if err != nil {
		t.Fatal(err)
	}
	defer scanResp.Body.Close()
	if scanResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/local/sync/scan status=%d", scanResp.StatusCode)
	}
	var scanOut struct {
		StartDate string           `json:"start_date"`
		EndDate   string           `json:"end_date"`
		Sessions  []map[string]any `json:"sessions"`
	}
	if err := json.NewDecoder(scanResp.Body).Decode(&scanOut); err != nil {
		t.Fatal(err)
	}
	if scanOut.StartDate != "2026-12-04" || scanOut.EndDate != "2026-12-04" {
		t.Fatalf("expected today range 2026-12-04..2026-12-04, got %s..%s", scanOut.StartDate, scanOut.EndDate)
	}
	if len(scanOut.Sessions) != 1 || scanOut.Sessions[0]["session_id"] != "sess-today" {
		t.Fatalf("expected only sess-today, got %+v", scanOut.Sessions)
	}
}

func TestRemoteOverviewForwardsParams(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()

	var gotDays, gotStart, gotEnd, gotTz, gotMine string
	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/dashboard/overview" {
			q := r.URL.Query()
			gotDays = q.Get("days")
			gotStart = q.Get("start_date")
			gotEnd = q.Get("end_date")
			gotTz = q.Get("tz_offset")
			gotMine = q.Get("mine_only")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"summary": map[string]any{
					"total_tokens":       12345,
					"estimated_cost_usd": 0.42,
				},
				"viewer": map[string]any{
					"is_admin": true,
				},
			})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer remoteSrv.Close()

	_ = config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_pat_test_key",
		Org:       "geekcloud",
		Employee:  model.Employee{ID: "emp-1", Name: "Alice"},
	})

	srv, ts := newTestServer(t, homeDir, userHome, nil)

	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/local/remote/overview?days=7&start_date=2026-11-28&end_date=2026-12-04&tz_offset=-480&mine_only=1", nil)
	req.Header.Set("X-Local-Token", srv.Token())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/local/remote/overview status=%d, want 200", resp.StatusCode)
	}
	if gotDays != "7" || gotStart != "2026-11-28" || gotEnd != "2026-12-04" || gotTz != "-480" || gotMine != "1" {
		t.Fatalf("forwarded overview params mismatch: days=%q start=%q end=%q tz=%q mine=%q", gotDays, gotStart, gotEnd, gotTz, gotMine)
	}
	var out map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	summary, _ := out["summary"].(map[string]any)
	if summary == nil || summary["total_tokens"] != float64(12345) {
		t.Fatalf("unexpected overview payload: %+v", out)
	}
}

func TestEnrichShareMCPPrompt(t *testing.T) {
	t.Cleanup(i18n.WithLang(i18n.LangZH))
	basePrompt := "【AgentFlow MCP 调用配置】\n- MCP 地址（Streamable HTTP）：<AgentFlow 服务地址>/mcp\n- 认证请求头：Authorization: Bearer <你的个人 API Key (mr_pat_...)>\n\n请调用 AgentFlow MCP 工具 get_shared_session(share_id=\"shr_1\")\n下载：<AgentFlow 服务地址>/api/v1/shares/shr_1/artifacts/art_1/download"

	recipientOut := enrichShareMCPPrompt(basePrompt, "https://mr.example.com/", "mr_pat_recipient_123", true)
	if !strings.Contains(recipientOut, "https://mr.example.com/mcp") {
		t.Fatalf("expected MCP URL in recipient prompt, got: %s", recipientOut)
	}
	if !strings.Contains(recipientOut, "https://mr.example.com/api/v1/shares/shr_1/artifacts/art_1/download") {
		t.Fatalf("expected artifact download URL resolved in recipient prompt, got: %s", recipientOut)
	}
	if !strings.Contains(recipientOut, "Authorization: Bearer mr_pat_recipient_123") {
		t.Fatalf("expected recipient API key in prompt, got: %s", recipientOut)
	}

	sharerOut := enrichShareMCPPrompt(basePrompt, "https://mr.example.com/", "mr_pat_sharer_secret", false)
	if strings.Contains(sharerOut, "mr_pat_sharer_secret") {
		t.Fatalf("sharer API key must not leak in prompt, got: %s", sharerOut)
	}
	if !strings.Contains(sharerOut, "https://mr.example.com/api/v1/shares/shr_1/artifacts/art_1/download") {
		t.Fatalf("expected artifact download URL resolved in sharer prompt, got: %s", sharerOut)
	}
	if !strings.Contains(sharerOut, "Authorization: Bearer <你的个人 API Key (mr_pat_...)>") {
		t.Fatalf("expected placeholder API key in sharer prompt, got: %s", sharerOut)
	}

	legacyPrompt := `请调用 AgentFlow MCP 工具 get_shared_session(share_id="shr_2")`
	legacyOut := enrichShareMCPPrompt(legacyPrompt, "https://mr.example.com", "mr_pat_recipient_456", true)
	if !strings.HasPrefix(legacyOut, "【AgentFlow MCP 调用配置】") {
		t.Fatalf("expected MCP config header prepended to legacy prompt, got: %s", legacyOut)
	}
	if !strings.Contains(legacyOut, "https://mr.example.com/mcp") || !strings.Contains(legacyOut, "Authorization: Bearer mr_pat_recipient_456") {
		t.Fatalf("expected MCP URL and API key in legacy prompt, got: %s", legacyOut)
	}

	restoreEN := i18n.WithLang(i18n.LangEN)
	defer restoreEN()
	legacyEN := enrichShareMCPPrompt(`Call get_shared_session(share_id="shr_3")`, "https://mr.example.com", "mr_pat_789", true)
	if !strings.HasPrefix(legacyEN, "[AgentFlow MCP Configuration]") || !strings.Contains(legacyEN, "Authorization: Bearer mr_pat_789") {
		t.Fatalf("expected English MCP config header prepended to legacy prompt, got: %s", legacyEN)
	}
}

func TestQuitEndpointAndProjectLevelShareForwarding(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()

	var quitCalled atomic.Bool
	var gotSharePayload, gotLinkPayload map[string]any
	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/shares":
			_ = json.NewDecoder(r.Body).Decode(&gotSharePayload)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"share": map[string]any{
					"id":            "shr_proj_1",
					"share_scope":   "project",
					"session_ids":   []string{"sess-1", "sess-2"},
					"session_count": 2,
					"agent_types":   []string{"claude-code"},
					"mcp_prompt":    "MCP prompt",
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/shares/links":
			_ = json.NewDecoder(r.Body).Decode(&gotLinkPayload)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"link": map[string]any{
					"id":            "lnk_proj_1",
					"share_url":     "https://mr.example.com/s/tok_123",
					"share_scope":   "project",
					"session_ids":   []string{"sess-1", "sess-2"},
					"session_count": 2,
					"agent_types":   []string{"claude-code"},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer remoteSrv.Close()

	_ = config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_pat_test_key",
		Org:       "geekcloud",
		Employee:  model.Employee{ID: "emp-1", Name: "Alice"},
	})

	srv, err := NewServer(Options{
		HomeDir:              homeDir,
		UserHome:             userHome,
		Token:                "test-local-token-quit",
		SkipPersistGUIConfig: true,
		OnQuit: func() {
			quitCalled.Store(true)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	// 1. Project-scoped team share forwards session_ids, share_scope, project_key, project_name, agent_types
	shareBody := `{"session_id":"sess-1","session_ids":["sess-1","sess-2"],"share_scope":"project","project_key":"proj-mr","project_name":"ModelReporter","agent_types":["claude-code"],"title":"ModelReporter（Claude Code · 2 个会话）","user_ids":[2]}`
	req1, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/local/remote/shares", strings.NewReader(shareBody))
	req1.Header.Set("X-Local-Token", srv.Token())
	resp1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatal(err)
	}
	resp1.Body.Close()
	if resp1.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/local/remote/shares status=%d, want 201", resp1.StatusCode)
	}
	if gotSharePayload["share_scope"] != "project" || len(gotSharePayload["session_ids"].([]any)) != 2 || len(gotSharePayload["agent_types"].([]any)) != 1 {
		t.Fatalf("unexpected forwarded share payload: %+v", gotSharePayload)
	}

	// 2. Project-scoped public link forwards session_ids, share_scope, project_key, project_name, agent_types
	linkBody := `{"session_id":"sess-1","session_ids":["sess-1","sess-2"],"share_scope":"project","project_key":"proj-mr","project_name":"ModelReporter","agent_types":["claude-code"],"title":"ModelReporter Public","expires_in_hours":168}`
	req2, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/local/remote/share-links", strings.NewReader(linkBody))
	req2.Header.Set("X-Local-Token", srv.Token())
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/local/remote/share-links status=%d, want 201", resp2.StatusCode)
	}
	if gotLinkPayload["share_scope"] != "project" || len(gotLinkPayload["session_ids"].([]any)) != 2 || len(gotLinkPayload["agent_types"].([]any)) != 1 {
		t.Fatalf("unexpected forwarded link payload: %+v", gotLinkPayload)
	}

	// 3. POST /api/local/quit returns 200 {"ok":true} and triggers OnQuit callback
	req3, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/local/quit", strings.NewReader(`{}`))
	req3.Header.Set("X-Local-Token", srv.Token())
	resp3, err := http.DefaultClient.Do(req3)
	if err != nil {
		t.Fatal(err)
	}
	resp3.Body.Close()
	if resp3.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/local/quit status=%d, want 200", resp3.StatusCode)
	}
	deadline := time.Now().Add(time.Second)
	for !quitCalled.Load() && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if !quitCalled.Load() {
		t.Fatal("expected /api/local/quit to invoke OnQuit callback")
	}
}

func TestShareArtifactProxyEndpoints(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()

	var (
		gotShareUploadBody  string
		gotShareUploadQuery string
		gotLinkUploadBody   string
		gotLinkUploadQuery  string
		deletedShareArt     string
		deletedLinkArt      string
		downloadInlineSeen  string
	)

	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/shares/shr_1/artifacts":
			raw, _ := io.ReadAll(r.Body)
			gotShareUploadBody = string(raw)
			gotShareUploadQuery = r.URL.RawQuery
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"artifact": map[string]any{
					"id":           "art_1",
					"share_id":     "shr_1",
					"stage":        r.URL.Query().Get("stage"),
					"round_number": 2,
					"file_name":    r.URL.Query().Get("filename"),
					"mime_type":    r.URL.Query().Get("mime_type"),
					"file_size":    len(raw),
					"note":         r.URL.Query().Get("note"),
					"can_delete":   true,
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/shares/shr_1/artifacts/art_1/download":
			downloadInlineSeen = r.URL.Query().Get("inline")
			payload := []byte("PNG_MOCK_BYTES")
			w.Header().Set("Content-Type", "image/png")
			w.Header().Set("Content-Disposition", `inline; filename="shot.png"`)
			w.Header().Set("Content-Length", "14")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(payload)
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/shares/shr_1/artifacts/art_1":
			deletedShareArt = "shr_1/art_1"
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "deleted": true})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/shares/links/lnk_1/artifacts":
			raw, _ := io.ReadAll(r.Body)
			gotLinkUploadBody = string(raw)
			gotLinkUploadQuery = r.URL.RawQuery
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"artifact": map[string]any{
					"id":         "art_link_1",
					"file_name":  r.URL.Query().Get("filename"),
					"mime_type":  r.URL.Query().Get("mime_type"),
					"file_size":  len(raw),
					"note":       r.URL.Query().Get("note"),
					"can_delete": true,
				},
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/shares/links/lnk_1/artifacts/art_link_1":
			deletedLinkArt = "lnk_1/art_link_1"
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "deleted": true})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer remoteSrv.Close()

	_ = config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_pat_test_key",
		Org:       "geekcloud",
		Employee:  model.Employee{ID: "emp-1", Name: "Alice"},
	})

	srv, err := NewServer(Options{
		HomeDir:              homeDir,
		UserHome:             userHome,
		Token:                "test-local-token-art",
		SkipPersistGUIConfig: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	// 1. Upload share artifact streams bytes and forwards metadata
	reqUp, _ := http.NewRequest(
		http.MethodPost,
		ts.URL+"/api/local/remote/shares/artifacts?share_id=shr_1&filename=spec.md&mime_type=text%2Fmarkdown&stage=prd&note=v2&round_number=2",
		strings.NewReader("# Spec V2"),
	)
	reqUp.Header.Set("X-Local-Token", srv.Token())
	respUp, err := http.DefaultClient.Do(reqUp)
	if err != nil {
		t.Fatal(err)
	}
	var upOut map[string]any
	_ = json.NewDecoder(respUp.Body).Decode(&upOut)
	respUp.Body.Close()
	if respUp.StatusCode != http.StatusCreated {
		t.Fatalf("upload share artifact status=%d, want 201", respUp.StatusCode)
	}
	if gotShareUploadBody != "# Spec V2" || !strings.Contains(gotShareUploadQuery, "stage=prd") || !strings.Contains(gotShareUploadQuery, "round_number=2") {
		t.Fatalf("unexpected share artifact upload: body=%q query=%q", gotShareUploadBody, gotShareUploadQuery)
	}

	// 2. Oversized ContentLength (>50MB) rejected with 413 without hitting remote
	reqBig := httptest.NewRequest(
		http.MethodPost,
		"/api/local/remote/shares/artifacts?share_id=shr_1&filename=huge.bin",
		bytes.NewReader(nil),
	)
	reqBig.ContentLength = (50 << 20) + 1
	reqBig.RemoteAddr = "127.0.0.1:12345"
	reqBig.Host = strings.TrimPrefix(ts.URL, "http://")
	reqBig.Header.Set("X-Local-Token", srv.Token())
	recBig := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recBig, reqBig)
	if recBig.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized upload status=%d, want 413", recBig.Code)
	}

	// 3. Streaming download forwards inline flag and headers including nosniff
	reqDl, _ := http.NewRequest(
		http.MethodGet,
		ts.URL+"/api/local/remote/shares/artifacts/download?share_id=shr_1&artifact_id=art_1&inline=1",
		nil,
	)
	reqDl.Header.Set("X-Local-Token", srv.Token())
	respDl, err := http.DefaultClient.Do(reqDl)
	if err != nil {
		t.Fatal(err)
	}
	dlBytes, _ := io.ReadAll(respDl.Body)
	respDl.Body.Close()
	if respDl.StatusCode != http.StatusOK {
		t.Fatalf("download status=%d, want 200", respDl.StatusCode)
	}
	if string(dlBytes) != "PNG_MOCK_BYTES" || downloadInlineSeen != "1" {
		t.Fatalf("unexpected download bytes=%q inline=%q", string(dlBytes), downloadInlineSeen)
	}
	if respDl.Header.Get("X-Content-Type-Options") != "nosniff" || respDl.Header.Get("Content-Type") != "image/png" || respDl.Header.Get("Content-Length") != "14" || !strings.Contains(respDl.Header.Get("Content-Disposition"), "shot.png") {
		t.Fatalf("unexpected download headers: %+v", respDl.Header)
	}

	// 4. Delete share artifact
	reqDel, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/local/remote/shares/artifacts?share_id=shr_1&artifact_id=art_1", nil)
	reqDel.Header.Set("X-Local-Token", srv.Token())
	respDel, err := http.DefaultClient.Do(reqDel)
	if err != nil {
		t.Fatal(err)
	}
	respDel.Body.Close()
	if respDel.StatusCode != http.StatusOK || deletedShareArt != "shr_1/art_1" {
		t.Fatalf("delete share artifact status=%d deleted=%q", respDel.StatusCode, deletedShareArt)
	}

	// 5. Upload & delete share link artifact
	reqLinkUp, _ := http.NewRequest(
		http.MethodPost,
		ts.URL+"/api/local/remote/share-links/artifacts?link_id=lnk_1&filename=report.txt&mime_type=text%2Fplain&stage=qa&note=smoke",
		strings.NewReader("all green"),
	)
	reqLinkUp.Header.Set("X-Local-Token", srv.Token())
	respLinkUp, err := http.DefaultClient.Do(reqLinkUp)
	if err != nil {
		t.Fatal(err)
	}
	respLinkUp.Body.Close()
	if respLinkUp.StatusCode != http.StatusCreated || gotLinkUploadBody != "all green" || !strings.Contains(gotLinkUploadQuery, "note=smoke") {
		t.Fatalf("link artifact upload failed: status=%d body=%q query=%q", respLinkUp.StatusCode, gotLinkUploadBody, gotLinkUploadQuery)
	}

	reqLinkDel, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/local/remote/share-links/artifacts?link_id=lnk_1&artifact_id=art_link_1", nil)
	reqLinkDel.Header.Set("X-Local-Token", srv.Token())
	respLinkDel, err := http.DefaultClient.Do(reqLinkDel)
	if err != nil {
		t.Fatal(err)
	}
	respLinkDel.Body.Close()
	if respLinkDel.StatusCode != http.StatusOK || deletedLinkArt != "lnk_1/art_link_1" {
		t.Fatalf("delete link artifact failed: status=%d deleted=%q", respLinkDel.StatusCode, deletedLinkArt)
	}
}

func TestHealAndSyncHooksMigratesLegacyManagedBinaryAndWindowsPaths(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()

	// Seed Claude and Cursor hooks pointing to an older managed ~/.model-reporter/bin/agent-flow.exe
	// with Windows backslashes (as written by earlier versions).
	legacyWinBin := `C:\Users\alice\.model-reporter\bin\agent-flow.exe`
	if _, err := installer.Install(installer.Options{
		BinaryPath: legacyWinBin,
		HomeDir:    userHome,
		Targets:    []installer.Target{installer.TargetClaude, installer.TargetCursor},
	}); err != nil {
		t.Fatal(err)
	}

	// Manually overwrite Claude settings to simulate a legacy raw-backslash command on disk.
	claudePath := filepath.Join(userHome, ".claude", "settings.json")
	legacyJSON := `{
  "hooks": {
    "UserPromptSubmit": [
      {
        "matcher": "",
        "hooks": [{"type": "command", "command": "C:\\Users\\alice\\.model-reporter\\bin\\agent-flow.exe hook --agent claude-code --event UserPromptSubmit"}]
      }
    ],
    "Stop": [
      {
        "matcher": "",
        "hooks": [{"type": "command", "command": "C:\\Users\\alice\\.model-reporter\\bin\\agent-flow.exe hook --agent claude-code --event Stop"}]
      }
    ]
  }
}`
	if err := os.WriteFile(claudePath, []byte(legacyJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	srcDir := t.TempDir()
	srcBin := filepath.Join(srcDir, "agent-flow")
	if err := os.WriteFile(srcBin, []byte("new-binary-v0.2.8"), 0o755); err != nil {
		t.Fatal(err)
	}
	healAndSyncHooksWithSource(userHome, homeDir, srcBin, false)

	wantStable := installer.StableBinaryPath(userHome, homeDir)
	rawAfter, err := os.ReadFile(claudePath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(rawAfter), filepath.ToSlash(wantStable)) && !strings.Contains(string(rawAfter), strings.ReplaceAll(wantStable, `\`, `/`)) {
		t.Fatalf("expected legacy managed hook migrated to %s, got:\n%s", wantStable, string(rawAfter))
	}

	if !equalFilePath(`C:\Users\Alice\.model-reporter\bin\agent-flow.exe`, "c:/users/alice/.model-reporter/bin/agent-flow.exe") {
		t.Fatalf("expected equalFilePath to match case-insensitively across Windows slash styles")
	}
}

func TestAgentDetectionConfigPickPathAndInstallGating(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference("") })
	homeDir := t.TempDir()
	userHome := t.TempDir()
	// Create WorkBuddy AI International dir under userHome so WorkBuddy is auto-detected.
	if err := os.MkdirAll(filepath.Join(userHome, ".workbuddy-ai"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := config.Save(homeDir, config.Config{Language: i18n.LangZH}); err != nil {
		t.Fatal(err)
	}

	srv, ts := newTestServer(t, homeDir, userHome, nil)
	doReq := func(method, path string, body any) (int, map[string]any) {
		t.Helper()
		var rBody io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rBody = bytes.NewReader(b)
		}
		req, err := http.NewRequest(method, ts.URL+path, rBody)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-Local-Token", srv.Token())
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// 1. /api/local/agents/detect (fast) detects .workbuddy-ai as 国际版 while cursor stays undetected.
	code, detRes := doReq(http.MethodPost, "/api/local/agents/detect", map[string]any{"deep": false})
	if code != http.StatusOK {
		t.Fatalf("detect status=%d body=%v", code, detRes)
	}
	rawTargets, _ := json.Marshal(detRes["hook_targets"])
	var dtos []hookTargetDTO
	_ = json.Unmarshal(rawTargets, &dtos)
	byTarget := make(map[installer.Target]hookTargetDTO)
	for _, d := range dtos {
		byTarget[d.Target] = d
	}
	if !byTarget[installer.TargetWorkBuddy].Detected || byTarget[installer.TargetWorkBuddy].Variant != "国际版" {
		t.Fatalf("expected workbuddy detected as 国际版, got %+v", byTarget[installer.TargetWorkBuddy])
	}
	if byTarget[installer.TargetCursor].Detected {
		t.Fatalf("expected cursor undetected in clean userHome, got %+v", byTarget[installer.TargetCursor])
	}

	// 2. /api/local/hooks/install rejects undetected Cursor with HTTP 400 in both zh-CN and en.
	code, errBody := doReq(http.MethodPost, "/api/local/hooks/install", map[string]any{"targets": []string{"cursor"}})
	if code != http.StatusBadRequest || !strings.Contains(errBody["error"].(string), "未检测到") {
		t.Fatalf("expected 400 未检测到 for cursor install, got status=%d body=%v", code, errBody)
	}

	// Switch to English offline and verify both WorkBuddy variant and 400 install gating message localize.
	code, langRes := doReq(http.MethodPost, "/api/local/language", map[string]any{"language": "en"})
	if code != http.StatusOK || langRes["resolved_language"] != "en" {
		t.Fatalf("switch to en failed: code=%d body=%v", code, langRes)
	}
	code, detResEN := doReq(http.MethodPost, "/api/local/agents/detect", map[string]any{"deep": false})
	if code != http.StatusOK {
		t.Fatalf("detect en status=%d body=%v", code, detResEN)
	}
	rawTargetsEN, _ := json.Marshal(detResEN["hook_targets"])
	var dtosEN []hookTargetDTO
	_ = json.Unmarshal(rawTargetsEN, &dtosEN)
	byTargetEN := make(map[installer.Target]hookTargetDTO)
	for _, d := range dtosEN {
		byTargetEN[d.Target] = d
	}
	if byTargetEN[installer.TargetWorkBuddy].Variant != "International" {
		t.Fatalf("expected English workbuddy variant International, got %+v", byTargetEN[installer.TargetWorkBuddy])
	}
	code, errBodyEN := doReq(http.MethodPost, "/api/local/hooks/install", map[string]any{"targets": []string{"cursor"}})
	if code != http.StatusBadRequest || !strings.Contains(errBodyEN["error"].(string), "No application or config directory detected") {
		t.Fatalf("expected English 400 for cursor install, got status=%d body=%v", code, errBodyEN)
	}

	// 3. Configure custom Cursor directory via /api/local/agents/config with connect=true.
	customCursorDir := filepath.Join(t.TempDir(), "custom-cursor")
	if err := os.MkdirAll(customCursorDir, 0o755); err != nil {
		t.Fatal(err)
	}
	code, cfgRes := doReq(http.MethodPost, "/api/local/agents/config", map[string]any{
		"target":      "cursor",
		"config_path": customCursorDir,
		"connect":     true,
	})
	if code != http.StatusOK {
		t.Fatalf("agents/config connect status=%d body=%v", code, cfgRes)
	}
	wantCursorCfg := filepath.Join(customCursorDir, "hooks.json")
	if _, err := os.Stat(wantCursorCfg); err != nil {
		t.Fatalf("expected custom cursor hooks.json created at %s: %v", wantCursorCfg, err)
	}

	// Uninstall cleans up custom cursor hooks.json cleanly.
	code, _ = doReq(http.MethodPost, "/api/local/hooks/uninstall", map[string]any{"targets": []string{"cursor"}})
	if code != http.StatusOK {
		t.Fatalf("uninstall cursor status=%d", code)
	}

	// Reset custom cursor override removes it from policy.json.
	code, resetRes := doReq(http.MethodPost, "/api/local/agents/config", map[string]any{
		"target": "cursor",
		"reset":  true,
	})
	if code != http.StatusOK {
		t.Fatalf("agents/config reset status=%d body=%v", code, resetRes)
	}
	pol, _ := policy.LoadFrom(homeDir)
	if len(pol.AgentOverrides) != 0 {
		t.Fatalf("expected empty AgentOverrides after reset, got %+v", pol.AgentOverrides)
	}

	// 4. /api/local/agents/pick-path with stubbed pathPickerRunner.
	origPicker := pathPickerRunner
	defer func() { pathPickerRunner = origPicker }()
	pathPickerRunner = func(ctx context.Context, kind, title string) (string, bool, error) {
		return "/custom/picked/" + kind, false, nil
	}
	code, pickRes := doReq(http.MethodPost, "/api/local/agents/pick-path", map[string]any{"kind": "dir", "title": "选择目录"})
	if code != http.StatusOK || pickRes["path"] != "/custom/picked/dir" {
		t.Fatalf("pick-path failed: status=%d body=%v", code, pickRes)
	}
}

func TestLocalSessionArtifactsDiscoveryAndFromPathUpload(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	workspace := filepath.Join(t.TempDir(), "demo-repo")
	if err := os.MkdirAll(filepath.Join(workspace, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Antigravity brain dir for conv-art-1
	convID := "conv-art-1"
	brainDir := filepath.Join(userHome, ".gemini", "antigravity", "brain", convID)
	if err := os.MkdirAll(filepath.Join(brainDir, ".system_generated", "logs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(brainDir, "scratch"), 0o755); err != nil {
		t.Fatal(err)
	}
	planFile := filepath.Join(brainDir, "plan.md")
	chartFile := filepath.Join(brainDir, "scratch", "chart.png")
	touchedSpec := filepath.Join(workspace, "docs", "api-spec.md")
	gitConfig := filepath.Join(workspace, ".git", "config")
	emptyFile := filepath.Join(workspace, "empty.txt")

	_ = os.WriteFile(filepath.Join(brainDir, ".system_generated", "logs", "transcript.jsonl"), []byte(`{"role":"user","text":"hi"}`+"\n"), 0o644)
	_ = os.WriteFile(planFile, []byte("# Implementation Plan\n\nDetails here.\n"), 0o644)
	_ = os.WriteFile(chartFile, []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}, 0o644)
	_ = os.WriteFile(filepath.Join(brainDir, "plan.md.metadata.json"), []byte(`{}`), 0o644)
	_ = os.WriteFile(filepath.Join(brainDir, "plan.md.resolved.0"), []byte("old"), 0o644)
	_ = os.WriteFile(filepath.Join(brainDir, ".hidden"), []byte("secret"), 0o644)
	_ = os.WriteFile(touchedSpec, []byte("# API Spec\n"), 0o644)
	_ = os.WriteFile(gitConfig, []byte("[core]\n"), 0o644)
	_ = os.WriteFile(emptyFile, nil, 0o644)

	var (
		gotShareBody  string
		gotShareQuery string
		gotLinkBody   string
		gotLinkQuery  string
	)
	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/shares/shr_1/artifacts":
			raw, _ := io.ReadAll(r.Body)
			gotShareBody = string(raw)
			gotShareQuery = r.URL.RawQuery
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok": true,
				"artifact": map[string]any{
					"id":        "art_from_path_1",
					"share_id":  "shr_1",
					"file_name": r.URL.Query().Get("filename"),
					"mime_type": r.URL.Query().Get("mime_type"),
					"file_size": len(raw),
				},
				"mcp_prompt": "【AgentFlow MCP 调用配置】\n- MCP 地址（Streamable HTTP）：<AgentFlow 服务地址>/mcp\n- 认证请求头：Authorization: Bearer <你的个人 API Key (mr_pat_...)>\n\n随附 plan.md · 下载：<AgentFlow 服务地址>/api/v1/shares/shr_1/artifacts/art_from_path_1/download",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/shares/links/lnk_1/artifacts":
			raw, _ := io.ReadAll(r.Body)
			gotLinkBody = string(raw)
			gotLinkQuery = r.URL.RawQuery
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok": true,
				"artifact": map[string]any{
					"id":        "art_link_path_1",
					"link_id":   "lnk_1",
					"file_name": r.URL.Query().Get("filename"),
					"file_size": len(raw),
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer remoteSrv.Close()

	_ = config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_pat_sharer_secret",
		Org:       "nebula",
		Employee:  model.Employee{ID: "emp-1", Name: "Alice"},
	})

	srv, err := NewServer(Options{
		HomeDir:              homeDir,
		UserHome:             userHome,
		Token:                "test-local-token-from-path",
		SkipPersistGUIConfig: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	postJSON := func(path string, body any) (int, map[string]any) {
		raw, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, ts.URL+path, bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Local-Token", srv.Token())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// 1. Discover local session artifacts + touched files
	code, disc := postJSON("/api/local/sessions/artifacts", map[string]any{
		"session_ids":    []string{convID},
		"workspace_path": workspace,
		"files_touched":  []string{"docs/api-spec.md", "docs/missing.md", ".git/config", planFile},
	})
	if code != http.StatusOK {
		t.Fatalf("discover artifacts status=%d body=%v", code, disc)
	}
	rawItems, _ := disc["items"].([]any)
	if len(rawItems) != 3 {
		t.Fatalf("expected 3 discovered items (plan.md, chart.png, api-spec.md), got %d: %+v", len(rawItems), rawItems)
	}
	first := rawItems[0].(map[string]any)
	second := rawItems[1].(map[string]any)
	third := rawItems[2].(map[string]any)
	if first["source"] != "session_artifact" || second["source"] != "session_artifact" || third["source"] != "touched_file" {
		t.Fatalf("expected session_artifact sorted before touched_file, got: %v, %v, %v", first["source"], second["source"], third["source"])
	}
	if third["rel_path"] != "docs/api-spec.md" {
		t.Fatalf("expected touched_file rel_path docs/api-spec.md, got %v", third["rel_path"])
	}

	// 2. Upload share artifact from path -> streams bytes + returns enriched mcp_prompt without leaking sharer PAT
	code, upShare := postJSON("/api/local/remote/shares/artifacts/from-path", map[string]any{
		"share_id": "shr_1",
		"path":     planFile,
		"stage":    "product",
		"note":     "核心方案",
	})
	if code != http.StatusCreated {
		t.Fatalf("share from-path status=%d body=%v", code, upShare)
	}
	if !strings.Contains(gotShareBody, "# Implementation Plan") || !strings.Contains(gotShareQuery, "filename=plan.md") || !strings.Contains(gotShareQuery, "mime_type=text%2Fmarkdown") {
		t.Fatalf("unexpected remote upload body=%q query=%q", gotShareBody, gotShareQuery)
	}
	mcpPrompt, _ := upShare["mcp_prompt"].(string)
	if !strings.Contains(mcpPrompt, remoteSrv.URL+"/mcp") || !strings.Contains(mcpPrompt, remoteSrv.URL+"/api/v1/shares/shr_1/artifacts/art_from_path_1/download") {
		t.Fatalf("expected enriched URLs in mcp_prompt, got: %s", mcpPrompt)
	}
	if strings.Contains(mcpPrompt, "mr_pat_sharer_secret") {
		t.Fatalf("sharer API key leaked into mcp_prompt: %s", mcpPrompt)
	}

	// 3. Upload share-link artifact from path
	code, _ = postJSON("/api/local/remote/share-links/artifacts/from-path", map[string]any{
		"link_id": "lnk_1",
		"path":    touchedSpec,
		"stage":   "dev",
	})
	if code != http.StatusCreated || !strings.Contains(gotLinkBody, "# API Spec") || !strings.Contains(gotLinkQuery, "filename=api-spec.md") {
		t.Fatalf("share-link from-path failed: status=%d body=%q query=%q", code, gotLinkBody, gotLinkQuery)
	}

	// 4. Path validation error cases
	if c, _ := postJSON("/api/local/remote/shares/artifacts/from-path", map[string]any{"share_id": "shr_1", "path": "relative.md"}); c != http.StatusBadRequest {
		t.Fatalf("expected 400 for relative path, got %d", c)
	}
	if c, _ := postJSON("/api/local/remote/shares/artifacts/from-path", map[string]any{"share_id": "shr_1", "path": brainDir}); c != http.StatusBadRequest {
		t.Fatalf("expected 400 for directory path, got %d", c)
	}
	if c, _ := postJSON("/api/local/remote/shares/artifacts/from-path", map[string]any{"share_id": "shr_1", "path": filepath.Join(workspace, "does-not-exist.md")}); c != http.StatusNotFound {
		t.Fatalf("expected 404 for missing file, got %d", c)
	}
	if c, _ := postJSON("/api/local/remote/shares/artifacts/from-path", map[string]any{"share_id": "shr_1", "path": emptyFile}); c != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty file, got %d", c)
	}
}

func TestRequestLocalDaemonOpenWindow(t *testing.T) {
	var gotMethod, gotPath, gotToken, gotTab string
	statusToReturn := http.StatusOK

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotPath = r.URL.Path
		gotToken = r.Header.Get("X-Local-Token")
		var body struct {
			Tab string `json:"tab"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		gotTab = body.Tab
		w.WriteHeader(statusToReturn)
	}))
	defer srv.Close()

	if ok := requestLocalDaemonOpenWindow(srv.URL+"/", "tok-secret", " settings "); !ok {
		t.Fatalf("expected requestLocalDaemonOpenWindow to return true on 200")
	}
	if gotMethod != http.MethodPost || gotPath != "/api/local/window/open" || gotToken != "tok-secret" || gotTab != "settings" {
		t.Fatalf("unexpected request: method=%q path=%q token=%q tab=%q", gotMethod, gotPath, gotToken, gotTab)
	}

	statusToReturn = http.StatusUnauthorized
	if ok := requestLocalDaemonOpenWindow(srv.URL, "bad-token", "overview"); ok {
		t.Fatalf("expected requestLocalDaemonOpenWindow to return false on 401")
	}
}

func TestEnsureDefaultAutoStart(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows autostart writes to HKCU Run registry; skipping live mutation in unit test")
	}

	homeDir := t.TempDir()
	userHome := t.TempDir()
	if _, err := policy.EnsureFrontendInitialized(homeDir); err != nil {
		t.Fatalf("EnsureFrontendInitialized failed: %v", err)
	}

	srv, err := NewServer(Options{
		HomeDir:          homeDir,
		UserHome:         userHome,
		AutoStartCommand: "/usr/local/bin/agent-flow",
		AutoStartArgs:    []string{"gui", "--silent"},
	})
	if err != nil {
		t.Fatalf("NewServer failed: %v", err)
	}

	srv.ensureDefaultAutoStart()
	if !autostart.IsEnabled(userHome) {
		t.Fatalf("expected ensureDefaultAutoStart to enable OS autostart on first run")
	}
	pol, err := policy.LoadFrom(homeDir)
	if err != nil || !pol.AutoStart || !pol.AutoStartConfigured {
		t.Fatalf("expected AutoStart=true and AutoStartConfigured=true, got %+v (err=%v)", pol, err)
	}

	// User explicitly disables autostart via API -> subsequent ensureDefaultAutoStart respects opt-out.
	req := httptest.NewRequest(http.MethodPost, "/api/local/autostart", strings.NewReader(`{"enabled":false}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.handleAutoStart(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("handleAutoStart disable failed: status=%d body=%s", rec.Code, rec.Body.String())
	}
	if autostart.IsEnabled(userHome) {
		t.Fatalf("expected autostart to be disabled after user opt-out")
	}

	srv.ensureDefaultAutoStart()
	if autostart.IsEnabled(userHome) {
		t.Fatalf("expected ensureDefaultAutoStart to preserve user opt-out across restarts")
	}
	polAfter, err := policy.LoadFrom(homeDir)
	if err != nil || polAfter.AutoStart || !polAfter.AutoStartConfigured {
		t.Fatalf("expected AutoStart=false and AutoStartConfigured=true after opt-out, got %+v (err=%v)", polAfter, err)
	}
}

func TestHandleAuthConfigAndLoginStartServerURL(t *testing.T) {
	newMockRemote := func(ver string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/api/health":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status":  "ok",
					"version": ver,
				})
			case "/api/auth/me":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"authenticated":  strings.TrimSpace(r.Header.Get("Authorization")) != "",
					"login_required": true,
				})
			default:
				http.NotFound(w, r)
			}
		}))
	}

	srvA := newMockRemote("0.2.15")
	defer srvA.Close()
	srvB := newMockRemote("0.2.16")
	defer srvB.Close()

	homeDir := t.TempDir()
	userHome := t.TempDir()
	if err := config.Save(homeDir, config.Config{
		ServerURL:     srvA.URL,
		APIKey:        "mr_pat_old",
		Org:           "oldorg",
		InitialSyncAt: "2026-12-01T00:00:00Z",
		Employee:      model.Employee{ID: "emp-1", Name: "Old User"},
	}); err != nil {
		t.Fatalf("Save initial config: %v", err)
	}

	srv, err := NewServer(Options{
		HomeDir:              homeDir,
		UserHome:             userHome,
		Token:                "test-auth-server-url-token",
		SkipPersistGUIConfig: true,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	doReq := func(method, path string, body any) (int, map[string]any) {
		var rdr io.Reader
		if body != nil {
			raw, _ := json.Marshal(body)
			rdr = bytes.NewReader(raw)
		}
		req, _ := http.NewRequest(method, ts.URL+path, rdr)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Local-Token", srv.Token())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// 1. /api/local/status exposes server_url and default_server_url
	code, st := doReq(http.MethodGet, "/api/local/status", nil)
	if code != http.StatusOK || st["server_url"] != srvA.URL || st["default_server_url"] != config.DefaultServerURL {
		t.Fatalf("unexpected status response: code=%d body=%v", code, st)
	}

	// 2. Switching to srvB strips trailing slash, persists, clears old credentials, probes health
	code, res := doReq(http.MethodPost, "/api/local/auth/config", map[string]any{
		"server_url": srvB.URL + "/",
	})
	if code != http.StatusOK || res["server_changed"] != true || res["server_reachable"] != true || res["server_version"] != "0.2.16" {
		t.Fatalf("unexpected switch response: code=%d body=%v", code, res)
	}
	cfgAfterSwitch, err := config.LoadFrom(homeDir)
	if err != nil {
		t.Fatalf("LoadFrom after switch: %v", err)
	}
	if cfgAfterSwitch.ServerURL != srvB.URL || cfgAfterSwitch.APIKey != "" || cfgAfterSwitch.Org != "" || cfgAfterSwitch.Employee.ID != "" || cfgAfterSwitch.InitialSyncAt != "" {
		t.Fatalf("expected credentials cleared on server switch, got %+v", cfgAfterSwitch)
	}

	// 3. Re-saving the same srvB preserves existing credentials
	if err := config.Save(homeDir, config.Config{
		ServerURL: srvB.URL,
		APIKey:    "mr_pat_b",
		Org:       "orgb",
		Employee:  model.Employee{ID: "emp-2", Name: "Bob"},
	}); err != nil {
		t.Fatalf("Save srvB credentials: %v", err)
	}
	code, resSame := doReq(http.MethodPost, "/api/local/auth/config", map[string]any{
		"server_url": srvB.URL,
	})
	if code != http.StatusOK || resSame["server_changed"] != false || resSame["server_reachable"] != true || resSame["connected"] != true {
		t.Fatalf("unexpected same-server save response: code=%d body=%v", code, resSame)
	}
	cfgPreserved, err := config.LoadFrom(homeDir)
	if err != nil {
		t.Fatalf("LoadFrom after same save: %v", err)
	}
	if cfgPreserved.APIKey != "mr_pat_b" || cfgPreserved.Org != "orgb" || cfgPreserved.Employee.ID != "emp-2" {
		t.Fatalf("expected credentials preserved when server unchanged, got %+v", cfgPreserved)
	}

	// 4. Invalid server URLs return 400 and leave config untouched
	for _, bad := range []string{"", "   ", "ftp://bad.local", "not-a-url", "http://bad host/path"} {
		c, _ := doReq(http.MethodPost, "/api/local/auth/config", map[string]any{"server_url": bad})
		if c != http.StatusBadRequest {
			t.Fatalf("expected 400 for invalid server_url %q, got %d", bad, c)
		}
	}
	cfgStillB, _ := config.LoadFrom(homeDir)
	if cfgStillB.ServerURL != srvB.URL || cfgStillB.APIKey != "mr_pat_b" {
		t.Fatalf("expected config untouched after invalid URLs, got %+v", cfgStillB)
	}

	// 5. login/start rejects invalid server_url with 400
	if c, _ := doReq(http.MethodPost, "/api/local/auth/login/start", map[string]any{"server_url": "ftp://invalid"}); c != http.StatusBadRequest {
		t.Fatalf("expected 400 from login/start for invalid server_url, got %d", c)
	}

	// 6. reset_default restores DefaultServerURL
	code, resReset := doReq(http.MethodPost, "/api/local/auth/config", map[string]any{
		"reset_default": true,
	})
	if code != http.StatusOK || resReset["server_changed"] != true {
		t.Fatalf("unexpected reset_default response: code=%d body=%v", code, resReset)
	}
	cfgReset, _ := config.LoadFrom(homeDir)
	if cfgReset.ServerURL != config.DefaultServerURL || cfgReset.APIKey != "" {
		t.Fatalf("expected DefaultServerURL and cleared APIKey after reset, got %+v", cfgReset)
	}
}

func TestHandleAuthLogoutClearsCredentialsPreservesServerURL(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	customServer := "http://127.0.0.1:19876"
	if err := config.Save(homeDir, config.Config{
		ServerURL:     customServer,
		APIKey:        "mr_pat_secret",
		Org:           "future-ai",
		InitialSyncAt: "2026-12-01T00:00:00Z",
		Employee:      model.Employee{ID: "emp-9", Name: "Alice", Email: "alice@example.com"},
	}); err != nil {
		t.Fatalf("Save initial config: %v", err)
	}

	srv, ts := newTestServer(t, homeDir, userHome, nil)

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/local/auth/logout", bytes.NewReader([]byte(`{}`)))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Local-Token", srv.Token())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /api/local/auth/logout: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("logout status=%d, want 200", resp.StatusCode)
	}
	var out map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	if out["ok"] != true || out["connected"] != false || out["server_url"] != customServer {
		t.Fatalf("unexpected logout payload: %v", out)
	}

	after, err := config.LoadFrom(homeDir)
	if err != nil {
		t.Fatalf("LoadFrom after logout: %v", err)
	}
	if after.ServerURL != customServer || after.APIKey != "" || after.Org != "" || after.Employee.ID != "" || after.InitialSyncAt != "" {
		t.Fatalf("expected credentials cleared and ServerURL preserved, got %+v", after)
	}

	stReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/local/status", nil)
	stReq.Header.Set("X-Local-Token", srv.Token())
	stResp, err := http.DefaultClient.Do(stReq)
	if err != nil {
		t.Fatal(err)
	}
	defer stResp.Body.Close()
	var st map[string]any
	_ = json.NewDecoder(stResp.Body).Decode(&st)
	if st["connected"] != false {
		t.Fatalf("expected status connected=false after logout, got %v", st["connected"])
	}
}

func TestPolicyNotificationsToggleAndSuppression(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	initPol, err := policy.EnsureFrontendInitialized(homeDir)
	if err != nil {
		t.Fatalf("EnsureFrontendInitialized failed: %v", err)
	}
	if initPol.UploadMode != policy.ModeAuto || !initPol.NotificationsEnabled {
		t.Fatalf("expected default ModeAuto and NotificationsEnabled=true, got %+v", initPol)
	}

	srv, ts := newTestServer(t, homeDir, userHome, nil)

	putPolicy := func(payload string) policy.Policy {
		t.Helper()
		req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/local/policy", strings.NewReader(payload))
		req.Header.Set("X-Local-Token", srv.Token())
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("PUT /api/local/policy status=%d", resp.StatusCode)
		}
		var out struct {
			Policy policy.Policy `json:"policy"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out.Policy
	}

	// Disable notifications via partial PUT -> DefaultAllowProjectBox stays true
	p1 := putPolicy(`{"notifications_enabled":false}`)
	if p1.NotificationsEnabled || !p1.DefaultAllowProjectBox {
		t.Fatalf("expected notifications_enabled=false and default_allow_project_box=true preserved, got %+v", p1)
	}

	// Partial PUT omitting notifications_enabled preserves false
	p2 := putPolicy(`{"upload_mode":"ask"}`)
	if p2.NotificationsEnabled || p2.UploadMode != policy.ModeAsk || !p2.DefaultAllowProjectBox {
		t.Fatalf("expected notifications_enabled=false preserved across partial PUT, got %+v", p2)
	}

	// Subscribe SSE with native_notify=1 to observe desktop_notification suppression without triggering OS commands
	sseCtx, cancelSSE := context.WithCancel(context.Background())
	defer cancelSSE()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/api/local/events?native_notify=1&token="+srv.Token(), nil)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatal(err)
	}
	defer sseResp.Body.Close()

	eventsCh := make(chan string, 16)
	go func() {
		scanner := bufio.NewScanner(sseResp.Body)
		for scanner.Scan() {
			line := scanner.Text()
			if line == ": connected" {
				eventsCh <- "connected"
			} else if strings.HasPrefix(line, "event: ") {
				eventsCh <- strings.TrimPrefix(line, "event: ")
			}
		}
	}()

	// Consume initial connected event
	select {
	case <-eventsCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for SSE connected")
	}

	// Notifications disabled -> sendDesktopNotification should NOT emit desktop_notification
	srv.sendDesktopNotification("Test", "Sub", "Suppressed body", "relay", nil)
	select {
	case ev := <-eventsCh:
		if ev == "desktop_notification" {
			t.Fatalf("expected desktop_notification to be suppressed when disabled")
		}
	case <-time.After(150 * time.Millisecond):
	}

	// Re-enable notifications -> desktop_notification is delivered
	p3 := putPolicy(`{"notifications_enabled":true}`)
	if !p3.NotificationsEnabled {
		t.Fatalf("expected notifications_enabled=true, got %+v", p3)
	}
	srv.sendDesktopNotification("Test", "Sub", "Allowed body", "relay", nil)
	deadline := time.After(2 * time.Second)
	for {
		select {
		case ev := <-eventsCh:
			if ev == "desktop_notification" {
				return
			}
		case <-deadline:
			t.Fatalf("expected desktop_notification after re-enabling notifications")
		}
	}
}

func TestAutoConnectAndDisabledAgentSyncScanFilter(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	if _, err := policy.EnsureFrontendInitialized(homeDir); err != nil {
		t.Fatal(err)
	}

	// Seed Claude Code and Codex transcripts + marker directories
	claudePath := filepath.Join(userHome, ".claude", "projects", "demo", "claude-s1.jsonl")
	if err := os.MkdirAll(filepath.Dir(claudePath), 0o755); err != nil {
		t.Fatal(err)
	}
	claudeTx := `{"type":"user","sessionId":"claude-s1","cwd":"/tmp/demo","timestamp":"2026-12-04T09:00:00Z","message":{"content":"hello claude"}}` + "\n" +
		`{"type":"assistant","timestamp":"2026-12-04T09:01:00Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":10,"output_tokens":5},"content":[{"type":"text","text":"hi"}]}}` + "\n"
	if err := os.WriteFile(claudePath, []byte(claudeTx), 0o644); err != nil {
		t.Fatal(err)
	}

	codexPath := filepath.Join(userHome, ".codex", "sessions", "2026", "12", "04", "rollout-2026-12-04T09-00-00-codex-s1.jsonl")
	if err := os.MkdirAll(filepath.Dir(codexPath), 0o755); err != nil {
		t.Fatal(err)
	}
	codexTx := strings.Join([]string{
		`{"timestamp":"2026-12-04T09:00:00Z","type":"session_meta","payload":{"id":"codex-s1","cwd":"/tmp/demo"}}`,
		`{"timestamp":"2026-12-04T09:00:01Z","type":"event_msg","payload":{"type":"user_message","message":"hello codex"}}`,
		`{"timestamp":"2026-12-04T09:01:00Z","type":"event_msg","payload":{"type":"agent_message","message":"done"}}`,
		`{"timestamp":"2026-12-04T09:01:01Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":20,"output_tokens":10,"total_tokens":30}}}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(codexPath, []byte(codexTx), 0o644); err != nil {
		t.Fatal(err)
	}

	srv, ts := newTestServer(t, homeDir, userHome, nil)

	// 1. Auto-connect detected agents installs both Claude and Codex hooks
	connected := srv.autoConnectDetectedAgents()
	if len(connected) < 2 {
		t.Fatalf("expected at least 2 auto-connected agents, got %v", connected)
	}

	postJSON := func(path, payload string) map[string]any {
		t.Helper()
		req, _ := http.NewRequest(http.MethodPost, ts.URL+path, strings.NewReader(payload))
		req.Header.Set("X-Local-Token", srv.Token())
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			raw, _ := io.ReadAll(resp.Body)
			t.Fatalf("POST %s status=%d: %s", path, resp.StatusCode, string(raw))
		}
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return out
	}

	scanAgents := func() []string {
		out := postJSON("/api/local/sync/scan", `{"days":7}`)
		rawList, _ := out["sessions"].([]any)
		var agents []string
		for _, item := range rawList {
			if m, ok := item.(map[string]any); ok {
				if at, _ := m["agent_type"].(string); at != "" {
					agents = append(agents, at)
				}
			}
		}
		return agents
	}

	// Both claude-code and codex sessions appear initially
	initialAgents := strings.Join(scanAgents(), ",")
	if !strings.Contains(initialAgents, "claude-code") || !strings.Contains(initialAgents, "codex") {
		t.Fatalf("expected both claude-code and codex in scan, got %q", initialAgents)
	}

	// 2. Manual uninstall of codex marks disabled=true and excludes codex from subsequent local scans
	postJSON("/api/local/hooks/uninstall", `{"targets":["codex"]}`)
	polAfterDisable, _ := policy.LoadFrom(homeDir)
	if !polAfterDisable.IsAgentDisabled("codex") || polAfterDisable.IsAgentDisabled("claude-code") {
		t.Fatalf("expected codex disabled and claude-code enabled, got %+v", polAfterDisable.DisabledAgents)
	}

	afterDisableAgents := strings.Join(scanAgents(), ",")
	if !strings.Contains(afterDisableAgents, "claude-code") || strings.Contains(afterDisableAgents, "codex") {
		t.Fatalf("expected codex excluded after uninstall, got %q", afterDisableAgents)
	}

	// autoConnectDetectedAgents respects user's manual opt-out
	_ = srv.autoConnectDetectedAgents()
	afterReauto := strings.Join(scanAgents(), ",")
	if strings.Contains(afterReauto, "codex") {
		t.Fatalf("expected codex to remain disabled during autoConnect, got %q", afterReauto)
	}

	// 3. Re-installing codex clears disabled and restores local sessions
	postJSON("/api/local/hooks/install", `{"targets":["codex"]}`)
	afterEnableAgents := strings.Join(scanAgents(), ",")
	if !strings.Contains(afterEnableAgents, "claude-code") || !strings.Contains(afterEnableAgents, "codex") {
		t.Fatalf("expected both claude-code and codex restored after install, got %q", afterEnableAgents)
	}
}

func TestHandleAuthExchangeDeepLinkAndIdempotency(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	if err := os.MkdirAll(filepath.Join(userHome, ".claude", "projects"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := policy.EnsureFrontendInitialized(homeDir); err != nil {
		t.Fatal(err)
	}

	var consumed atomic.Bool
	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/auth/cli/exchange":
			var body struct {
				ExchangeCode string `json:"exchange_code"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body.ExchangeCode == "AF-GOOD-2026" {
				if consumed.CompareAndSwap(false, true) {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"status": "approved",
						"config": map[string]any{
							"api_key":         "mr_pat_dl_secret",
							"org":             "geekcloud",
							"enterprise_name": "极客云",
							"employee": map[string]any{
								"id":   "emp-88",
								"name": "李明",
							},
						},
					})
					return
				}
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": "consumed",
					"error":  "该授权码已被使用",
				})
				return
			}
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "not_found", "error": "授权码无效或已失效"})
		case "/api/auth/me":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"authenticated":  true,
				"login_required": true,
				"user": map[string]any{
					"display_name": "李明",
					"enterprise_id": "ent-gc",
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer remoteSrv.Close()

	_ = config.Save(homeDir, config.Config{ServerURL: remoteSrv.URL})
	mockTr := &mockTray{}
	srv, ts := newTestServer(t, homeDir, userHome, mockTr)

	postReq := func(path string, body map[string]any) (int, map[string]any) {
		t.Helper()
		raw, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, ts.URL+path, bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Local-Token", srv.Token())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// 1. DeepLink agentflow://auth/callback?exchange_code=AF-GOOD-2026 imports credentials, sets OnboardingCompleted, connects detected Claude, and opens main window
	code, dlOut := postReq("/api/local/deeplink", map[string]any{
		"url": "agentflow://auth/callback?exchange_code=AF-GOOD-2026",
	})
	if code != http.StatusOK || dlOut["connected"] != true || dlOut["action"] != "auth" {
		t.Fatalf("deeplink callback failed: code=%d out=%v", code, dlOut)
	}
	cfgAfter, _ := config.LoadFrom(homeDir)
	if cfgAfter.APIKey != "mr_pat_dl_secret" || cfgAfter.Employee.ID != "emp-88" {
		t.Fatalf("unexpected saved config: %+v", cfgAfter)
	}
	polAfter, _ := policy.LoadFrom(homeDir)
	if !polAfter.OnboardingCompleted {
		t.Fatalf("expected OnboardingCompleted=true after deeplink exchange")
	}
	dtos := srv.doctorDTOs()
	claudeInstalled := false
	for _, d := range dtos {
		if d.Target == installer.TargetClaude && d.Installed {
			claudeInstalled = true
		}
	}
	if !claudeInstalled {
		t.Fatalf("expected detected claude-code auto-connected on auth completion, got %+v", dtos)
	}

	// 2. Subsequent manual /api/local/auth/exchange with the same consumed code is handled idempotently when already authenticated within 60s
	code2, exOut := postReq("/api/local/auth/exchange", map[string]any{
		"exchange_code": "AF-GOOD-2026",
	})
	if code2 != http.StatusOK || exOut["already_authenticated"] != true || exOut["connected"] != true {
		t.Fatalf("expected idempotent 200 already_authenticated, got code=%d out=%v", code2, exOut)
	}

	// 3. Invalid code still returns 400 error
	codeBad, _ := postReq("/api/local/auth/exchange", map[string]any{
		"exchange_code": "AF-0000-0000",
	})
	if codeBad != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid code, got %d", codeBad)
	}

	// 4. Tab deep link brings window to tab
	codeTab, tabOut := postReq("/api/local/deeplink", map[string]any{
		"url": "agentflow://open?tab=sessions",
	})
	if codeTab != http.StatusOK || tabOut["tab"] != "sessions" {
		t.Fatalf("unexpected tab deeplink output: code=%d out=%v", codeTab, tabOut)
	}
}

func TestHandleUpdateCheckAttachesReleaseNotesAndFailsOpen(t *testing.T) {
	homeDir := t.TempDir()
	platformKey, filename, err := updater.DesktopPlatformFor(runtime.GOOS, runtime.GOARCH)
	if err != nil {
		t.Fatalf("unsupported test platform: %v", err)
	}

	var notesAvailable atomic.Bool
	notesAvailable.Store(true)
	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/downloads/manifest.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"version": "0.2.20",
				"binaries": map[string]any{
					platformKey: map[string]any{
						"filename": filename,
						"url":      "/downloads/" + filename,
						"size":     1024,
					},
				},
			})
		case "/api/release-notes":
			if !notesAvailable.Load() {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"latest_version": "0.2.20",
				"releases": []map[string]any{
					{
						"version": "0.2.20",
						"date":    "2026-12-09",
						"tag":     "v0.2.20",
						"summary": "桌面端体验与更新日志测试版本",
						"highlights": []map[string]any{
							{"type": "feat", "text": "新增版本更新日志展示"},
						},
					},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer remoteSrv.Close()

	cfg := config.Config{ServerURL: remoteSrv.URL}
	if err := config.Save(homeDir, cfg); err != nil {
		t.Fatal(err)
	}

	srv, err := NewServer(Options{
		HomeDir: homeDir,
		Version: "0.2.19",
	})
	if err != nil {
		t.Fatal(err)
	}
	srv.updater.httpClient = remoteSrv.Client()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	getUpdate := func() (int, map[string]any) {
		t.Helper()
		req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/local/update/check", nil)
		req.Header.Set("X-Local-Token", srv.Token())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// 1. Returns matching release_notes when available
	code1, out1 := getUpdate()
	if code1 != http.StatusOK || out1["ok"] != true {
		t.Fatalf("expected 200 ok, got %d %v", code1, out1)
	}
	chk1, _ := out1["check"].(map[string]any)
	if chk1["has_update"] != true || chk1["remote_version"] != "0.2.20" {
		t.Fatalf("unexpected check payload: %v", chk1)
	}
	rn1, _ := out1["release_notes"].(map[string]any)
	if rn1 == nil || rn1["version"] != "0.2.20" || rn1["summary"] != "桌面端体验与更新日志测试版本" {
		t.Fatalf("expected matching release_notes attached, got %v", out1["release_notes"])
	}

	// 2. Fail-open when /api/release-notes returns 404
	notesAvailable.Store(false)
	code2, out2 := getUpdate()
	if code2 != http.StatusOK || out2["ok"] != true {
		t.Fatalf("expected fail-open 200 when release notes 404, got %d %v", code2, out2)
	}
	if _, exists := out2["release_notes"]; exists {
		t.Fatalf("expected release_notes omitted when server returns 404, got %v", out2["release_notes"])
	}
}

func TestExecuteHookDoesNotMarkDeniedOrPendingAsSynced(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 12, 9, 14, 0, 0, 0, time.UTC)

	pol := policy.Policy{
		FrontendEnabled: true,
		UploadMode:      policy.ModeAsk,
		ProjectRules: []policy.ProjectRule{
			{Path: "/work/deny-proj", ProjectKey: "deny-proj", Decision: policy.DecisionDeny},
		},
	}
	if err := policy.Save(homeDir, pol); err != nil {
		t.Fatal(err)
	}

	deps := CLIDeps{
		HomeDir:       homeDir,
		UserHome:      userHome,
		NotifyConsent: func(homeDir, sessionKey, title, projectPath string) error { return nil },
		Now:           func() time.Time { return now },
	}

	// 1. WorkBuddy pending session in Ask mode: TurnCount=1, SyncedTurns=0
	var outPending, errPending bytes.Buffer
	code := ExecuteHookCommand(
		[]string{"--agent", "workbuddy", "--event", "UserPromptSubmit"},
		strings.NewReader(`{"session_id":"wb-pending-1","cwd":"/work/WorkBuddy/2026-12-09-14-00-00","prompt":"hi"}`),
		&outPending,
		&errPending,
		deps,
	)
	if code != 0 {
		t.Fatalf("ExecuteHookCommand pending exit=%d stderr=%s", code, errPending.String())
	}

	stStore, err := state.NewStore(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	stPend, err := stStore.Load(model.AgentWorkBuddy, "wb-pending-1")
	if err != nil {
		t.Fatal(err)
	}
	if stPend.TurnCount != 1 || stPend.SyncedTurns == nil || *stPend.SyncedTurns != 0 {
		t.Fatalf("expected pending session TurnCount=1 and *SyncedTurns=0, got %+v (ptr=%v)", stPend, stPend.SyncedTurns)
	}

	// 2. Denied project session: TurnCount=1, SyncedTurns=0
	var outDeny, errDeny bytes.Buffer
	code = ExecuteHookCommand(
		[]string{"--agent", "claude-code", "--event", "UserPromptSubmit"},
		strings.NewReader(`{"session_id":"cl-deny-1","cwd":"/work/deny-proj","prompt":"secret"}`),
		&outDeny,
		&errDeny,
		deps,
	)
	if code != 0 {
		t.Fatalf("ExecuteHookCommand deny exit=%d stderr=%s", code, errDeny.String())
	}
	stDeny, err := stStore.Load(model.AgentClaude, "cl-deny-1")
	if err != nil {
		t.Fatal(err)
	}
	if stDeny.TurnCount != 1 || stDeny.SyncedTurns == nil || *stDeny.SyncedTurns != 0 {
		t.Fatalf("expected denied session TurnCount=1 and *SyncedTurns=0, got %+v", stDeny)
	}

	// 3. Resolving pending as allow updates *SyncedTurns=1, then remote delete resets *SyncedTurns=0
	q, err := queue.New(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := policy.ResolvePendingSession(homeDir, "workbuddy:wb-pending-1", true, "", q, now); err != nil {
		t.Fatalf("ResolvePendingSession failed: %v", err)
	}
	stAllowed, err := stStore.Load(model.AgentWorkBuddy, "wb-pending-1")
	if err != nil {
		t.Fatal(err)
	}
	if stAllowed.SyncedTurns == nil || *stAllowed.SyncedTurns != 1 {
		t.Fatalf("expected allowed pending session *SyncedTurns=1, got %+v", stAllowed)
	}

	srv, err := NewServer(Options{HomeDir: homeDir, Version: "0.2.20"})
	if err != nil {
		t.Fatal(err)
	}
	srv.markRemoteSessionsDeleted([]string{"workbuddy:wb-pending-1"})
	stDeleted, err := stStore.Load(model.AgentWorkBuddy, "wb-pending-1")
	if err != nil {
		t.Fatal(err)
	}
	if stDeleted.SyncedTurns == nil || *stDeleted.SyncedTurns != 0 {
		t.Fatalf("expected remotely deleted session *SyncedTurns reset to 0, got %+v", stDeleted)
	}
}

func TestSyncScanSingleflightDeduplicatesConcurrentRequests(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)

	clPath := filepath.Join(userHome, ".claude", "projects", "sf-proj", "sf-1.jsonl")
	if err := os.MkdirAll(filepath.Dir(clPath), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(clPath, []byte(strings.Join([]string{
		`{"type":"user","sessionId":"sf-1","cwd":"/work/sf-proj","timestamp":"2026-12-10T10:00:00Z","message":{"content":"Hello"}}`,
		`{"type":"assistant","timestamp":"2026-12-10T10:01:00Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":10,"output_tokens":5},"content":[{"type":"text","text":"Hi"}]}}`,
	}, "\n")+"\n"), 0o644)

	srv, err := NewServer(Options{
		HomeDir:  homeDir,
		UserHome: userHome,
		Now:      func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Pre-seed an inflight entry matching the exact key for 7-day scan to prove waiters join it without running a duplicate scan.
	probeOpts := syncer.ScanOptions{Days: 7, TzOffsetMin: -480}
	sfKey := scanSingleflightKey(probeOpts)
	leader := &inflightScan{
		done: make(chan struct{}),
		res: syncer.ScanResult{
			StartDate: "2026-12-04",
			EndDate:   "2026-12-10",
			Days:      7,
			Total:     99,
			ByAgent:   map[string]int{"claude-code": 99},
			Projects:  []string{"coalesced"},
			Sessions:  []syncer.LocalSessionItem{},
		},
	}
	srv.scanInflightMu.Lock()
	srv.scanInflight = map[string]*inflightScan{sfKey: leader}
	srv.scanInflightMu.Unlock()

	var wg sync.WaitGroup
	results := make([]int, 4)
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/local/sync/scan", strings.NewReader(`{"days":7,"tz_offset":-480}`))
			req.Header.Set("X-Local-Token", srv.Token())
			req.Header.Set("Content-Type", "application/json")
			resp, reqErr := http.DefaultClient.Do(req)
			if reqErr != nil {
				t.Errorf("scan request %d failed: %v", idx, reqErr)
				return
			}
			defer resp.Body.Close()
			var out map[string]any
			_ = json.NewDecoder(resp.Body).Decode(&out)
			if tot, ok := out["total"].(float64); ok {
				results[idx] = int(tot)
			}
		}(i)
	}
	time.Sleep(40 * time.Millisecond)
	close(leader.done)
	wg.Wait()

	for i, tot := range results {
		if tot != 99 {
			t.Fatalf("waiter %d did not coalesce onto inflight scan: got total=%d want 99", i, tot)
		}
	}

	// 2. Clean inflight map and run real concurrent requests end-to-end.
	srv.scanInflightMu.Lock()
	delete(srv.scanInflight, sfKey)
	srv.scanInflightMu.Unlock()

	wg = sync.WaitGroup{}
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/local/sync/scan", strings.NewReader(`{"days":7,"tz_offset":-480}`))
			req.Header.Set("X-Local-Token", srv.Token())
			req.Header.Set("Content-Type", "application/json")
			resp, reqErr := http.DefaultClient.Do(req)
			if reqErr != nil {
				t.Errorf("real scan %d failed: %v", idx, reqErr)
				return
			}
			defer resp.Body.Close()
			var out map[string]any
			_ = json.NewDecoder(resp.Body).Decode(&out)
			if resp.StatusCode != http.StatusOK || int(out["total"].(float64)) != 1 {
				t.Errorf("unexpected real scan %d result: status=%d out=%v", idx, resp.StatusCode, out)
			}
		}(i)
	}
	wg.Wait()
}

func TestFirstLaunchAutoConnectAndInitial30dSync(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	nowFn := func() time.Time { return now }

	seedClaudeAndCodex := func(t *testing.T, userHome string) {
		t.Helper()
		clRecent := filepath.Join(userHome, ".claude", "projects", "proj-gui", "cl-recent.jsonl")
		if err := os.MkdirAll(filepath.Dir(clRecent), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(clRecent, []byte(strings.Join([]string{
			`{"type":"user","sessionId":"cl-recent","cwd":"/work/proj-gui","timestamp":"2026-12-10T10:00:00Z","message":{"content":"Recent Claude"}}`,
			`{"type":"assistant","timestamp":"2026-12-10T10:01:00Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":40,"output_tokens":10},"content":[{"type":"text","text":"Reply Claude"}]}}`,
		}, "\n")+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}

		clOld := filepath.Join(userHome, ".claude", "projects", "proj-gui", "cl-too-old.jsonl")
		if err := os.WriteFile(clOld, []byte(strings.Join([]string{
			`{"type":"user","sessionId":"cl-too-old","cwd":"/work/proj-gui","timestamp":"2026-09-01T10:00:00Z","message":{"content":"Old Claude"}}`,
			`{"type":"assistant","timestamp":"2026-09-01T10:01:00Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":10,"output_tokens":5},"content":[{"type":"text","text":"Old Reply"}]}}`,
		}, "\n")+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		oldMT := now.Add(-60 * 24 * time.Hour)
		_ = os.Chtimes(clOld, oldMT, oldMT)

		cxPath := filepath.Join(userHome, ".codex", "sessions", "2026", "12", "12", "rollout-cx-recent.jsonl")
		if err := os.MkdirAll(filepath.Dir(cxPath), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(cxPath, []byte(strings.Join([]string{
			`{"type":"session_meta","payload":{"id":"cx-recent","cwd":"/work/proj-gui"}}`,
			`{"type":"event_msg","timestamp":"2026-12-12T10:00:00Z","payload":{"type":"user_message","message":"Recent Codex"}}`,
			`{"type":"event_msg","timestamp":"2026-12-12T10:00:05Z","payload":{"type":"agent_message","message":"Reply Codex"}}`,
		}, "\n")+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	waitCond := func(t *testing.T, timeout time.Duration, cond func() bool, msg string) {
		t.Helper()
		deadline := time.Now().Add(timeout)
		for time.Now().Before(deadline) {
			if cond() {
				return
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for %s", msg)
	}

	t.Run("fresh launch auto-connects tools then syncs 30d history upon login", func(t *testing.T) {
		homeDir := t.TempDir()
		userHome := t.TempDir()
		seedClaudeAndCodex(t, userHome)
		if _, err := policy.EnsureFrontendInitialized(homeDir); err != nil {
			t.Fatal(err)
		}

		var mu sync.Mutex
		uploadedSessions := map[string]bool{}
		remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/api/v1/events/batch" {
				var req model.BatchRequest
				_ = json.NewDecoder(r.Body).Decode(&req)
				mu.Lock()
				for _, ev := range req.Events {
					uploadedSessions[string(ev.AgentType)+":"+ev.SessionID] = true
				}
				mu.Unlock()
				_ = json.NewEncoder(w).Encode(map[string]any{"accepted": len(req.Events)})
				return
			}
			w.WriteHeader(http.StatusNotFound)
		}))
		defer remoteSrv.Close()

		srv, err := NewServer(Options{
			HomeDir:  homeDir,
			UserHome: userHome,
			Tray:     &mockTray{},
			Now:      nowFn,
		})
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		if err := srv.Start(ctx); err != nil {
			t.Fatal(err)
		}
		defer func() {
			cancel()
			shutCtx, shutCancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer shutCancel()
			_ = srv.Shutdown(shutCtx)
		}()

		// 1. Before login: detected tools are auto-connected on first launch, InitialConnectDone=true, no uploads yet.
		waitCond(t, 5*time.Second, func() bool {
			p, _ := policy.LoadFrom(homeDir)
			return p.InitialConnectDone
		}, "InitialConnectDone=true on startup")

		dtos := srv.doctorDTOs()
		installed := map[installer.Target]bool{}
		for _, d := range dtos {
			installed[d.Target] = d.Installed
		}
		if !installed[installer.TargetClaude] || !installed[installer.TargetCodex] {
			t.Fatalf("expected both claude-code and codex auto-connected on fresh startup, got %+v", dtos)
		}
		mu.Lock()
		beforeCount := len(uploadedSessions)
		mu.Unlock()
		if beforeCount != 0 {
			t.Fatalf("expected 0 uploads while unauthenticated, got %d", beforeCount)
		}

		// 2. Complete auth -> automatically triggers 30d sync of all tools and records InitialSyncAt.
		if _, err := srv.completeAuthConfig(authcli.Result{
			Config: config.Config{
				ServerURL: remoteSrv.URL,
				APIKey:    "mr_pat_first_login",
				Org:       "acme",
				Employee:  model.Employee{ID: "emp-1", Name: "Alice"},
			},
		}); err != nil {
			t.Fatalf("completeAuthConfig failed: %v", err)
		}

		waitCond(t, 8*time.Second, func() bool {
			c, _ := config.LoadFrom(homeDir)
			st := srv.getInitialSyncStatus()
			return c.InitialSyncAt != "" && !st.Running && st.Completed
		}, "initial 30d sync completion after login")

		mu.Lock()
		gotClaude := uploadedSessions["claude-code:cl-recent"]
		gotCodex := uploadedSessions["codex:cx-recent"]
		gotOld := uploadedSessions["claude-code:cl-too-old"]
		mu.Unlock()
		if !gotClaude || !gotCodex || gotOld {
			t.Fatalf("unexpected uploaded sessions after login sync: claude=%v codex=%v old=%v", gotClaude, gotCodex, gotOld)
		}
	})

	t.Run("upgrading logged-in user without InitialSyncAt connects enabled tools and syncs once", func(t *testing.T) {
		homeDir := t.TempDir()
		userHome := t.TempDir()
		seedClaudeAndCodex(t, userHome)
		if err := policy.Save(homeDir, policy.Policy{
			FrontendEnabled: true,
			UploadMode:      policy.ModeAuto,
			DisabledAgents:  []string{"codex"},
		}); err != nil {
			t.Fatal(err)
		}

		var uploadCalls atomic.Int32
		var mu sync.Mutex
		uploadedSessions := map[string]bool{}
		remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/api/v1/events/batch" {
				uploadCalls.Add(1)
				var req model.BatchRequest
				_ = json.NewDecoder(r.Body).Decode(&req)
				mu.Lock()
				for _, ev := range req.Events {
					uploadedSessions[string(ev.AgentType)+":"+ev.SessionID] = true
				}
				mu.Unlock()
				_ = json.NewEncoder(w).Encode(map[string]any{"accepted": len(req.Events)})
				return
			}
			w.WriteHeader(http.StatusNotFound)
		}))
		defer remoteSrv.Close()

		if err := config.Save(homeDir, config.Config{
			ServerURL: remoteSrv.URL,
			APIKey:    "mr_pat_upgrade_user",
			Org:       "acme",
			Employee:  model.Employee{ID: "emp-2", Name: "Bob"},
		}); err != nil {
			t.Fatal(err)
		}

		// Launch 1: already logged in, InitialSyncAt == "" -> connects claude (not disabled codex) and uploads cl-recent.
		srv1, err := NewServer(Options{HomeDir: homeDir, UserHome: userHome, Tray: &mockTray{}, Now: nowFn})
		if err != nil {
			t.Fatal(err)
		}
		ctx1, cancel1 := context.WithCancel(context.Background())
		if err := srv1.Start(ctx1); err != nil {
			t.Fatal(err)
		}
		waitCond(t, 8*time.Second, func() bool {
			c, _ := config.LoadFrom(homeDir)
			st := srv1.getInitialSyncStatus()
			return c.InitialSyncAt != "" && !st.Running && st.Completed
		}, "upgrade user initial 30d sync")
		cancel1()
		shutCtx1, shutCancel1 := context.WithTimeout(context.Background(), 3*time.Second)
		_ = srv1.Shutdown(shutCtx1)
		shutCancel1()

		mu.Lock()
		if !uploadedSessions["claude-code:cl-recent"] || uploadedSessions["codex:cx-recent"] {
			mu.Unlock()
			t.Fatalf("expected only claude-code uploaded (codex disabled), got %+v", uploadedSessions)
		}
		mu.Unlock()

		// Launch 2: InitialSyncAt is already set -> must NOT re-trigger initial sync.
		callsBeforeSecond := uploadCalls.Load()
		srv2, err := NewServer(Options{HomeDir: homeDir, UserHome: userHome, Tray: &mockTray{}, Now: nowFn})
		if err != nil {
			t.Fatal(err)
		}
		ctx2, cancel2 := context.WithCancel(context.Background())
		if err := srv2.Start(ctx2); err != nil {
			t.Fatal(err)
		}
		time.Sleep(150 * time.Millisecond)
		cancel2()
		shutCtx2, shutCancel2 := context.WithTimeout(context.Background(), 3*time.Second)
		_ = srv2.Shutdown(shutCtx2)
		shutCancel2()

		if uploadCalls.Load() != callsBeforeSecond {
			t.Fatalf("expected no uploads on subsequent restart with InitialSyncAt set, got before=%d after=%d", callsBeforeSecond, uploadCalls.Load())
		}
	})

	t.Run("manual upload mode skips initial auto-sync", func(t *testing.T) {
		homeDir := t.TempDir()
		userHome := t.TempDir()
		seedClaudeAndCodex(t, userHome)
		if err := policy.Save(homeDir, policy.Policy{
			FrontendEnabled: true,
			UploadMode:      policy.ModeManual,
		}); err != nil {
			t.Fatal(err)
		}
		var uploadCalls atomic.Int32
		remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/api/v1/events/batch" {
				uploadCalls.Add(1)
			}
			w.WriteHeader(http.StatusOK)
		}))
		defer remoteSrv.Close()

		if err := config.Save(homeDir, config.Config{
			ServerURL: remoteSrv.URL,
			APIKey:    "mr_pat_manual_mode",
			Employee:  model.Employee{ID: "emp-3"},
		}); err != nil {
			t.Fatal(err)
		}

		srv, err := NewServer(Options{HomeDir: homeDir, UserHome: userHome, Tray: &mockTray{}, Now: nowFn})
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		if err := srv.Start(ctx); err != nil {
			t.Fatal(err)
		}
		waitCond(t, 5*time.Second, func() bool {
			p, _ := policy.LoadFrom(homeDir)
			return p.InitialConnectDone
		}, "InitialConnectDone in manual mode")
		time.Sleep(100 * time.Millisecond)
		cancel()
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 3*time.Second)
		_ = srv.Shutdown(shutCtx)
		shutCancel()

		c, _ := config.LoadFrom(homeDir)
		if uploadCalls.Load() != 0 || c.InitialSyncAt != "" {
			t.Fatalf("expected manual mode to skip initial auto-sync, uploads=%d initialSyncAt=%q", uploadCalls.Load(), c.InitialSyncAt)
		}
	})
}

func TestLanguageAPIOfflinePersistencePendingDetailAndAuthPreservation(t *testing.T) {
	t.Setenv(config.EnvLanguage, "")
	t.Cleanup(func() { i18n.SetPreference("") })

	homeDir := t.TempDir()
	userHome := t.TempDir()

	var healthHits atomic.Int32
	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/health" {
			healthHits.Add(1)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "version": "0.2.20"})
	}))
	defer remoteSrv.Close()

	if err := config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_pat_lang_test",
	}); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	if _, _, err := policy.StagePendingEvent(homeDir, model.Event{
		EventUID:  "evt-lang-1",
		SessionID: "sess-lang-1",
		AgentType: model.AgentClaude,
		HookEvent: model.EventPromptSubmit,
		Project:   model.Project{Key: "proj", Name: "proj", WorkspacePath: "/tmp/proj"},
		Prompt:    "test prompt",
		Timestamp: now.Format(time.RFC3339),
	}, now); err != nil {
		t.Fatal(err)
	}

	mt := &mockTray{}
	srv, ts := newTestServer(t, homeDir, userHome, mt)

	doReq := func(method, path string, body any) (int, map[string]any) {
		t.Helper()
		var rBody io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rBody = bytes.NewReader(b)
		}
		req, err := http.NewRequest(method, ts.URL+path, rBody)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-Local-Token", srv.Token())
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// 1. Initial /api/local/status and /api/local/pending/detail expose language + resolved_language.
	code, stBody := doReq(http.MethodGet, "/api/local/status", nil)
	if code != http.StatusOK || stBody["language"] != "" || (stBody["resolved_language"] != "zh-CN" && stBody["resolved_language"] != "en") {
		t.Fatalf("unexpected initial status language fields: code=%d body=%v", code, stBody)
	}
	code, pdBody := doReq(http.MethodGet, "/api/local/pending/detail?session_key=claude-code:sess-lang-1", nil)
	if code != http.StatusOK || pdBody["language"] != "" || (pdBody["resolved_language"] != "zh-CN" && pdBody["resolved_language"] != "en") {
		t.Fatalf("unexpected pending/detail language fields: code=%d body=%v", code, pdBody)
	}

	// Reset health hits counter after status call, then test /api/local/language works completely offline (0 remote probes).
	healthHits.Store(0)

	// Invalid language -> HTTP 400.
	code, _ = doReq(http.MethodPost, "/api/local/language", map[string]any{"language": "fr"})
	if code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid language, got %d", code)
	}

	// POST -> en.
	code, res := doReq(http.MethodPost, "/api/local/language", map[string]any{"language": "en"})
	if code != http.StatusOK || res["ok"] != true || res["language"] != "en" || res["resolved_language"] != "en" {
		t.Fatalf("POST /api/local/language en failed: code=%d body=%v", code, res)
	}
	if healthHits.Load() != 0 {
		t.Fatalf("expected zero remote health probes during /api/local/language, got %d", healthHits.Load())
	}

	// PUT -> zh-CN.
	code, res = doReq(http.MethodPut, "/api/local/language", map[string]any{"language": "zh-CN"})
	if code != http.StatusOK || res["language"] != "zh-CN" || res["resolved_language"] != "zh-CN" {
		t.Fatalf("PUT /api/local/language zh-CN failed: code=%d body=%v", code, res)
	}

	// POST -> en again to verify persistence across completeAuthConfig and logout.
	code, res = doReq(http.MethodPost, "/api/local/language", map[string]any{"language": "en"})
	if code != http.StatusOK || res["resolved_language"] != "en" {
		t.Fatalf("POST en failed: code=%d body=%v", code, res)
	}

	mt.mu.Lock()
	lastTray := mt.states[len(mt.states)-1]
	mt.mu.Unlock()
	if lastTray.Language != "en" {
		t.Fatalf("expected tray UpdateState Language=en, got %+v", lastTray)
	}

	// completeAuthConfig and logout preserve Language="en".
	if _, err := srv.completeAuthConfig(authcli.Result{
		Config: config.Config{
			ServerURL: remoteSrv.URL,
			APIKey:    "mr_pat_new",
			Org:       "geekcloud",
		},
	}); err != nil {
		t.Fatalf("completeAuthConfig failed: %v", err)
	}
	afterLogin, _ := config.LoadFileFrom(homeDir)
	if afterLogin.Language != "en" {
		t.Fatalf("expected completeAuthConfig to preserve Language=en, got %q", afterLogin.Language)
	}

	code, _ = doReq(http.MethodPost, "/api/local/auth/logout", map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("logout failed: %d", code)
	}
	afterLogout, _ := config.LoadFileFrom(homeDir)
	if afterLogout.Language != "en" {
		t.Fatalf("expected logout to preserve Language=en, got %q", afterLogout.Language)
	}

	// POST -> auto clears saved Language while honoring env fallback.
	t.Setenv(config.EnvLanguage, "en")
	code, res = doReq(http.MethodPost, "/api/local/language", map[string]any{"language": "auto"})
	if code != http.StatusOK || res["language"] != "" || res["resolved_language"] != "en" {
		t.Fatalf("POST auto failed: code=%d body=%v", code, res)
	}
	if _, pdBody2 := doReq(http.MethodGet, "/api/local/pending/detail?session_key=claude-code:sess-lang-1", nil); pdBody2["language"] != "" || pdBody2["resolved_language"] != "en" {
		t.Fatalf("pending/detail after auto mismatch: %v", pdBody2)
	}
}

func TestMCPHTTPHandlersAndReLoginSync(t *testing.T) {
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

	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer remoteSrv.Close()

	srv, ts := newTestServer(t, homeDir, userHome, &mockTray{})

	doHTTP := func(method, path string, body any) (int, map[string]any, string) {
		var bodyReader io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			bodyReader = bytes.NewReader(b)
		}
		req, err := http.NewRequest(method, ts.URL+path, bodyReader)
		if err != nil {
			t.Fatalf("NewRequest %s %s: %v", method, path, err)
		}
		req.Header.Set("X-Local-Token", "test-local-token-abc123")
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s failed: %v", method, path, err)
		}
		defer resp.Body.Close()
		rawBytes, _ := io.ReadAll(resp.Body)
		rawText := string(rawBytes)
		var decoded map[string]any
		_ = json.Unmarshal(rawBytes, &decoded)
		return resp.StatusCode, decoded, rawText
	}

	// Unauthenticated MCP install must return HTTP 400.
	code, _, _ := doHTTP(http.MethodPost, "/api/local/mcp/install", map[string]any{"targets": []string{"claude-code"}})
	if code != http.StatusBadRequest {
		t.Fatalf("expected 400 before login, got %d", code)
	}

	// Save authenticated config.
	if err := config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_pat_secret_123",
		Org:       "demo",
		Employee:  model.Employee{ID: "emp-1", Name: "Tester"},
	}); err != nil {
		t.Fatal(err)
	}

	// /api/local/status & /api/local/mcp/status include mcp_targets and never leak APIKey.
	code, statusBody, statusRaw := doHTTP(http.MethodGet, "/api/local/status", nil)
	if code != http.StatusOK || statusBody["mcp_targets"] == nil {
		t.Fatalf("expected mcp_targets in /api/local/status: code=%d body=%v", code, statusBody)
	}
	if strings.Contains(statusRaw, "mr_pat_secret_123") {
		t.Fatalf("/api/local/status leaked APIKey!")
	}

	code, mcpBody, mcpRaw := doHTTP(http.MethodGet, "/api/local/mcp/status", nil)
	if code != http.StatusOK || mcpBody["has_token"] != true {
		t.Fatalf("unexpected /api/local/mcp/status: code=%d body=%v", code, mcpBody)
	}
	if strings.Contains(mcpRaw, "mr_pat_secret_123") {
		t.Fatalf("/api/local/mcp/status leaked APIKey!")
	}

	// Install MCP for claude-code with dismiss_prompt=true.
	code, installBody, _ := doHTTP(http.MethodPost, "/api/local/mcp/install", map[string]any{
		"targets":        []string{"claude-code"},
		"dismiss_prompt": true,
	})
	if code != http.StatusOK || installBody["ok"] != true {
		t.Fatalf("POST /api/local/mcp/install failed: code=%d body=%v", code, installBody)
	}
	claudeRaw, err := os.ReadFile(filepath.Join(userHome, ".claude.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(claudeRaw), remoteSrv.URL+"/mcp") || !strings.Contains(string(claudeRaw), "Bearer mr_pat_secret_123") {
		t.Fatalf("unexpected ~/.claude.json content:\n%s", string(claudeRaw))
	}
	pol, err := policy.LoadFrom(homeDir)
	if err != nil || !pol.MCPPromptDismissed {
		t.Fatalf("expected MCPPromptDismissed=true persisted, got pol=%+v err=%v", pol, err)
	}

	// PUT /api/local/policy toggles mcp_prompt_dismissed.
	code, polBody, _ := doHTTP(http.MethodPut, "/api/local/policy", map[string]any{
		"mcp_prompt_dismissed": false,
	})
	if code != http.StatusOK || polBody["ok"] != true {
		t.Fatalf("PUT /api/local/policy failed: code=%d body=%v", code, polBody)
	}
	if pol2, _ := policy.LoadFrom(homeDir); pol2.MCPPromptDismissed {
		t.Fatalf("expected mcp_prompt_dismissed=false after PUT, got %+v", pol2)
	}

	// completeAuthConfig with rotated token syncs installed ~/.claude.json and leaves unconfigured ~/.codex/config.toml untouched.
	if _, err := srv.completeAuthConfig(authcli.Result{
		Config: config.Config{
			ServerURL: remoteSrv.URL,
			APIKey:    "mr_pat_rotated_456",
			Org:       "demo",
			Employee:  model.Employee{ID: "emp-1", Name: "Tester"},
		},
	}); err != nil {
		t.Fatalf("completeAuthConfig failed: %v", err)
	}
	claudeRotated, _ := os.ReadFile(filepath.Join(userHome, ".claude.json"))
	if !strings.Contains(string(claudeRotated), "Bearer mr_pat_rotated_456") {
		t.Fatalf("expected ~/.claude.json rotated to mr_pat_rotated_456, got:\n%s", string(claudeRotated))
	}
	if codexBytes, rErr := os.ReadFile(filepath.Join(userHome, ".codex", "config.toml")); rErr == nil && strings.Contains(string(codexBytes), "agentflow") {
		t.Fatalf("expected unconfigured ~/.codex/config.toml to remain without agentflow MCP on re-login, got:\n%s", string(codexBytes))
	}

	// POST /api/local/mcp/test returns structured connectivity DTO keys.
	code, testBody, _ := doHTTP(http.MethodPost, "/api/local/mcp/test", map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("POST /api/local/mcp/test failed: code=%d body=%v", code, testBody)
	}
	for _, key := range []string{"ok", "connected", "configured", "endpoint"} {
		if _, ok := testBody[key]; !ok {
			t.Fatalf("missing key %q in /api/local/mcp/test response: %v", key, testBody)
		}
	}

	// POST /api/local/mcp/uninstall removes agentflow from ~/.claude.json.
	code, unBody, _ := doHTTP(http.MethodPost, "/api/local/mcp/uninstall", map[string]any{
		"targets": []string{"claude-code"},
	})
	if code != http.StatusOK || unBody["ok"] != true {
		t.Fatalf("POST /api/local/mcp/uninstall failed: code=%d body=%v", code, unBody)
	}
	claudeAfterUn, _ := os.ReadFile(filepath.Join(userHome, ".claude.json"))
	if strings.Contains(string(claudeAfterUn), "agentflow") {
		t.Fatalf("expected agentflow removed from ~/.claude.json:\n%s", string(claudeAfterUn))
	}
}

func TestRelayLaunchHandlersAndProjectResolution(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	projDir := filepath.Join(t.TempDir(), "ModelReporter")
	wsDir := filepath.Join(t.TempDir(), "fallback-ws")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(wsDir, 0o755); err != nil {
		t.Fatal(err)
	}

	pol := policy.Policy{
		ProjectRules: []policy.ProjectRule{
			{
				Path:        projDir,
				ProjectKey:  "org/modelreporter",
				ProjectName: "ModelReporter",
				Decision:    policy.DecisionAllow,
			},
		},
	}
	if err := policy.Save(homeDir, pol); err != nil {
		t.Fatal(err)
	}

	// Policy rule match takes precedence over workspace path.
	r1 := ResolveLocalProjectDir(pol, "org/modelreporter", "ModelReporter", wsDir)
	if r1.Source != "policy_rule" || r1.Dir != projDir || !r1.Exists {
		t.Fatalf("unexpected policy_rule resolution: %+v", r1)
	}
	// Workspace path fallback works when rule doesn't match.
	r2 := ResolveLocalProjectDir(pol, "org/other", "Other", wsDir)
	if r2.Source != "workspace_path" || r2.Dir != wsDir || !r2.Exists {
		t.Fatalf("unexpected workspace_path resolution: %+v", r2)
	}
	// No match still returns candidate_dirs.
	r3 := ResolveLocalProjectDir(pol, "org/missing", "Missing", filepath.Join(t.TempDir(), "nope"))
	if r3.Source != "none" || r3.Exists || len(r3.CandidateDirs) != 1 || r3.CandidateDirs[0] != projDir {
		t.Fatalf("unexpected none resolution: %+v", r3)
	}

	var ackHits atomic.Int32
	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/ack") && r.Method == http.MethodPost {
			ackHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/v1/shares/") && r.Method == http.MethodGet {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"share":{"id":"shr_demo","title":"Demo Relay","is_recipient":true,"mcp_prompt":"Use get_shared_session(share_id='shr_demo')"},"mcp_prompt":"Use get_shared_session(share_id='shr_demo')"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer remoteSrv.Close()

	if err := config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_pat_relay_test",
		Org:       "demo",
		Employee:  model.Employee{ID: "emp-1", Name: "Tester"},
	}); err != nil {
		t.Fatal(err)
	}

	origLaunch := relayLaunchFn
	defer func() { relayLaunchFn = origLaunch }()
	var gotReq assistant.RelayLaunchRequest
	relayLaunchFn = func(_ context.Context, req assistant.RelayLaunchRequest) (assistant.RelayLaunchResult, error) {
		gotReq = req
		return assistant.RelayLaunchResult{
			Agent:          req.Agent,
			AgentName:      assistant.EngineDisplayName(req.Agent),
			Mode:           "cli",
			Launcher:       "MockTerminal",
			ProjectDir:     req.ProjectDir,
			PromptFile:     filepath.Join(homeDir, "relay-prompts", "mock.txt"),
			PromptInjected: true,
		}, nil
	}

	_, ts := newTestServer(t, homeDir, userHome, &mockTray{})
	doHTTP := func(method, path string, body any) (int, map[string]any) {
		var bodyReader io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			bodyReader = bytes.NewReader(b)
		}
		req, err := http.NewRequest(method, ts.URL+path, bodyReader)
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
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// Options endpoint returns 5 targets and resolved project dir.
	code, optBody := doHTTP(http.MethodPost, "/api/local/relay/launch/options", map[string]any{
		"share_id":     "shr_demo",
		"project_key":  "org/modelreporter",
		"project_name": "ModelReporter",
	})
	if code != http.StatusOK || optBody["ok"] != true {
		t.Fatalf("POST /api/local/relay/launch/options failed: code=%d body=%v", code, optBody)
	}
	targetsArr, _ := optBody["targets"].([]any)
	if len(targetsArr) != 5 {
		t.Fatalf("expected 5 targets, got %d", len(targetsArr))
	}
	projMap, _ := optBody["project"].(map[string]any)
	if projMap["source"] != "policy_rule" || projMap["dir"] != projDir {
		t.Fatalf("unexpected resolved project: %v", projMap)
	}

	// Unsupported agent returns 400.
	code, _ = doHTTP(http.MethodPost, "/api/local/relay/launch", map[string]any{
		"agent": "unsupported-ide",
	})
	if code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unsupported agent, got %d", code)
	}

	// Valid launch auto-fetches prompt when omitted and triggers ack_on_launch.
	code, launchBody := doHTTP(http.MethodPost, "/api/local/relay/launch", map[string]any{
		"share_id":      "shr_demo",
		"agent":         "claude-code",
		"mode":          "cli",
		"project_dir":   projDir,
		"ack_on_launch": true,
	})
	if code != http.StatusOK || launchBody["ok"] != true || launchBody["acked"] != true || launchBody["prompt_injected"] != true {
		t.Fatalf("POST /api/local/relay/launch failed: code=%d body=%v", code, launchBody)
	}
	if gotReq.ProjectDir != projDir || !strings.Contains(gotReq.Prompt, "shr_demo") {
		t.Fatalf("unexpected launch request passed to runner: %+v", gotReq)
	}
	if ackHits.Load() != 1 {
		t.Fatalf("expected 1 remote ack hit, got %d", ackHits.Load())
	}
}

func TestKnowledgeAndGlobalSearchProxy(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()

	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/api/v1/search" && r.Method == http.MethodGet:
			_, _ = w.Write([]byte(`{"query":"fts5","search_engine":"fts5","knowledge":{"total":1,"items":[{"id":"kn_1","title":"FTS5 Guide","category":"sop","status":"active"}]},"events":{"total":1,"items":[{"event_uid":"e1","snippet":"fts5 hit"}]},"shares":{"total":0,"items":[]}}`))
		case r.URL.Path == "/api/v1/knowledge" && r.Method == http.MethodGet:
			_, _ = w.Write([]byte(`{"total":1,"search_engine":"fts5","items":[{"id":"kn_1","title":"FTS5 Guide","category":"sop","status":"active","can_manage":true}]}`))
		case r.URL.Path == "/api/v1/knowledge" && r.Method == http.MethodPost:
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"ok":true,"note":{"id":"kn_2","title":"New ADR","category":"decision","status":"active","can_manage":true}}`))
		case r.URL.Path == "/api/v1/knowledge/kn_2" && r.Method == http.MethodGet:
			_, _ = w.Write([]byte(`{"note":{"id":"kn_2","title":"New ADR","category":"decision","status":"active","can_manage":true}}`))
		case r.URL.Path == "/api/v1/knowledge/kn_2" && r.Method == http.MethodPatch:
			_, _ = w.Write([]byte(`{"ok":true,"note":{"id":"kn_2","title":"Updated ADR","category":"decision","status":"active","is_pinned":true,"can_manage":true}}`))
		case r.URL.Path == "/api/v1/knowledge/kn_2" && r.Method == http.MethodDelete:
			_, _ = w.Write([]byte(`{"ok":true,"id":"kn_2","archived":true}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer remoteSrv.Close()

	if err := config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_pat_kn_test",
		Org:       "demo",
		Employee:  model.Employee{ID: "emp-1", Name: "Tester"},
	}); err != nil {
		t.Fatal(err)
	}

	_, ts := newTestServer(t, homeDir, userHome, &mockTray{})
	doHTTP := func(method, path string, body any) (int, map[string]any) {
		var bodyReader io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			bodyReader = bytes.NewReader(b)
		}
		req, err := http.NewRequest(method, ts.URL+path, bodyReader)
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
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	code, sBody := doHTTP(http.MethodGet, "/api/local/remote/search?q=fts5&types=knowledge,events", nil)
	if code != http.StatusOK || sBody["search_engine"] != "fts5" {
		t.Fatalf("GET /api/local/remote/search failed: code=%d body=%v", code, sBody)
	}

	code, lBody := doHTTP(http.MethodGet, "/api/local/remote/knowledge?q=fts5", nil)
	if code != http.StatusOK || lBody["search_engine"] != "fts5" {
		t.Fatalf("GET /api/local/remote/knowledge failed: code=%d body=%v", code, lBody)
	}

	code, cBody := doHTTP(http.MethodPost, "/api/local/remote/knowledge", map[string]any{
		"title":    "New ADR",
		"category": "decision",
	})
	if code != http.StatusCreated || cBody["ok"] != true {
		t.Fatalf("POST /api/local/remote/knowledge failed: code=%d body=%v", code, cBody)
	}

	code, gBody := doHTTP(http.MethodGet, "/api/local/remote/knowledge/detail?id=kn_2", nil)
	if code != http.StatusOK || gBody["ok"] != true {
		t.Fatalf("GET /api/local/remote/knowledge/detail failed: code=%d body=%v", code, gBody)
	}

	code, pBody := doHTTP(http.MethodPatch, "/api/local/remote/knowledge/detail?id=kn_2", map[string]any{
		"title":     "Updated ADR",
		"is_pinned": true,
	})
	if code != http.StatusOK || pBody["ok"] != true {
		t.Fatalf("PATCH /api/local/remote/knowledge/detail failed: code=%d body=%v", code, pBody)
	}

	code, dBody := doHTTP(http.MethodDelete, "/api/local/remote/knowledge/detail?id=kn_2", nil)
	if code != http.StatusOK || dBody["ok"] != true {
		t.Fatalf("DELETE /api/local/remote/knowledge/detail failed: code=%d body=%v", code, dBody)
	}
}
