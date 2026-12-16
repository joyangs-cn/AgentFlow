package tray

import (
	"context"
	"strings"
	"testing"
	"time"

	"modelreporter/agent-flow/internal/i18n"
)

func TestBuildAppURL(t *testing.T) {
	mainURL := buildAppURL("http://127.0.0.1:18765/", "tok123", "sync", "", "")
	if mainURL != "http://127.0.0.1:18765/?token=tok123#sync" {
		t.Fatalf("unexpected mainURL: %q", mainURL)
	}

	consentURL := buildConsentURL("http://127.0.0.1:18765", "tok123", "claude-code:abc/def")
	if !strings.Contains(consentURL, "token=tok123") ||
		!strings.Contains(consentURL, "view=consent") ||
		!strings.Contains(consentURL, "session_key=claude-code%3Aabc%2Fdef") {
		t.Fatalf("unexpected consentURL: %q", consentURL)
	}
}

func TestValidateAppURL(t *testing.T) {
	if _, err := validateAppURL(""); err == nil {
		t.Fatal("expected error for empty URL")
	}
	if _, err := validateAppURL("file:///etc/passwd"); err == nil {
		t.Fatal("expected error for non-http scheme")
	}
	got, err := validateAppURL(" http://127.0.0.1:18765/?token=abc ")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != "http://127.0.0.1:18765/?token=abc" {
		t.Fatalf("got %q", got)
	}
}

func TestFormatTrayTooltip(t *testing.T) {
	tipZH := formatTrayTooltip(State{
		PendingCount: 2,
		QueueCount:   5,
		UploadMode:   "ask",
		ServerOnline: true,
		Language:     i18n.LangZH,
	})
	for _, want := range []string{"在线", "策略:ask", "待确认:2", "队列:5"} {
		if !strings.Contains(tipZH, want) {
			t.Fatalf("zh tooltip %q missing %q", tipZH, want)
		}
	}

	pausedZH := formatTrayTooltip(State{Paused: true, UploadMode: "auto", Language: i18n.LangZH})
	if !strings.Contains(pausedZH, "已暂停") {
		t.Fatalf("expected paused indicator in %q", pausedZH)
	}

	tipEN := formatTrayTooltip(State{
		PendingCount: 2,
		QueueCount:   5,
		UploadMode:   "ask",
		ServerOnline: true,
		Language:     i18n.LangEN,
	})
	for _, want := range []string{"Online", "Mode:ask", "Pending:2", "Queue:5"} {
		if !strings.Contains(tipEN, want) {
			t.Fatalf("en tooltip %q missing %q", tipEN, want)
		}
	}

	pausedEN := formatTrayTooltip(State{Paused: true, UploadMode: "auto", Language: i18n.LangEN})
	if !strings.Contains(pausedEN, "Paused") {
		t.Fatalf("expected English paused indicator in %q", pausedEN)
	}
}

func TestControllerLifecycleAndStateUpdate(t *testing.T) {
	ctrl := New("http://127.0.0.1:18765", "secret", Callbacks{})
	if ctrl == nil {
		t.Fatal("New returned nil")
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- ctrl.Run(ctx)
	}()

	ctrl.UpdateState(State{
		PendingCount: 1,
		QueueCount:   3,
		UploadMode:   "ask",
		ServerOnline: true,
	})

	if err := ctrl.OpenAppWindow("javascript:alert(1)", 470, 390, true); err == nil {
		t.Fatal("expected error for javascript: URL")
	}

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Run returned error on cancel: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Run did not exit after context cancellation")
	}
}
