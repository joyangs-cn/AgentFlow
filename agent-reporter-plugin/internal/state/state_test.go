package state

import (
	"testing"

	"modelreporter/agent-reporter/internal/model"
)

func TestStoreSaveAndLoad(t *testing.T) {
	home := t.TempDir()
	store, err := NewStore(home)
	if err != nil {
		t.Fatalf("NewStore failed: %v", err)
	}

	empty, err := store.Load(model.AgentCodex, "sess-1")
	if err != nil {
		t.Fatalf("Load missing failed: %v", err)
	}
	if empty.TranscriptOffset != 0 || empty.LastCodexTotal != nil {
		t.Fatalf("expected empty state, got %+v", empty)
	}

	want := SessionState{
		TranscriptPath:   "/tmp/rollout.jsonl",
		TranscriptOffset: 512,
		LastUserInput:    "hello",
		LastCodexTotal:   &model.TokenUsage{InputTokens: 100, OutputTokens: 40, TotalTokens: 140},
		TurnCount:        2,
	}
	if err := store.Save(model.AgentCodex, "sess-1", want); err != nil {
		t.Fatalf("Save failed: %v", err)
	}

	got, err := store.Load(model.AgentCodex, "sess-1")
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}
	if got.TranscriptOffset != 512 || got.LastUserInput != "hello" || got.LastCodexTotal == nil || got.LastCodexTotal.TotalTokens != 140 {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}
