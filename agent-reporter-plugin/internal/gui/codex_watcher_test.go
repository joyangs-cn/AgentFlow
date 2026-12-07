package gui

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"modelreporter/agent-reporter/internal/installer"
	"modelreporter/agent-reporter/internal/model"
	"modelreporter/agent-reporter/internal/policy"
	"modelreporter/agent-reporter/internal/queue"
)

func TestCodexWatcherBaselinePromptPopupAndAllowedTurnEnqueue(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)

	tr := &mockTray{}
	srv, _ := NewServer(Options{
		HomeDir:              homeDir,
		UserHome:             userHome,
		Token:                "watch-test-token",
		Tray:                 tr,
		SkipPersistGUIConfig: true,
		Now:                  func() time.Time { return now },
	})
	if err := srv.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer srv.Shutdown(context.Background())

	// Seed ModeAsk policy + allow rule for /work/trusted-repo.
	pol := policy.Policy{
		FrontendEnabled:        true,
		UploadMode:             policy.ModeAsk,
		DefaultAllowProjectBox: true,
	}
	policy.UpsertProjectRule(&pol, policy.ProjectRule{
		Path:       "/work/trusted-repo",
		ProjectKey: "trusted-repo",
		Decision:   policy.DecisionAllow,
	})
	if err := policy.Save(homeDir, pol); err != nil {
		t.Fatal(err)
	}

	// Connect Codex target so watcher activates.
	if _, err := installer.Install(installer.Options{
		BinaryPath: "agent-reporter",
		HomeDir:    userHome,
		Targets:    []installer.Target{installer.TargetCodex},
	}); err != nil {
		t.Fatal(err)
	}

	dayDir := filepath.Join(userHome, ".codex", "sessions",
		fmt.Sprintf("%04d", now.Year()),
		fmt.Sprintf("%02d", int(now.Month())),
		fmt.Sprintf("%02d", now.Day()),
	)
	if err := os.MkdirAll(dayDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. Existing historical rollout file prior to startup must be snapshotted cleanly without firing.
	oldFile := filepath.Join(dayDir, "rollout-old.jsonl")
	oldContent := strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"codex-old-1","cwd":"/work/old-repo","model":"gpt-5-codex"}}`,
		`{"type":"event_msg","payload":{"type":"user_message","message":"Historical question"}}`,
		`{"type":"event_msg","payload":{"type":"agent_message","message":"Historical answer"}}`,
		`{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":100,"output_tokens":50,"total_tokens":150}}}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(oldFile, []byte(oldContent), 0o644); err != nil {
		t.Fatal(err)
	}

	w := newCodexWatcher(srv)
	w.pollOnce(context.Background())

	if pending, _ := policy.ListPendingSessions(homeDir); len(pending) != 0 {
		t.Fatalf("expected 0 pending sessions after baseline snapshot, got %+v", pending)
	}
	q, _ := queue.New(homeDir)
	if qItems, _ := q.List(); len(qItems) != 0 {
		t.Fatalf("expected 0 queued events after baseline snapshot, got %+v", qItems)
	}

	// 2. Append a new live prompt into an undecided repo -> stages pending & calls PopupConsent.
	liveAskFile := filepath.Join(dayDir, "rollout-ask.jsonl")
	askLines := strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"codex-live-ask","cwd":"/work/new-proj","model":"gpt-5-codex"}}`,
		`{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Explain this bug"}]}}`,
		`{"type":"event_msg","payload":{"type":"user_message","message":"Explain this bug"}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(liveAskFile, []byte(askLines), 0o644); err != nil {
		t.Fatal(err)
	}

	w.pollOnce(context.Background())

	pending, err := policy.ListPendingSessions(homeDir)
	if err != nil || len(pending) != 1 || pending[0].SessionID != "codex-live-ask" || pending[0].FirstPrompt != "Explain this bug" {
		t.Fatalf("expected 1 staged codex pending session, got %+v err=%v", pending, err)
	}
	// Wait briefly for goroutine tray.PopupConsent
	deadline := time.Now().Add(500 * time.Millisecond)
	for time.Now().Before(deadline) {
		tr.mu.Lock()
		nPopups := len(tr.popups)
		tr.mu.Unlock()
		if nPopups > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	tr.mu.Lock()
	if len(tr.popups) != 1 || tr.popups[0] != "codex:codex-live-ask" {
		t.Fatalf("expected mockTray.PopupConsent for codex:codex-live-ask, got %v", tr.popups)
	}
	tr.mu.Unlock()

	// 3. Trusted repo writes user prompt + assistant answer + token_count -> enqueues turn_complete cleanly.
	liveAllowFile := filepath.Join(dayDir, "rollout-allow.jsonl")
	allowLines := strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"codex-live-allow","cwd":"/work/trusted-repo","model":"gpt-5-codex"}}`,
		`{"type":"event_msg","payload":{"type":"user_message","message":"Refactor auth"}}`,
		`{"type":"event_msg","payload":{"type":"agent_message","message":"Refactored auth module"}}`,
		`{"type":"event_msg","payload":{"type":"token_count","info":{"model":"gpt-5-codex","total_token_usage":{"input_tokens":300,"output_tokens":120,"total_tokens":420}}}}`,
		`{"type":"event_msg","payload":{"type":"task_complete"}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(liveAllowFile, []byte(allowLines), 0o644); err != nil {
		t.Fatal(err)
	}

	w.pollOnce(context.Background())

	qItems, err := q.List()
	if err != nil || len(qItems) != 2 {
		t.Fatalf("expected 2 queued events (prompt_submit + turn_complete) for allowed codex session, got %d err=%v items=%+v", len(qItems), err, qItems)
	}
	var sawPrompt, sawTurn bool
	for _, it := range qItems {
		if it.Event.HookEvent == model.EventPromptSubmit && it.Event.Prompt == "Refactor auth" {
			sawPrompt = true
		}
		if it.Event.HookEvent == model.EventTurnComplete &&
			it.Event.ResponseSummary == "Refactored auth module" &&
			it.Event.Tokens.TotalTokens == 420 {
			sawTurn = true
		}
	}
	if !sawPrompt || !sawTurn {
		t.Fatalf("missing expected prompt/turn events: sawPrompt=%v sawTurn=%v items=%+v", sawPrompt, sawTurn, qItems)
	}
}
