package assistant

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"modelreporter/agent-flow/internal/config"
)

// Store manages local persistence for Assistant settings, chat sessions, and generated reports.
type Store struct {
	homeDir string
	mu      sync.Mutex
}

// NewStore creates a Store rooted at homeDir (or config.HomeDir() if empty).
func NewStore(homeDir string) (*Store, error) {
	resolved := strings.TrimSpace(homeDir)
	if resolved == "" {
		var err error
		resolved, err = config.HomeDir()
		if err != nil {
			return nil, err
		}
	}
	return &Store{homeDir: filepath.Clean(resolved)}, nil
}

// HomeDir returns the store's base directory.
func (s *Store) HomeDir() string {
	return s.homeDir
}

func (s *Store) configPath() string {
	return filepath.Join(s.homeDir, "assistant", "config.json")
}

func (s *Store) chatsDir() string {
	return filepath.Join(s.homeDir, "assistant", "chats")
}

func (s *Store) reportsDir() string {
	return filepath.Join(s.homeDir, "reports")
}

// DefaultSettings returns default AssistantSettings.
func DefaultSettings() AssistantSettings {
	return AssistantSettings{
		DefaultPermission: ModeReadOnly,
		AutoSyncMCP:       true,
		DailyReport: ReportSchedule{
			Enabled:      false,
			Time:         "18:00",
			WorkdaysOnly: true,
		},
		WeeklyReport: ReportSchedule{
			Enabled: false,
			Weekday: 5, // Friday
			Time:    "17:30",
		},
	}
}

// LoadSettings reads ~/.model-reporter/assistant/config.json, returning defaults if missing.
func (s *Store) LoadSettings() (AssistantSettings, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.loadSettingsLocked()
}

func (s *Store) loadSettingsLocked() (AssistantSettings, error) {
	out := DefaultSettings()
	raw, err := os.ReadFile(s.configPath())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return out, nil
		}
		return out, err
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return out, nil
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return DefaultSettings(), err
	}
	if out.DefaultPermission == "" {
		out.DefaultPermission = ModeReadOnly
	}
	if strings.TrimSpace(out.DailyReport.Time) == "" {
		out.DailyReport.Time = "18:00"
	}
	if strings.TrimSpace(out.WeeklyReport.Time) == "" {
		out.WeeklyReport.Time = "17:30"
	}
	if out.WeeklyReport.Weekday < 0 || out.WeeklyReport.Weekday > 6 {
		out.WeeklyReport.Weekday = 5
	}
	return out, nil
}

// SaveSettings atomically persists AssistantSettings.
func (s *Store) SaveSettings(cfg AssistantSettings) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.saveSettingsLocked(cfg)
}

func (s *Store) saveSettingsLocked(cfg AssistantSettings) error {
	if cfg.DefaultPermission == "" {
		cfg.DefaultPermission = ModeReadOnly
	}
	if strings.TrimSpace(cfg.DailyReport.Time) == "" {
		cfg.DailyReport.Time = "18:00"
	}
	if strings.TrimSpace(cfg.WeeklyReport.Time) == "" {
		cfg.WeeklyReport.Time = "17:30"
	}
	return writeJSONAtomic(s.configPath(), cfg)
}

// UpdateSettings atomically reads, transforms, and writes AssistantSettings.
func (s *Store) UpdateSettings(fn func(*AssistantSettings)) (AssistantSettings, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cfg, err := s.loadSettingsLocked()
	if err != nil {
		return cfg, err
	}
	if fn != nil {
		fn(&cfg)
	}
	if err := s.saveSettingsLocked(cfg); err != nil {
		return cfg, err
	}
	return cfg, nil
}

// ListChats lists all persisted chat sessions sorted newest-updated first.
func (s *Store) ListChats() ([]ChatSummary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	entries, err := os.ReadDir(s.chatsDir())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []ChatSummary{}, nil
		}
		return nil, err
	}

	summaries := make([]ChatSummary, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(s.chatsDir(), entry.Name()))
		if err != nil {
			continue
		}
		var sess ChatSession
		if err := json.Unmarshal(raw, &sess); err != nil || sess.ID == "" {
			continue
		}
		lastMsg := ""
		if n := len(sess.Messages); n > 0 {
			lastMsg = sess.Messages[n-1].Content
			if len([]rune(lastMsg)) > 80 {
				lastMsg = string([]rune(lastMsg)[:80]) + "..."
			}
		}
		summaries = append(summaries, ChatSummary{
			ID:             sess.ID,
			Title:          sess.Title,
			Engine:         sess.Engine,
			PermissionMode: sess.PermissionMode,
			MessageCount:   len(sess.Messages),
			LastMessage:    lastMsg,
			CreatedAt:      sess.CreatedAt,
			UpdatedAt:      sess.UpdatedAt,
		})
	}

	sort.Slice(summaries, func(i, j int) bool {
		if summaries[i].UpdatedAt != summaries[j].UpdatedAt {
			return summaries[i].UpdatedAt > summaries[j].UpdatedAt
		}
		return summaries[i].CreatedAt > summaries[j].CreatedAt
	})
	return summaries, nil
}

// GetChat loads a full ChatSession by ID.
func (s *Store) GetChat(id string) (*ChatSession, error) {
	safeID := sanitizeID(id)
	if safeID == "" {
		return nil, os.ErrNotExist
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	raw, err := os.ReadFile(filepath.Join(s.chatsDir(), safeID+".json"))
	if err != nil {
		return nil, err
	}
	var sess ChatSession
	if err := json.Unmarshal(raw, &sess); err != nil {
		return nil, err
	}
	return &sess, nil
}

// SaveChat persists a ChatSession atomically.
func (s *Store) SaveChat(sess ChatSession) error {
	safeID := sanitizeID(sess.ID)
	if safeID == "" {
		return errors.New("invalid chat id")
	}
	sess.ID = safeID
	s.mu.Lock()
	defer s.mu.Unlock()
	return writeJSONAtomic(filepath.Join(s.chatsDir(), safeID+".json"), sess)
}

// DeleteChat removes a persisted ChatSession.
func (s *Store) DeleteChat(id string) error {
	safeID := sanitizeID(id)
	if safeID == "" {
		return os.ErrNotExist
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	err := os.Remove(filepath.Join(s.chatsDir(), safeID+".json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// ListReports lists generated reports (optionally filtered by kind) sorted newest first.
func (s *Store) ListReports(kind string, limit int) ([]ReportRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	entries, err := os.ReadDir(s.reportsDir())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []ReportRecord{}, nil
		}
		return nil, err
	}

	kindFilter := strings.ToLower(strings.TrimSpace(kind))
	items := make([]ReportRecord, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(s.reportsDir(), entry.Name()))
		if err != nil {
			continue
		}
		var rec ReportRecord
		if err := json.Unmarshal(raw, &rec); err != nil || rec.ID == "" {
			continue
		}
		if kindFilter != "" && kindFilter != "all" && !strings.EqualFold(rec.Kind, kindFilter) {
			continue
		}
		items = append(items, rec)
	}

	sort.Slice(items, func(i, j int) bool {
		if items[i].CreatedAt != items[j].CreatedAt {
			return items[i].CreatedAt > items[j].CreatedAt
		}
		return items[i].ID > items[j].ID
	})
	if limit > 0 && len(items) > limit {
		items = items[:limit]
	}
	return items, nil
}

// GetReport loads one ReportRecord by ID.
func (s *Store) GetReport(id string) (*ReportRecord, error) {
	safeID := sanitizeID(id)
	if safeID == "" {
		return nil, os.ErrNotExist
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	raw, err := os.ReadFile(filepath.Join(s.reportsDir(), safeID+".json"))
	if err != nil {
		return nil, err
	}
	var rec ReportRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

// SaveReport persists a ReportRecord atomically.
func (s *Store) SaveReport(rec ReportRecord) error {
	safeID := sanitizeID(rec.ID)
	if safeID == "" {
		return errors.New("invalid report id")
	}
	rec.ID = safeID
	s.mu.Lock()
	defer s.mu.Unlock()
	return writeJSONAtomic(filepath.Join(s.reportsDir(), safeID+".json"), rec)
}

// DeleteReport deletes a persisted ReportRecord.
func (s *Store) DeleteReport(id string) error {
	safeID := sanitizeID(id)
	if safeID == "" {
		return os.ErrNotExist
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	err := os.Remove(filepath.Join(s.reportsDir(), safeID+".json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// NewID generates a short prefixed hex identifier.
func NewID(prefix string) string {
	var buf [8]byte
	_, _ = rand.Read(buf[:])
	return prefix + "_" + hex.EncodeToString(buf[:])
}

func sanitizeID(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || strings.ContainsAny(s, `/\..`) && (strings.Contains(s, "..") || strings.ContainsAny(s, `/\`)) {
		return ""
	}
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func writeJSONAtomic(path string, v any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
