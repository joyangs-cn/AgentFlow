package policy

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/model"
	"modelreporter/agent-flow/internal/queue"
	"modelreporter/agent-flow/internal/redact"
	"modelreporter/agent-flow/internal/state"
)

const (
	pendingMetaFile   = "meta.json"
	pendingEventsFile = "events.jsonl"
)

// PendingSession summarizes a session held locally awaiting user upload approval.
type PendingSession struct {
	SessionKey    string          `json:"session_key"`
	AgentType     model.AgentType `json:"agent_type"`
	SessionID     string          `json:"session_id"`
	Title         string          `json:"title"`
	FirstPrompt   string          `json:"first_prompt,omitempty"`
	LatestPrompt  string          `json:"latest_prompt,omitempty"`
	ProjectKey    string          `json:"project_key,omitempty"`
	ProjectName   string          `json:"project_name,omitempty"`
	WorkspacePath string          `json:"workspace_path,omitempty"`
	Model         string          `json:"model,omitempty"`
	EventCount    int             `json:"event_count"`
	CreatedAt     string          `json:"created_at"`
	UpdatedAt     string          `json:"updated_at"`
	PromptedAt    string          `json:"prompted_at,omitempty"`
}

func pendingSessionDir(homeDir, sessionKey string) (string, error) {
	root, err := PendingDir(homeDir)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(sessionKey))
	return filepath.Join(root, hex.EncodeToString(sum[:])), nil
}

func writeJSONAtomic(target string, v any) error {
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp := target + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func readPendingMeta(metaPath string) (PendingSession, error) {
	var ps PendingSession
	data, err := os.ReadFile(metaPath)
	if err != nil {
		return ps, err
	}
	if err := json.Unmarshal(data, &ps); err != nil {
		return ps, err
	}
	return ps, nil
}

func readPendingEvents(eventsPath string) ([]model.Event, error) {
	f, err := os.Open(eventsPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	defer f.Close()

	reader := bufio.NewReaderSize(f, 64*1024)
	var events []model.Event
	for {
		line, err := reader.ReadBytes('\n')
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			var ev model.Event
			if json.Unmarshal(trimmed, &ev) == nil {
				events = append(events, ev)
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return events, err
		}
	}
	return events, nil
}

func derivePendingTitle(ev model.Event) string {
	if ev.RawMeta != nil {
		if t, ok := ev.RawMeta["conversation_title"].(string); ok && strings.TrimSpace(t) != "" {
			return model.TruncateRunes(strings.TrimSpace(t), 120)
		}
	}
	if p := strings.TrimSpace(ev.Prompt); p != "" {
		return model.TruncateRunes(strings.Join(strings.Fields(p), " "), 120)
	}
	if ws := strings.TrimSpace(ev.WorkSummary); ws != "" {
		return model.TruncateRunes(ws, 120)
	}
	return strings.TrimSpace(ev.SessionID)
}

// StagePendingEvent stores ev under the pending session directory and returns the updated
// PendingSession along with whether the user should be prompted for this session.
func StagePendingEvent(homeDir string, ev model.Event, now time.Time) (PendingSession, bool, error) {
	if strings.TrimSpace(ev.SessionID) == "" {
		tp := ""
		if ev.RawMeta != nil && ev.RawMeta["transcript_path"] != nil {
			tp = fmt.Sprint(ev.RawMeta["transcript_path"])
		}
		sum := sha256.Sum256([]byte(strings.TrimSpace(ev.Project.WorkspacePath) + "|" + tp))
		ev.SessionID = "adhoc-" + hex.EncodeToString(sum[:])[:12]
	}
	key := SessionKey(ev.AgentType, ev.SessionID)
	if key == "" {
		return PendingSession{}, false, errors.New("cannot stage pending event without session_id")
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	nowStr := now.UTC().Format(time.RFC3339)

	sessDir, err := pendingSessionDir(homeDir, key)
	if err != nil {
		return PendingSession{}, false, err
	}
	if err := os.MkdirAll(sessDir, 0o700); err != nil {
		return PendingSession{}, false, err
	}

	metaPath := filepath.Join(sessDir, pendingMetaFile)
	eventsPath := filepath.Join(sessDir, pendingEventsFile)

	ps, err := readPendingMeta(metaPath)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			// Reset corrupt metadata cleanly while preserving events if possible.
			ps = PendingSession{}
		}
		ps = PendingSession{
			SessionKey: key,
			AgentType:  ev.AgentType,
			SessionID:  ev.SessionID,
			CreatedAt:  nowStr,
		}
	}

	existingEvents, err := readPendingEvents(eventsPath)
	if err != nil {
		return PendingSession{}, false, err
	}

	duplicate := false
	if ev.EventUID != "" {
		for _, existing := range existingEvents {
			if existing.EventUID == ev.EventUID {
				duplicate = true
				break
			}
		}
	}

	if !duplicate {
		line, err := json.Marshal(ev)
		if err != nil {
			return PendingSession{}, false, err
		}
		f, err := os.OpenFile(eventsPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
		if err != nil {
			return PendingSession{}, false, err
		}
		_, writeErr := f.Write(append(line, '\n'))
		closeErr := f.Close()
		if writeErr != nil {
			return PendingSession{}, false, writeErr
		}
		if closeErr != nil {
			return PendingSession{}, false, closeErr
		}
		ps.EventCount = len(existingEvents) + 1
	} else {
		ps.EventCount = len(existingEvents)
	}

	if ps.CreatedAt == "" {
		ps.CreatedAt = nowStr
	}
	ps.SessionKey = key
	ps.AgentType = ev.AgentType
	ps.SessionID = ev.SessionID
	ps.UpdatedAt = nowStr
	if p := strings.TrimSpace(ev.Prompt); p != "" {
		ps.LatestPrompt = model.TruncateRunes(strings.Join(strings.Fields(p), " "), 280)
		if ps.FirstPrompt == "" {
			ps.FirstPrompt = model.TruncateRunes(p, 240)
		}
	}
	if ps.Title == "" || ps.Title == ps.SessionID {
		ps.Title = derivePendingTitle(ev)
	}
	if strings.TrimSpace(ev.Project.Key) != "" && (ps.ProjectKey == "" || ps.ProjectKey == "general") {
		ps.ProjectKey = ev.Project.Key
	}
	if strings.TrimSpace(ev.Project.Name) != "" && (ps.ProjectName == "" || ps.ProjectName == "general") {
		ps.ProjectName = ev.Project.Name
	}
	if strings.TrimSpace(ev.Project.WorkspacePath) != "" && ps.WorkspacePath == "" {
		ps.WorkspacePath = ev.Project.WorkspacePath
	}
	if strings.TrimSpace(ev.Model) != "" {
		ps.Model = ev.Model
	}

	if err := writeJSONAtomic(metaPath, ps); err != nil {
		return PendingSession{}, false, err
	}

	isSubagent := false
	if ev.RawMeta != nil {
		for _, k := range []string{"subagent_session_id", "parent_conversation_id", "parent_thread_id"} {
			if v, ok := ev.RawMeta[k].(string); ok && strings.TrimSpace(v) != "" {
				isSubagent = true
				break
			}
		}
	}

	shouldPrompt := false
	if !isSubagent {
		if ev.HookEvent == model.EventPromptSubmit {
			shouldPrompt = true
			if lastStr := strings.TrimSpace(ps.PromptedAt); lastStr != "" {
				if lastPrompted, err := parseTimestampRFC3339(lastStr); err == nil {
					if delta := now.UTC().Sub(lastPrompted.UTC()); delta >= 0 && delta < 2*time.Second {
						shouldPrompt = false
					}
				}
			}
		} else {
			shouldPrompt = strings.TrimSpace(ps.PromptedAt) == ""
		}
	}
	return ps, shouldPrompt, nil
}

func parseTimestampRFC3339(raw string) (time.Time, error) {
	if t, err := time.Parse(time.RFC3339Nano, raw); err == nil {
		return t, nil
	}
	return time.Parse(time.RFC3339, raw)
}

// MarkPendingPrompted records that the user has been notified about sessionKey.
func MarkPendingPrompted(homeDir, sessionKey string, now time.Time) error {
	key := strings.TrimSpace(sessionKey)
	if key == "" {
		return errors.New("session_key is required")
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	sessDir, err := pendingSessionDir(homeDir, key)
	if err != nil {
		return err
	}
	metaPath := filepath.Join(sessDir, pendingMetaFile)
	ps, err := readPendingMeta(metaPath)
	if err != nil {
		return err
	}
	ps.PromptedAt = now.UTC().Format(time.RFC3339)
	return writeJSONAtomic(metaPath, ps)
}

// ListPendingSessions returns all pending sessions sorted most-recently-updated first.
func ListPendingSessions(homeDir string) ([]PendingSession, error) {
	root, err := PendingDir(homeDir)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []PendingSession{}, nil
		}
		return nil, err
	}

	out := make([]PendingSession, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		metaPath := filepath.Join(root, entry.Name(), pendingMetaFile)
		ps, err := readPendingMeta(metaPath)
		if err != nil {
			continue
		}
		out = append(out, ps)
	}

	sort.Slice(out, func(i, j int) bool {
		if out[i].UpdatedAt != out[j].UpdatedAt {
			return out[i].UpdatedAt > out[j].UpdatedAt
		}
		return out[i].SessionKey < out[j].SessionKey
	})
	return out, nil
}

// GetPendingSession loads a single PendingSession and its staged events.
func GetPendingSession(homeDir, sessionKey string) (PendingSession, []model.Event, error) {
	key := strings.TrimSpace(sessionKey)
	if key == "" {
		return PendingSession{}, nil, errors.New("session_key is required")
	}
	sessDir, err := pendingSessionDir(homeDir, key)
	if err != nil {
		return PendingSession{}, nil, err
	}
	ps, err := readPendingMeta(filepath.Join(sessDir, pendingMetaFile))
	if err != nil {
		return PendingSession{}, nil, fmt.Errorf("pending session %s: %w", key, err)
	}
	events, err := readPendingEvents(filepath.Join(sessDir, pendingEventsFile))
	if err != nil {
		return ps, nil, err
	}
	return ps, events, nil
}

// ResolvePendingSession applies the user's decision for a pending session, optionally upserting
// a project rule, enqueuing staged events if allowed, and removing the pending session store.
func ResolvePendingSession(homeDir, sessionKey string, allowSession bool, projectDecision RuleDecision, q *queue.Queue, now time.Time) (int, error) {
	key := strings.TrimSpace(sessionKey)
	if key == "" {
		return 0, errors.New("session_key is required")
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	nowStr := now.UTC().Format(time.RFC3339)

	sessDir, err := pendingSessionDir(homeDir, key)
	if err != nil {
		return 0, err
	}
	ps, events, err := GetPendingSession(homeDir, key)
	if err != nil {
		return 0, err
	}

	p, err := LoadFrom(homeDir)
	if err != nil {
		return 0, err
	}
	if p.SessionDecisions == nil {
		p.SessionDecisions = make(map[string]SessionDecision)
	}

	decision := DecisionDeny
	if allowSession {
		decision = DecisionAllow
	}
	p.SessionDecisions[key] = SessionDecision{
		SessionKey:    key,
		AgentType:     string(ps.AgentType),
		SessionID:     ps.SessionID,
		WorkspacePath: ps.WorkspacePath,
		ProjectName:   ps.ProjectName,
		Decision:      decision,
		DeletedRemote: false,
		UpdatedAt:     nowStr,
	}

	if projectDecision == DecisionAllow || projectDecision == DecisionDeny {
		if IsTemporaryProjectKey(ps.ProjectKey) {
			UpsertProjectRule(&p, ProjectRule{
				Path:        "",
				ProjectKey:  "general",
				ProjectName: "所有临时会话",
				Decision:    projectDecision,
				UpdatedAt:   nowStr,
			})
		} else if strings.TrimSpace(ps.WorkspacePath) != "" || strings.TrimSpace(ps.ProjectKey) != "" {
			UpsertProjectRule(&p, ProjectRule{
				Path:        ps.WorkspacePath,
				ProjectKey:  ps.ProjectKey,
				ProjectName: ps.ProjectName,
				Decision:    projectDecision,
				UpdatedAt:   nowStr,
			})
		}
	}

	if err := Save(homeDir, p); err != nil {
		return 0, err
	}

	enqueued := 0
	if allowSession && len(events) > 0 {
		if q == nil {
			q, err = queue.New(homeDir)
			if err != nil {
				return 0, err
			}
		}
		for _, ev := range events {
			if len(p.CustomRedactTerms) > 0 {
				ev.Prompt = redact.TextWithTerms(ev.Prompt, p.CustomRedactTerms)
				ev.ResponseSummary = redact.TextWithTerms(ev.ResponseSummary, p.CustomRedactTerms)
				ev.WorkSummary = model.BuildWorkSummary(ev.HookEvent, ev.Prompt, ev.ResponseSummary, ev.ToolsUsed)
			}
			if _, err := q.Enqueue(ev); err != nil {
				return enqueued, err
			}
			enqueued++
		}
	}

	if err := os.RemoveAll(sessDir); err != nil {
		return enqueued, err
	}

	if sid := strings.TrimSpace(ps.SessionID); sid != "" {
		if stStore, stErr := state.NewStore(homeDir); stErr == nil && stStore != nil {
			st, loadErr := stStore.Load(ps.AgentType, sid)
			if loadErr == nil {
				if allowSession && enqueued > 0 {
					turnCompletes := 0
					for _, ev := range events {
						if ev.HookEvent == model.EventTurnComplete {
							turnCompletes++
						}
					}
					synced := st.TurnCount
					if turnCompletes > synced {
						synced = turnCompletes
					}
					if synced < 1 {
						synced = 1
					}
					st.SetSyncedTurns(synced)
					_ = stStore.Save(ps.AgentType, sid, st)
				} else if !allowSession && st.SyncedTurns == nil {
					st.SetSyncedTurns(0)
					_ = stStore.Save(ps.AgentType, sid, st)
				}
			}
		}
	}
	return enqueued, nil
}
