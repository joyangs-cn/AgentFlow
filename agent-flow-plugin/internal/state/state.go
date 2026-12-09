package state

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/model"
)

// SessionState tracks incremental parsing offsets and prior snapshots for a session/transcript.
type SessionState struct {
	TranscriptPath   string            `json:"transcript_path,omitempty"`
	TranscriptOffset int64             `json:"transcript_offset"`
	LastUserInput    string            `json:"last_user_input,omitempty"`
	LastCodexTotal   *model.TokenUsage `json:"last_codex_total,omitempty"`
	LastPromptUnixMs int64             `json:"last_prompt_unix_ms,omitempty"`
	TurnCount        int               `json:"turn_count,omitempty"`
	SyncedTurns      *int              `json:"synced_turns,omitempty"`
}

// SetSyncedTurns records an authoritative enqueued/synced turn count, clamping negatives to zero.
func (s *SessionState) SetSyncedTurns(n int) {
	if s == nil {
		return
	}
	if n < 0 {
		n = 0
	}
	v := n
	s.SyncedTurns = &v
}

// Store persists SessionState files in a state directory.
type Store struct {
	dir string
}

// NewStore creates a Store backed by homeDir/state (or default config.StateDir if homeDir is empty).
func NewStore(homeDir string) (*Store, error) {
	dir, err := config.StateDir(homeDir)
	if err != nil {
		return nil, err
	}
	return &Store{dir: dir}, nil
}

// Load retrieves the state for the given agent and key (session_id or transcript_path).
func (s *Store) Load(agent model.AgentType, key string) (SessionState, error) {
	var st SessionState
	if key == "" {
		return st, nil
	}
	data, err := os.ReadFile(s.filePath(agent, key))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return st, nil
		}
		return st, err
	}
	if len(data) == 0 {
		return st, nil
	}
	if err := json.Unmarshal(data, &st); err != nil {
		// Corrupted state file should not crash hook reporting; start fresh.
		return SessionState{}, nil
	}
	return st, nil
}

// Save atomically persists the state for the given agent and key.
func (s *Store) Save(agent model.AgentType, key string, st SessionState) error {
	if key == "" {
		return nil
	}
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return err
	}
	data, err := json.Marshal(st)
	if err != nil {
		return err
	}
	target := s.filePath(agent, key)
	tmp := target + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, target)
}

func (s *Store) filePath(agent model.AgentType, key string) string {
	sum := sha256.Sum256([]byte(string(agent) + ":" + key))
	return filepath.Join(s.dir, hex.EncodeToString(sum[:])+".json")
}
