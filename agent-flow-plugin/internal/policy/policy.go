package policy

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/model"
)

const (
	policyFileName = "policy.json"
	pendingDirName = "pending"
)

// UploadMode controls how hook events are handled when frontend mode is enabled.
type UploadMode string

const (
	ModeAsk    UploadMode = "ask"
	ModeAuto   UploadMode = "auto"
	ModeManual UploadMode = "manual"
)

// RuleDecision represents an explicit allow/deny/ask decision for a project or session.
type RuleDecision string

const (
	DecisionAllow RuleDecision = "allow"
	DecisionDeny  RuleDecision = "deny"
	DecisionAsk   RuleDecision = "ask"
)

// HookAction is the outcome of evaluating a hook event against Policy.
type HookAction string

const (
	ActionAllow       HookAction = "allow"
	ActionDeny        HookAction = "deny"
	ActionHoldPending HookAction = "hold_pending"
)

// ProjectRule configures automatic allow/deny/ask behavior for a workspace path or project key.
type ProjectRule struct {
	Path        string       `json:"path"`
	ProjectKey  string       `json:"project_key,omitempty"`
	ProjectName string       `json:"project_name,omitempty"`
	Decision    RuleDecision `json:"decision"`
	UpdatedAt   string       `json:"updated_at,omitempty"`
}

// SessionDecision stores per-session upload approval or remote deletion state.
type SessionDecision struct {
	SessionKey    string       `json:"session_key"`
	AgentType     string       `json:"agent_type"`
	SessionID     string       `json:"session_id"`
	WorkspacePath string       `json:"workspace_path,omitempty"`
	ProjectName   string       `json:"project_name,omitempty"`
	Decision      RuleDecision `json:"decision"`
	DeletedRemote bool         `json:"deleted_remote,omitempty"`
	UpdatedAt     string       `json:"updated_at,omitempty"`
}

// AgentOverride stores detected or user-specified installation and config paths for one AI agent target.
type AgentOverride struct {
	AppPath    string `json:"app_path,omitempty"`
	ConfigPath string `json:"config_path,omitempty"`
	AutoScan   bool   `json:"auto_scan,omitempty"`
	UpdatedAt  string `json:"updated_at,omitempty"`
}

// Policy holds persisted upload governance, redaction terms, and per-project/session rules.
type Policy struct {
	FrontendEnabled        bool                       `json:"frontend_enabled"`
	UploadMode             UploadMode                 `json:"upload_mode"`
	DefaultAllowProjectBox bool                       `json:"default_allow_project_box"`
	NotificationsEnabled   bool                       `json:"notifications_enabled"`
	PausedUntil            string                     `json:"paused_until,omitempty"`
	AutoStart              bool                       `json:"auto_start"`
	AutoStartConfigured    bool                       `json:"auto_start_configured,omitempty"`
	OnboardingCompleted    bool                       `json:"onboarding_completed,omitempty"`
	InitialConnectDone     bool                       `json:"initial_connect_done,omitempty"`
	MCPPromptDismissed     bool                       `json:"mcp_prompt_dismissed,omitempty"`
	CustomRedactTerms      []string                   `json:"custom_redact_terms,omitempty"`
	ProjectRules           []ProjectRule              `json:"project_rules,omitempty"`
	SessionDecisions       map[string]SessionDecision `json:"session_decisions,omitempty"`
	AgentOverrides         map[string]AgentOverride   `json:"agent_overrides,omitempty"`
	DisabledAgents         []string                   `json:"disabled_agents,omitempty"`
}

// IsAgentDisabled reports whether the user manually turned off automatic connection and scanning for target.
func (p Policy) IsAgentDisabled(target string) bool {
	needle := strings.ToLower(strings.TrimSpace(target))
	if needle == "" || len(p.DisabledAgents) == 0 {
		return false
	}
	for _, item := range p.DisabledAgents {
		if strings.ToLower(strings.TrimSpace(item)) == needle {
			return true
		}
	}
	return false
}

// SetAgentDisabled marks or clears a target in Policy.DisabledAgents.
func SetAgentDisabled(p *Policy, target string, disabled bool) {
	if p == nil {
		return
	}
	needle := strings.ToLower(strings.TrimSpace(target))
	if needle == "" {
		return
	}
	seen := make(map[string]bool)
	next := make([]string, 0, len(p.DisabledAgents)+1)
	for _, item := range p.DisabledAgents {
		norm := strings.ToLower(strings.TrimSpace(item))
		if norm == "" || norm == needle || seen[norm] {
			continue
		}
		seen[norm] = true
		next = append(next, norm)
	}
	if disabled && !seen[needle] {
		next = append(next, needle)
	}
	sort.Strings(next)
	if len(next) == 0 {
		p.DisabledAgents = nil
		return
	}
	p.DisabledAgents = next
}

func resolveHomeDir(homeDir string) (string, error) {
	if trimmed := strings.TrimSpace(homeDir); trimmed != "" {
		return filepath.Clean(trimmed), nil
	}
	return config.HomeDir()
}

// PolicyPath returns the path to policy.json inside homeDir (or default config.HomeDir if empty).
func PolicyPath(homeDir string) (string, error) {
	base, err := resolveHomeDir(homeDir)
	if err != nil {
		return "", err
	}
	return filepath.Join(base, policyFileName), nil
}

// PendingDir returns the pending sessions directory inside homeDir (or default config.HomeDir if empty).
func PendingDir(homeDir string) (string, error) {
	base, err := resolveHomeDir(homeDir)
	if err != nil {
		return "", err
	}
	return filepath.Join(base, pendingDirName), nil
}

// SessionKey builds a canonical "<agent>:<session_id>" key.
func SessionKey(agent model.AgentType, sessionID string) string {
	sid := strings.TrimSpace(sessionID)
	if sid == "" {
		return ""
	}
	ag := strings.TrimSpace(string(agent))
	if ag == "" {
		return sid
	}
	return ag + ":" + sid
}

func defaultPolicy() Policy {
	return Policy{
		FrontendEnabled:        false,
		UploadMode:             ModeAuto,
		DefaultAllowProjectBox: true,
		NotificationsEnabled:   true,
		SessionDecisions:       make(map[string]SessionDecision),
	}
}

// LoadFrom reads policy.json from homeDir (or default HomeDir if empty).
// When the file does not exist, it returns CLI-compatible defaults with FrontendEnabled=false.
func LoadFrom(homeDir string) (Policy, error) {
	p, _, err := loadPolicyInternal(homeDir)
	return p, err
}

func loadPolicyInternal(homeDir string) (Policy, bool, error) {
	p := defaultPolicy()
	path, err := PolicyPath(homeDir)
	if err != nil {
		return p, false, err
	}

	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return p, false, nil
		}
		return p, false, err
	}

	if len(strings.TrimSpace(string(data))) == 0 {
		return p, false, nil
	}

	var rawFields map[string]json.RawMessage
	_ = json.Unmarshal(data, &rawFields)

	if err := json.Unmarshal(data, &p); err != nil {
		return defaultPolicy(), false, err
	}

	if _, hasBox := rawFields["default_allow_project_box"]; !hasBox {
		p.DefaultAllowProjectBox = true
	}
	if _, hasNotify := rawFields["notifications_enabled"]; !hasNotify {
		p.NotificationsEnabled = true
	}
	if p.UploadMode == "" {
		p.UploadMode = ModeAuto
	}
	if p.SessionDecisions == nil {
		p.SessionDecisions = make(map[string]SessionDecision)
	}
	dirty := SanitizePolicy(&p)
	return p, dirty, nil
}

// SanitizeAndSave loads policy.json from homeDir and persists it back to disk if
// SanitizePolicy modified any legacy rules (e.g. clearing "general" from path-bound rules).
func SanitizeAndSave(homeDir string) (bool, error) {
	p, dirty, err := loadPolicyInternal(homeDir)
	if err != nil || !dirty {
		return false, err
	}
	if err := Save(homeDir, p); err != nil {
		return false, err
	}
	return true, nil
}

// Save atomically persists p to policy.json inside homeDir.
func Save(homeDir string, p Policy) error {
	path, err := PolicyPath(homeDir)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	if p.UploadMode == "" {
		p.UploadMode = ModeAuto
	}
	if p.SessionDecisions == nil {
		p.SessionDecisions = make(map[string]SessionDecision)
	}
	for i := range p.ProjectRules {
		if trimmed := strings.TrimSpace(p.ProjectRules[i].Path); trimmed != "" {
			p.ProjectRules[i].Path = cleanRulePath(trimmed)
		}
	}
	SanitizePolicy(&p)

	data, err := json.MarshalIndent(p, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')

	tmpPath := path + ".tmp"
	if err := os.WriteFile(tmpPath, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

// EnsureFrontendInitialized enables frontend governance with ModeAuto if policy.json
// is missing or currently has FrontendEnabled=false. Existing enabled policies are preserved.
func EnsureFrontendInitialized(homeDir string) (Policy, error) {
	path, err := PolicyPath(homeDir)
	if err != nil {
		return Policy{}, err
	}
	_, statErr := os.Stat(path)
	missing := errors.Is(statErr, os.ErrNotExist)

	p, err := LoadFrom(homeDir)
	if err != nil {
		return Policy{}, err
	}
	if missing || !p.FrontendEnabled {
		p.FrontendEnabled = true
		p.UploadMode = ModeAuto
		p.DefaultAllowProjectBox = true
		p.NotificationsEnabled = true
		if !p.AutoStartConfigured {
			p.AutoStart = true
		}
		if p.SessionDecisions == nil {
			p.SessionDecisions = make(map[string]SessionDecision)
		}
		if err := Save(homeDir, p); err != nil {
			return Policy{}, err
		}
	}
	return p, nil
}

// IsTemporaryProjectKey reports whether pk represents an unbound or temporary project key
// (empty, "general", or "general:...").
func IsTemporaryProjectKey(pk string) bool {
	trimmed := strings.TrimSpace(pk)
	if trimmed == "" || strings.EqualFold(trimmed, "general") {
		return true
	}
	return strings.HasPrefix(strings.ToLower(trimmed), "general:")
}

func isExplicitTemporaryProjectKey(pk string) bool {
	trimmed := strings.TrimSpace(pk)
	if trimmed == "" {
		return false
	}
	return strings.EqualFold(trimmed, "general") || strings.HasPrefix(strings.ToLower(trimmed), "general:")
}

func isBroadParentRulePath(p string) bool {
	cp := cleanRulePath(p)
	if cp == "" {
		return false
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		if equalRulePath(cp, home) {
			return true
		}
	}
	if isWindowsPath(cp) {
		norm := strings.ToLower(strings.ReplaceAll(cp, `\`, `/`))
		norm = strings.TrimRight(norm, `/`)
		if strings.HasPrefix(norm, `//`) {
			parts := strings.Split(strings.TrimPrefix(norm, `//`), `/`)
			return len(parts) <= 2
		}
		parts := strings.Split(norm, `/`)
		if len(parts) <= 1 {
			return true
		}
		if len(parts) == 2 && parts[1] == "users" {
			return true
		}
		return len(parts) == 3 && parts[1] == "users" && parts[2] != ""
	}
	trimmed := strings.TrimRight(cp, `/`)
	if trimmed == "" {
		return true
	}
	parts := strings.Split(strings.TrimLeft(trimmed, `/`), `/`)
	if len(parts) == 1 {
		switch parts[0] {
		case "root", "home", "Users", "users":
			return true
		}
	}
	if len(parts) == 2 {
		switch parts[0] {
		case "Users", "users", "home":
			return parts[1] != ""
		}
	}
	return false
}

// SanitizePolicy strips temporary project keys (like "general") from directory-bound
// ProjectRules so a path-specific rule never leaks onto unrelated directories or temp sessions.
func SanitizePolicy(p *Policy) bool {
	if p == nil {
		return false
	}
	changed := false
	for i := range p.ProjectRules {
		if strings.TrimSpace(p.ProjectRules[i].Path) != "" && IsTemporaryProjectKey(p.ProjectRules[i].ProjectKey) {
			if p.ProjectRules[i].ProjectKey != "" {
				p.ProjectRules[i].ProjectKey = ""
				changed = true
			}
		}
	}
	if cleanAgentOverrides(p) {
		changed = true
	}
	if cleanDisabledAgents(p) {
		changed = true
	}
	return changed
}

func cleanDisabledAgents(p *Policy) bool {
	if p == nil || len(p.DisabledAgents) == 0 {
		return false
	}
	seen := make(map[string]bool, len(p.DisabledAgents))
	normed := make([]string, 0, len(p.DisabledAgents))
	for _, raw := range p.DisabledAgents {
		k := strings.ToLower(strings.TrimSpace(raw))
		if k == "" || seen[k] {
			continue
		}
		seen[k] = true
		normed = append(normed, k)
	}
	sort.Strings(normed)
	if len(normed) == len(p.DisabledAgents) {
		same := true
		for i := range normed {
			if normed[i] != p.DisabledAgents[i] {
				same = false
				break
			}
		}
		if same {
			return false
		}
	}
	if len(normed) == 0 {
		p.DisabledAgents = nil
	} else {
		p.DisabledAgents = normed
	}
	return true
}

func cleanAgentOverrides(p *Policy) bool {
	if p == nil || len(p.AgentOverrides) == 0 {
		return false
	}
	changed := false
	for k, ov := range p.AgentOverrides {
		normKey := strings.ToLower(strings.TrimSpace(k))
		appPath := cleanRulePath(ov.AppPath)
		cfgPath := cleanRulePath(ov.ConfigPath)
		if normKey == "" || (appPath == "" && cfgPath == "") {
			delete(p.AgentOverrides, k)
			changed = true
			continue
		}
		if normKey != k || appPath != ov.AppPath || cfgPath != ov.ConfigPath {
			delete(p.AgentOverrides, k)
			ov.AppPath = appPath
			ov.ConfigPath = cfgPath
			p.AgentOverrides[normKey] = ov
			changed = true
		}
	}
	if len(p.AgentOverrides) == 0 {
		p.AgentOverrides = nil
	}
	return changed
}

// UpsertAgentOverride stores or updates a per-agent app/config path override in Policy.
func UpsertAgentOverride(p *Policy, target string, ov AgentOverride) {
	if p == nil {
		return
	}
	key := strings.ToLower(strings.TrimSpace(target))
	if key == "" {
		return
	}
	ov.AppPath = cleanRulePath(ov.AppPath)
	ov.ConfigPath = cleanRulePath(ov.ConfigPath)
	if ov.AppPath == "" && ov.ConfigPath == "" {
		RemoveAgentOverride(p, key)
		return
	}
	if strings.TrimSpace(ov.UpdatedAt) == "" {
		ov.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	}
	if p.AgentOverrides == nil {
		p.AgentOverrides = make(map[string]AgentOverride)
	}
	p.AgentOverrides[key] = ov
}

// RemoveAgentOverride deletes a stored per-agent path override from Policy.
func RemoveAgentOverride(p *Policy, target string) bool {
	if p == nil || len(p.AgentOverrides) == 0 {
		return false
	}
	key := strings.ToLower(strings.TrimSpace(target))
	if key == "" {
		return false
	}
	if _, ok := p.AgentOverrides[key]; !ok {
		return false
	}
	delete(p.AgentOverrides, key)
	if len(p.AgentOverrides) == 0 {
		p.AgentOverrides = nil
	}
	return true
}

// UpsertProjectRule inserts or updates a ProjectRule matched by cleaned Path (or ProjectKey when Path is empty).
func UpsertProjectRule(p *Policy, rule ProjectRule) {
	if p == nil {
		return
	}
	if trimmed := strings.TrimSpace(rule.Path); trimmed != "" {
		rule.Path = cleanRulePath(trimmed)
	} else {
		rule.Path = ""
	}
	rule.ProjectKey = strings.TrimSpace(rule.ProjectKey)
	if rule.Path != "" && IsTemporaryProjectKey(rule.ProjectKey) {
		rule.ProjectKey = ""
	}
	rule.ProjectName = strings.TrimSpace(rule.ProjectName)
	if strings.TrimSpace(rule.UpdatedAt) == "" {
		rule.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	}

	SanitizePolicy(p)
	for i := range p.ProjectRules {
		existing := p.ProjectRules[i]
		if rule.Path != "" && strings.TrimSpace(existing.Path) != "" {
			if equalRulePath(existing.Path, rule.Path) {
				p.ProjectRules[i] = rule
				return
			}
		} else if rule.Path == "" && strings.TrimSpace(existing.Path) == "" &&
			rule.ProjectKey != "" && strings.TrimSpace(existing.ProjectKey) == rule.ProjectKey {
			p.ProjectRules[i] = rule
			return
		}
	}
	p.ProjectRules = append(p.ProjectRules, rule)
}

// RemoveProjectRule deletes any rule matching pathOrKey by cleaned Path or ProjectKey.
func RemoveProjectRule(p *Policy, pathOrKey string) bool {
	if p == nil {
		return false
	}
	target := strings.TrimSpace(pathOrKey)
	if target == "" {
		return false
	}
	kept := make([]ProjectRule, 0, len(p.ProjectRules))
	removed := false
	for _, r := range p.ProjectRules {
		rPath := strings.TrimSpace(r.Path)
		rKey := strings.TrimSpace(r.ProjectKey)
		if (rPath != "" && equalRulePath(rPath, target)) || (rKey != "" && rKey == target) {
			removed = true
			continue
		}
		kept = append(kept, r)
	}
	p.ProjectRules = kept
	return removed
}

// MarkSessionsDeletedRemote marks each session key as denied due to remote deletion so hooks won't re-upload it.
func MarkSessionsDeletedRemote(p *Policy, sessionKeys []string, now time.Time) {
	if p == nil {
		return
	}
	if p.SessionDecisions == nil {
		p.SessionDecisions = make(map[string]SessionDecision)
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	ts := now.UTC().Format(time.RFC3339)
	for _, rawKey := range sessionKeys {
		key := strings.TrimSpace(rawKey)
		if key == "" {
			continue
		}
		sd := p.SessionDecisions[key]
		sd.SessionKey = key
		if ag, sid, ok := strings.Cut(key, ":"); ok {
			if sd.AgentType == "" {
				sd.AgentType = ag
			}
			if sd.SessionID == "" {
				sd.SessionID = sid
			}
		}
		sd.Decision = DecisionDeny
		sd.DeletedRemote = true
		sd.UpdatedAt = ts
		p.SessionDecisions[key] = sd
	}
}

// MatchProjectRule finds the best matching project rule using longest path-prefix match
// on cleaned workspacePath for exact or child directories, falling back to projectKey.
// Rules targeting broad parent directories (such as a user's home directory or filesystem root)
// match only exact paths, and explicit temporary sessions never inherit ancestor directory rules.
func MatchProjectRule(p Policy, workspacePath, projectKey string) (ProjectRule, bool) {
	ws := cleanRulePath(workspacePath)
	isExplicitTemp := isExplicitTemporaryProjectKey(projectKey)

	var best ProjectRule
	bestLen := -1
	if ws != "" {
		for _, r := range p.ProjectRules {
			rp := strings.TrimSpace(r.Path)
			if rp == "" {
				continue
			}
			rp = cleanRulePath(rp)
			var matched bool
			if isBroadParentRulePath(rp) || isExplicitTemp {
				matched = equalRulePath(ws, rp)
			} else {
				matched = isSameOrChildPath(ws, rp)
			}
			if matched && len(rp) > bestLen {
				best = r
				best.Path = rp
				bestLen = len(rp)
			}
		}
	}
	if bestLen >= 0 {
		return best, true
	}

	pk := strings.TrimSpace(projectKey)
	if pk != "" {
		for _, r := range p.ProjectRules {
			if strings.TrimSpace(r.Path) == "" && strings.TrimSpace(r.ProjectKey) == pk {
				return r, true
			}
		}
	}
	return ProjectRule{}, false
}

func isWindowsPath(p string) bool {
	trimmed := strings.TrimSpace(p)
	if len(trimmed) >= 2 && ((trimmed[0] >= 'a' && trimmed[0] <= 'z') || (trimmed[0] >= 'A' && trimmed[0] <= 'Z')) && trimmed[1] == ':' {
		return true
	}
	return strings.HasPrefix(trimmed, `\\`) || strings.HasPrefix(trimmed, `//`)
}

func cleanRulePath(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	if isWindowsPath(trimmed) {
		slashed := strings.ReplaceAll(trimmed, `\`, `/`)
		return strings.ReplaceAll(filepath.ToSlash(filepath.Clean(slashed)), `/`, `\`)
	}
	return filepath.Clean(trimmed)
}

func equalRulePath(a, b string) bool {
	ca := cleanRulePath(a)
	cb := cleanRulePath(b)
	if ca == "" || cb == "" {
		return ca == cb
	}
	if runtime.GOOS == "windows" || isWindowsPath(ca) || isWindowsPath(cb) {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

func isSameOrChildPath(target, prefix string) bool {
	ct := cleanRulePath(target)
	cp := cleanRulePath(prefix)
	if ct == "" || cp == "" {
		return false
	}
	if runtime.GOOS == "windows" || isWindowsPath(ct) || isWindowsPath(cp) {
		lt := strings.ToLower(ct)
		lp := strings.ToLower(cp)
		if lt == lp {
			return true
		}
		if strings.HasSuffix(lp, `\`) {
			return strings.HasPrefix(lt, lp)
		}
		return strings.HasPrefix(lt, lp+`\`)
	}
	if ct == cp {
		return true
	}
	if cp == string(filepath.Separator) {
		return strings.HasPrefix(ct, cp)
	}
	return strings.HasPrefix(ct, cp+string(filepath.Separator))
}

// IsPaused reports whether automatic uploads are currently paused relative to now.
func IsPaused(p Policy, now time.Time) bool {
	raw := strings.TrimSpace(p.PausedUntil)
	if raw == "" {
		return false
	}
	until, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		until, err = time.Parse(time.RFC3339, raw)
		if err != nil {
			return false
		}
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	return now.Before(until)
}

// EvaluateHook determines whether an incoming hook event should be allowed immediately,
// denied/skipped, or held in pending confirmation.
func EvaluateHook(p Policy, ev *model.Event, now time.Time) HookAction {
	if ev == nil {
		return ActionDeny
	}
	var parentID string
	if ev.RawMeta != nil {
		for _, k := range []string{"parent_conversation_id", "parent_thread_id"} {
			if v, ok := ev.RawMeta[k].(string); ok && strings.TrimSpace(v) != "" {
				parentID = strings.TrimSpace(v)
				break
			}
		}
	}
	return EvaluateHookWithParent(p, ev.AgentType, ev.SessionID, parentID, ev.Project.WorkspacePath, ev.Project.Key, now)
}

// EvaluateHookWithParent evaluates hook policy for sessionID, falling back to
// parentSessionID's explicit SessionDecision when sessionID has no explicit decision.
func EvaluateHookWithParent(p Policy, agent model.AgentType, sessionID, parentSessionID, workspacePath, projectKey string, now time.Time) HookAction {
	if p.SessionDecisions != nil {
		for _, sid := range []string{sessionID, parentSessionID} {
			key := SessionKey(agent, sid)
			if key == "" {
				continue
			}
			if sd, ok := p.SessionDecisions[key]; ok {
				if sd.DeletedRemote {
					return ActionDeny
				}
				switch sd.Decision {
				case DecisionAllow:
					return ActionAllow
				case DecisionDeny:
					return ActionDeny
				}
			}
		}
	}

	if IsPaused(p, now) {
		return ActionDeny
	}
	if !p.FrontendEnabled {
		return ActionAllow
	}
	if p.UploadMode == ModeManual {
		return ActionDeny
	}

	if rule, ok := MatchProjectRule(p, workspacePath, projectKey); ok {
		switch rule.Decision {
		case DecisionAllow:
			return ActionAllow
		case DecisionDeny:
			return ActionDeny
		}
	}

	switch p.UploadMode {
	case ModeAsk:
		return ActionHoldPending
	case ModeAuto:
		return ActionAllow
	default:
		return ActionHoldPending
	}
}
