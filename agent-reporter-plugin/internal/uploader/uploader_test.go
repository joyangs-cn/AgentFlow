package uploader

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"modelreporter/agent-reporter/internal/config"
	"modelreporter/agent-reporter/internal/model"
	"modelreporter/agent-reporter/internal/queue"
)

func TestFlushQueueSuccessAndRetryPreservation(t *testing.T) {
	home := t.TempDir()
	q, err := queue.New(home)
	if err != nil {
		t.Fatal(err)
	}
	for _, uid := range []string{"evt-1", "evt-2", "evt-3"} {
		if _, err := q.Enqueue(model.Event{
			EventUID:  uid,
			AgentType: model.AgentClaude,
			HookEvent: model.EventTurnComplete,
		}); err != nil {
			t.Fatal(err)
		}
	}

	var failMode atomic.Bool
	failMode.Store(true)
	var authHeader string
	var received []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != eventsBatchPath || r.Method != http.MethodPost {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		authHeader = r.Header.Get("Authorization")
		if failMode.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("temporary outage"))
			return
		}
		var req model.BatchRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		for _, ev := range req.Events {
			received = append(received, ev.EventUID)
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	client := NewClient(config.Config{
		ServerURL: srv.URL,
		APIKey:    "my-ingest-token",
	})
	client.BatchSize = 2

	// First attempt fails -> all 3 files must remain in queue.
	resFail, err := FlushQueue(context.Background(), q, client)
	if err == nil {
		t.Fatalf("expected upload failure when server returns 503")
	}
	if resFail.Sent != 0 || resFail.Remaining != 3 {
		t.Fatalf("unexpected fail result: %+v", resFail)
	}
	if cnt, _ := q.Count(); cnt != 3 {
		t.Fatalf("queue count=%d, want 3 preserved for retry", cnt)
	}

	// Second attempt succeeds -> sends 2 batches (2 + 1), deletes all queue files.
	failMode.Store(false)
	resOK, err := FlushQueue(context.Background(), q, client)
	if err != nil {
		t.Fatalf("FlushQueue retry failed: %v", err)
	}
	if resOK.Sent != 3 || resOK.Remaining != 0 {
		t.Fatalf("unexpected ok result: %+v", resOK)
	}
	if authHeader != "Bearer my-ingest-token" {
		t.Fatalf("Authorization header=%q, want Bearer my-ingest-token", authHeader)
	}
	if len(received) != 3 {
		t.Fatalf("received %d events, want 3", len(received))
	}
	if cnt, _ := q.Count(); cnt != 0 {
		t.Fatalf("queue count=%d, want 0 after successful flush", cnt)
	}
}
