package queue

import (
	"os"
	"path/filepath"
	"testing"

	"modelreporter/agent-reporter/internal/model"
)

func TestQueueEnqueueListRemoveAndLock(t *testing.T) {
	home := t.TempDir()
	q, err := New(home)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}

	ev1 := model.Event{EventUID: "e1", AgentType: model.AgentClaude, HookEvent: model.EventTurnComplete}
	ev2 := model.Event{EventUID: "e2", AgentType: model.AgentCodex, HookEvent: model.EventTurnComplete}

	p1, err := q.Enqueue(ev1)
	if err != nil {
		t.Fatalf("Enqueue 1 failed: %v", err)
	}
	p2, err := q.Enqueue(ev2)
	if err != nil {
		t.Fatalf("Enqueue 2 failed: %v", err)
	}

	// Corrupt file should be quarantined without breaking valid items.
	corruptPath := filepath.Join(q.Dir(), "00000000000000000000-bad.json")
	if err := os.WriteFile(corruptPath, []byte("{bad json"), 0o600); err != nil {
		t.Fatal(err)
	}

	items, err := q.List()
	if err != nil {
		t.Fatalf("List failed: %v", err)
	}
	if len(items) != 2 || items[0].Event.EventUID != "e1" || items[1].Event.EventUID != "e2" {
		t.Fatalf("unexpected items: %+v", items)
	}

	unlock, acquired, err := q.TryLock()
	if err != nil || !acquired {
		t.Fatalf("TryLock failed: acquired=%v err=%v", acquired, err)
	}
	_, acquired2, err := q.TryLock()
	if err != nil || acquired2 {
		t.Fatalf("expected second TryLock not acquired while held, got acquired=%v err=%v", acquired2, err)
	}
	unlock()

	if err := q.Remove([]string{p1, p2}); err != nil {
		t.Fatalf("Remove failed: %v", err)
	}
	cnt, err := q.Count()
	if err != nil || cnt != 0 {
		t.Fatalf("Count=%d err=%v, want 0", cnt, err)
	}
}
