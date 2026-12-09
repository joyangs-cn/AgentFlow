package policy

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"modelreporter/agent-flow/internal/model"
	"modelreporter/agent-flow/internal/queue"
)

func TestLoadFromMissingAndSave(t *testing.T) {
	homeDir := t.TempDir()

	p, err := LoadFrom(homeDir)
	if err != nil {
		t.Fatalf("LoadFrom missing failed: %v", err)
	}
	if p.FrontendEnabled {
		t.Fatalf("expected FrontendEnabled=false by default")
	}
	if p.UploadMode != ModeAuto {
		t.Fatalf("expected UploadMode=%q, got %q", ModeAuto, p.UploadMode)
	}
	if !p.DefaultAllowProjectBox {
		t.Fatalf("expected DefaultAllowProjectBox=true")
	}
	if !p.NotificationsEnabled {
		t.Fatalf("expected NotificationsEnabled=true")
	}
	if p.SessionDecisions == nil {
		t.Fatalf("expected non-nil SessionDecisions map")
	}

	p.FrontendEnabled = true
	p.UploadMode = ModeAsk
	p.DefaultAllowProjectBox = false
	p.CustomRedactTerms = []string{"secret-project"}
	if err := Save(homeDir, p); err != nil {
		t.Fatalf("Save failed: %v", err)
	}

	loaded, err := LoadFrom(homeDir)
	if err != nil {
		t.Fatalf("LoadFrom existing failed: %v", err)
	}
	if !loaded.FrontendEnabled || loaded.UploadMode != ModeAsk || loaded.DefaultAllowProjectBox {
		t.Fatalf("unexpected loaded policy: %+v", loaded)
	}
	if len(loaded.CustomRedactTerms) != 1 || loaded.CustomRedactTerms[0] != "secret-project" {
		t.Fatalf("expected custom redact terms preserved, got %+v", loaded.CustomRedactTerms)
	}

	// Partial JSON omitting default_allow_project_box defaults it to true.
	polPath, _ := PolicyPath(homeDir)
	if err := os.WriteFile(polPath, []byte(`{"frontend_enabled":true,"upload_mode":"manual"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	partial, err := LoadFrom(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	if !partial.DefaultAllowProjectBox || !partial.NotificationsEnabled || partial.UploadMode != ModeManual || partial.SessionDecisions == nil {
		t.Fatalf("unexpected partial load: %+v", partial)
	}
}

func TestEnsureFrontendInitialized(t *testing.T) {
	homeDir := t.TempDir()

	// Missing policy -> initializes with FrontendEnabled=true, ModeAuto, DefaultAllowProjectBox=true, NotificationsEnabled=true, AutoStart=true.
	p, err := EnsureFrontendInitialized(homeDir)
	if err != nil {
		t.Fatalf("EnsureFrontendInitialized failed: %v", err)
	}
	if !p.FrontendEnabled || p.UploadMode != ModeAuto || !p.DefaultAllowProjectBox || !p.NotificationsEnabled || !p.AutoStart {
		t.Fatalf("unexpected initialized policy: %+v", p)
	}

	// User switches to ModeAsk, disables NotificationsEnabled and AutoStart -> subsequent EnsureFrontendInitialized preserves it.
	p.UploadMode = ModeAsk
	p.DefaultAllowProjectBox = false
	p.NotificationsEnabled = false
	p.AutoStart = false
	p.AutoStartConfigured = true
	if err := Save(homeDir, p); err != nil {
		t.Fatal(err)
	}
	p2, err := EnsureFrontendInitialized(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	if p2.UploadMode != ModeAsk || p2.DefaultAllowProjectBox || p2.NotificationsEnabled || p2.AutoStart || !p2.AutoStartConfigured {
		t.Fatalf("expected existing enabled policy preserved, got %+v", p2)
	}

	// Disabled policy -> re-enables with ModeAuto and NotificationsEnabled=true.
	p2.FrontendEnabled = false
	if err := Save(homeDir, p2); err != nil {
		t.Fatal(err)
	}
	p3, err := EnsureFrontendInitialized(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	if !p3.FrontendEnabled || p3.UploadMode != ModeAuto || !p3.DefaultAllowProjectBox || !p3.NotificationsEnabled {
		t.Fatalf("expected disabled policy reset to frontend auto defaults, got %+v", p3)
	}

	// SetAgentDisabled / IsAgentDisabled normalizes case and clears cleanly.
	SetAgentDisabled(&p3, "Antigravity", true)
	if !p3.IsAgentDisabled("antigravity") || p3.IsAgentDisabled("claude-code") {
		t.Fatalf("unexpected IsAgentDisabled results on %+v", p3.DisabledAgents)
	}
	SetAgentDisabled(&p3, "antigravity", false)
	if p3.IsAgentDisabled("antigravity") || p3.DisabledAgents != nil {
		t.Fatalf("expected DisabledAgents cleared, got %+v", p3.DisabledAgents)
	}
}

func TestProjectRulesAndLongestPrefixMatch(t *testing.T) {
	var p Policy
	UpsertProjectRule(&p, ProjectRule{
		Path:        "/Users/dev/work/",
		ProjectKey:  "work",
		ProjectName: "Work",
		Decision:    DecisionDeny,
	})
	UpsertProjectRule(&p, ProjectRule{
		Path:        "/Users/dev/work/open-oss",
		ProjectKey:  "open-oss",
		ProjectName: "Open OSS",
		Decision:    DecisionAllow,
	})
	UpsertProjectRule(&p, ProjectRule{
		Path:        "",
		ProjectKey:  "fallback-key",
		ProjectName: "Fallback",
		Decision:    DecisionAllow,
	})

	// Update existing path rule
	UpsertProjectRule(&p, ProjectRule{
		Path:        "/Users/dev/work",
		ProjectKey:  "work",
		ProjectName: "Work Updated",
		Decision:    DecisionDeny,
	})
	if len(p.ProjectRules) != 3 {
		t.Fatalf("expected upsert to replace existing path rule, got %d rules", len(p.ProjectRules))
	}

	// Longest path-prefix match on child dir
	r, ok := MatchProjectRule(p, "/Users/dev/work/open-oss/sub/pkg", "other")
	if !ok || r.Decision != DecisionAllow || r.ProjectKey != "open-oss" {
		t.Fatalf("expected longest prefix match open-oss allow, got ok=%v rule=%+v", ok, r)
	}

	// Sibling directory must NOT false-match prefix
	if r2, ok2 := MatchProjectRule(p, "/Users/dev/work-other/proj", "unknown"); ok2 {
		t.Fatalf("expected sibling path not to match, got %+v", r2)
	}

	// Exact parent directory matches /Users/dev/work
	r3, ok3 := MatchProjectRule(p, "/Users/dev/work", "")
	if !ok3 || r3.Decision != DecisionDeny || r3.ProjectName != "Work Updated" {
		t.Fatalf("expected exact match deny, got ok=%v rule=%+v", ok3, r3)
	}

	// Fallback by projectKey when path doesn't match
	r4, ok4 := MatchProjectRule(p, "/tmp/unrelated", "fallback-key")
	if !ok4 || r4.Decision != DecisionAllow {
		t.Fatalf("expected projectKey fallback match, got ok=%v rule=%+v", ok4, r4)
	}

	// Remove by path and by key
	if !RemoveProjectRule(&p, "/Users/dev/work/") {
		t.Fatalf("expected RemoveProjectRule by path to return true")
	}
	if !RemoveProjectRule(&p, "fallback-key") {
		t.Fatalf("expected RemoveProjectRule by key to return true")
	}
	if RemoveProjectRule(&p, "nonexistent") {
		t.Fatalf("expected RemoveProjectRule missing to return false")
	}
	if len(p.ProjectRules) != 1 || p.ProjectRules[0].ProjectKey != "open-oss" {
		t.Fatalf("unexpected remaining rules: %+v", p.ProjectRules)
	}
}

func TestEvaluateHookAndPauseAndDeletedRemote(t *testing.T) {
	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	ev := &model.Event{
		AgentType: model.AgentClaude,
		SessionID: "sess-1",
		Project: model.Project{
			Key:           "demo-app",
			Name:          "Demo App",
			WorkspacePath: "/Users/dev/demo-app",
		},
	}

	// 1. Pure CLI compatibility when FrontendEnabled=false
	cliPolicy := defaultPolicy()
	if got := EvaluateHook(cliPolicy, ev, now); got != ActionAllow {
		t.Fatalf("expected ActionAllow when FrontendEnabled=false, got %q", got)
	}

	// 2. FrontendEnabled + ModeAsk -> ActionHoldPending
	askPolicy := Policy{
		FrontendEnabled: true,
		UploadMode:      ModeAsk,
	}
	if got := EvaluateHook(askPolicy, ev, now); got != ActionHoldPending {
		t.Fatalf("expected ActionHoldPending in ModeAsk, got %q", got)
	}

	// 3. ProjectRule DecisionAllow -> ActionAllow in ModeAsk; DecisionAsk falls through to ModeAsk
	UpsertProjectRule(&askPolicy, ProjectRule{
		Path:       "/Users/dev/demo-app",
		ProjectKey: "demo-app",
		Decision:   DecisionAllow,
	})
	if got := EvaluateHook(askPolicy, ev, now); got != ActionAllow {
		t.Fatalf("expected ActionAllow from ProjectRule, got %q", got)
	}
	UpsertProjectRule(&askPolicy, ProjectRule{
		Path:       "/Users/dev/demo-app",
		ProjectKey: "demo-app",
		Decision:   DecisionAsk,
	})
	if got := EvaluateHook(askPolicy, ev, now); got != ActionHoldPending {
		t.Fatalf("expected ActionHoldPending when ProjectRule is ask, got %q", got)
	}

	// 4. ModeAuto allows unmatched, denies denied project
	autoPolicy := Policy{
		FrontendEnabled: true,
		UploadMode:      ModeAuto,
	}
	if got := EvaluateHook(autoPolicy, ev, now); got != ActionAllow {
		t.Fatalf("expected ActionAllow in ModeAuto, got %q", got)
	}
	UpsertProjectRule(&autoPolicy, ProjectRule{Path: "/Users/dev/demo-app", Decision: DecisionDeny})
	if got := EvaluateHook(autoPolicy, ev, now); got != ActionDeny {
		t.Fatalf("expected ActionDeny from project rule in ModeAuto, got %q", got)
	}

	// 5. ModeManual denies even if project rule allows (unless session decision explicitly allows)
	manualPolicy := Policy{
		FrontendEnabled: true,
		UploadMode:      ModeManual,
		ProjectRules:    []ProjectRule{{Path: "/Users/dev/demo-app", Decision: DecisionAllow}},
	}
	if got := EvaluateHook(manualPolicy, ev, now); got != ActionDeny {
		t.Fatalf("expected ActionDeny in ModeManual, got %q", got)
	}

	// 6. IsPaused denies automatic hooks
	pausedPolicy := Policy{
		FrontendEnabled: true,
		UploadMode:      ModeAuto,
		PausedUntil:     now.Add(1 * time.Hour).Format(time.RFC3339),
	}
	if !IsPaused(pausedPolicy, now) {
		t.Fatalf("expected IsPaused=true")
	}
	if got := EvaluateHook(pausedPolicy, ev, now); got != ActionDeny {
		t.Fatalf("expected ActionDeny while paused, got %q", got)
	}
	if IsPaused(pausedPolicy, now.Add(2*time.Hour)) {
		t.Fatalf("expected IsPaused=false after PausedUntil")
	}
	if got := EvaluateHook(pausedPolicy, ev, now.Add(2*time.Hour)); got != ActionAllow {
		t.Fatalf("expected ActionAllow after pause expires, got %q", got)
	}

	// 7. Explicit session decision overrides mode, and DeletedRemote always denies
	key := SessionKey(model.AgentClaude, "sess-1")
	askPolicy.SessionDecisions = map[string]SessionDecision{
		key: {SessionKey: key, Decision: DecisionAllow},
	}
	if got := EvaluateHook(askPolicy, ev, now); got != ActionAllow {
		t.Fatalf("expected ActionAllow for explicit session decision, got %q", got)
	}

	MarkSessionsDeletedRemote(&askPolicy, []string{key}, now)
	if got := EvaluateHook(askPolicy, ev, now); got != ActionDeny {
		t.Fatalf("expected ActionDeny when DeletedRemote=true, got %q", got)
	}
}

func TestEvaluateHookWithParentInheritance(t *testing.T) {
	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	rootKey := SessionKey(model.AgentAntigravity, "conv-root")
	childKey := SessionKey(model.AgentAntigravity, "conv-child")

	pol := Policy{
		FrontendEnabled: true,
		UploadMode:      ModeAsk,
		SessionDecisions: map[string]SessionDecision{
			rootKey: {SessionKey: rootKey, Decision: DecisionAllow},
		},
	}

	// Subagent inherits parent's Allow decision
	if got := EvaluateHookWithParent(pol, model.AgentAntigravity, "conv-child", "conv-root", "/work/app", "app", now); got != ActionAllow {
		t.Fatalf("expected subagent to inherit parent ActionAllow, got %q", got)
	}

	// EvaluateHook also inherits via RawMeta["parent_conversation_id"]
	subEv := &model.Event{
		AgentType: model.AgentAntigravity,
		SessionID: "conv-child",
		Project:   model.Project{Key: "app", WorkspacePath: "/work/app"},
		RawMeta:   map[string]any{"parent_conversation_id": "conv-root"},
	}
	if got := EvaluateHook(pol, subEv, now); got != ActionAllow {
		t.Fatalf("expected EvaluateHook to inherit parent ActionAllow from RawMeta, got %q", got)
	}

	// Child's own explicit Deny overrides parent's Allow
	pol.SessionDecisions[childKey] = SessionDecision{SessionKey: childKey, Decision: DecisionDeny}
	if got := EvaluateHookWithParent(pol, model.AgentAntigravity, "conv-child", "conv-root", "/work/app", "app", now); got != ActionDeny {
		t.Fatalf("expected child explicit DecisionDeny to override parent, got %q", got)
	}

	// Parent DeletedRemote causes subagent without own decision to be ActionDeny
	delete(pol.SessionDecisions, childKey)
	MarkSessionsDeletedRemote(&pol, []string{rootKey}, now)
	if got := EvaluateHookWithParent(pol, model.AgentAntigravity, "conv-child", "conv-root", "/work/app", "app", now); got != ActionDeny {
		t.Fatalf("expected subagent of deleted parent to return ActionDeny, got %q", got)
	}
}

func TestStagePendingPromptSubmitDebounceLatestPromptAndSubagent(t *testing.T) {
	homeDir := t.TempDir()
	t0 := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)

	pol := Policy{
		FrontendEnabled:        true,
		UploadMode:             ModeAsk,
		DefaultAllowProjectBox: true,
	}
	if err := Save(homeDir, pol); err != nil {
		t.Fatal(err)
	}

	proj := model.Project{
		Key:           "undecided-proj",
		Name:          "Undecided Proj",
		WorkspacePath: "/work/undecided-proj",
	}

	// 1. Prompt #1 (EventPromptSubmit) stages & returns shouldPrompt=true
	ev1 := model.Event{
		EventUID:  "evt-p1",
		AgentType: model.AgentClaude,
		HookEvent: model.EventPromptSubmit,
		SessionID: "sess-live-1",
		Prompt:    "First prompt in session",
		Project:   proj,
	}
	ps1, should1, err := StagePendingEvent(homeDir, ev1, t0)
	if err != nil || !should1 || ps1.LatestPrompt != "First prompt in session" {
		t.Fatalf("expected Prompt #1 shouldPrompt=true and LatestPrompt set, got should=%v ps=%+v err=%v", should1, ps1, err)
	}
	if err := MarkPendingPrompted(homeDir, ps1.SessionKey, t0); err != nil {
		t.Fatal(err)
	}

	// 2. Duplicate firing within 2s (t0+500ms) -> shouldPrompt=false
	evDup := model.Event{
		EventUID:  "evt-p1-dup",
		AgentType: model.AgentClaude,
		HookEvent: model.EventPromptSubmit,
		SessionID: "sess-live-1",
		Prompt:    "First prompt in session",
		Project:   proj,
	}
	_, shouldDup, err := StagePendingEvent(homeDir, evDup, t0.Add(500*time.Millisecond))
	if err != nil || shouldDup {
		t.Fatalf("expected duplicate EventPromptSubmit within 2s to return shouldPrompt=false, got should=%v err=%v", shouldDup, err)
	}

	// 3. Prompt #2 (>=2s later, t0+3s) -> updates LatestPrompt and returns shouldPrompt=true
	ev2 := model.Event{
		EventUID:  "evt-p2",
		AgentType: model.AgentClaude,
		HookEvent: model.EventPromptSubmit,
		SessionID: "sess-live-1",
		Prompt:    "Second prompt with new details",
		Project:   proj,
	}
	ps2, should2, err := StagePendingEvent(homeDir, ev2, t0.Add(3*time.Second))
	if err != nil || !should2 || ps2.LatestPrompt != "Second prompt with new details" || ps2.FirstPrompt != "First prompt in session" {
		t.Fatalf("expected Prompt #2 shouldPrompt=true & updated LatestPrompt, got should=%v ps=%+v err=%v", should2, ps2, err)
	}

	// 4. Subagent event stages under root pending session silently (shouldPrompt=false)
	evSub := model.Event{
		EventUID:  "evt-sub-1",
		AgentType: model.AgentClaude,
		HookEvent: model.EventPromptSubmit,
		SessionID: "sess-live-1",
		Prompt:    "Subagent inner step",
		Project:   proj,
		RawMeta:   map[string]any{"subagent_session_id": "sub-99"},
	}
	psSub, shouldSub, err := StagePendingEvent(homeDir, evSub, t0.Add(6*time.Second))
	if err != nil || shouldSub || psSub.EventCount != 4 {
		t.Fatalf("expected subagent staged with shouldPrompt=false and EventCount=4, got should=%v ps=%+v err=%v", shouldSub, psSub, err)
	}

	// 5. Missing SessionID synthesizes deterministic adhoc- ID
	evNoID := model.Event{
		EventUID:  "evt-noid",
		AgentType: model.AgentCursor,
		HookEvent: model.EventPromptSubmit,
		Prompt:    "Adhoc prompt",
		Project:   proj,
		RawMeta:   map[string]any{"transcript_path": "/tmp/cur.jsonl"},
	}
	psAdhoc, shouldAdhoc, err := StagePendingEvent(homeDir, evNoID, t0)
	if err != nil || !shouldAdhoc || !strings.HasPrefix(psAdhoc.SessionID, "adhoc-") {
		t.Fatalf("expected deterministic adhoc- session ID and shouldPrompt=true, got should=%v ps=%+v err=%v", shouldAdhoc, psAdhoc, err)
	}

	// 6. Resolving sess-live-1 with allowSession=true, projectDecision="" allows THAT session,
	// while a new session in the same undecided project still gets ActionHoldPending + shouldPrompt=true.
	q, err := queue.New(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	enq, err := ResolvePendingSession(homeDir, ps1.SessionKey, true, "", q, t0.Add(10*time.Second))
	if err != nil || enq != 4 {
		t.Fatalf("expected 4 enqueued events, got %d err=%v", enq, err)
	}
	updatedPol, err := LoadFrom(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	if got := EvaluateHook(updatedPol, &ev1, t0.Add(11*time.Second)); got != ActionAllow {
		t.Fatalf("expected resolved session ActionAllow, got %q", got)
	}
	evNewSess := &model.Event{
		EventUID:  "evt-new-sess",
		AgentType: model.AgentClaude,
		HookEvent: model.EventPromptSubmit,
		SessionID: "sess-live-2",
		Prompt:    "New session same project",
		Project:   proj,
	}
	if got := EvaluateHook(updatedPol, evNewSess, t0.Add(11*time.Second)); got != ActionHoldPending {
		t.Fatalf("expected new session in undecided project ActionHoldPending, got %q", got)
	}
	if _, shouldNew, err := StagePendingEvent(homeDir, *evNewSess, t0.Add(11*time.Second)); err != nil || !shouldNew {
		t.Fatalf("expected new session shouldPrompt=true, got should=%v err=%v", shouldNew, err)
	}
}

func TestOnboardingCompletedPersistence(t *testing.T) {
	homeDir := t.TempDir()

	// Default when policy.json is missing -> false
	p0, err := LoadFrom(homeDir)
	if err != nil {
		t.Fatalf("LoadFrom missing failed: %v", err)
	}
	if p0.OnboardingCompleted {
		t.Fatalf("expected OnboardingCompleted=false by default")
	}

	// Save with false / omitted -> loads as false
	p0.FrontendEnabled = true
	p0.UploadMode = ModeAsk
	if err := Save(homeDir, p0); err != nil {
		t.Fatalf("Save false failed: %v", err)
	}
	p1, err := LoadFrom(homeDir)
	if err != nil {
		t.Fatalf("LoadFrom false failed: %v", err)
	}
	if p1.OnboardingCompleted {
		t.Fatalf("expected OnboardingCompleted=false after save")
	}

	// Save with true -> loads as true
	p1.OnboardingCompleted = true
	if err := Save(homeDir, p1); err != nil {
		t.Fatalf("Save true failed: %v", err)
	}
	p2, err := LoadFrom(homeDir)
	if err != nil {
		t.Fatalf("LoadFrom true failed: %v", err)
	}
	if !p2.OnboardingCompleted {
		t.Fatalf("expected OnboardingCompleted=true after save")
	}
}

func TestTemporarySessionRuleIsolationAndSanitize(t *testing.T) {
	homeDir := t.TempDir()
	now := time.Date(2026, 12, 4, 17, 30, 0, 0, time.UTC)

	// Reproduce legacy policy with directory-bound rule carrying project_key="general"
	polPath, _ := PolicyPath(homeDir)
	legacyJSON := `{
  "frontend_enabled": true,
  "upload_mode": "ask",
  "default_allow_project_box": true,
  "project_rules": [
    {"path": "/Users/dev/hel", "project_key": "general", "project_name": "hel", "decision": "deny"}
  ]
}`
	if err := os.WriteFile(polPath, []byte(legacyJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	// SanitizePolicy directly strips "general" from directory-bound rule
	rawPol := Policy{
		FrontendEnabled: true,
		UploadMode:      ModeAsk,
		ProjectRules: []ProjectRule{
			{Path: "/Users/dev/hel", ProjectKey: "general", ProjectName: "hel", Decision: DecisionDeny},
		},
	}
	if !SanitizePolicy(&rawPol) {
		t.Fatalf("expected SanitizePolicy to report change")
	}
	if rawPol.ProjectRules[0].ProjectKey != "" || rawPol.ProjectRules[0].Path != "/Users/dev/hel" {
		t.Fatalf("unexpected sanitized rule: %+v", rawPol.ProjectRules[0])
	}

	// LoadFrom also auto-sanitizes legacy policy on read
	loaded, err := LoadFrom(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.ProjectRules[0].ProjectKey != "" {
		t.Fatalf("expected LoadFrom to clear general from path rule, got %+v", loaded.ProjectRules[0])
	}

	// WorkBuddy playground temporary session with Key="general" must NOT match /Users/dev/hel deny rule
	wbTempEv := &model.Event{
		AgentType: model.AgentWorkBuddy,
		SessionID: "wb-play-temp",
		HookEvent: model.EventPromptSubmit,
		Prompt:    "帮我写周报",
		Project: model.Project{
			Key:           "general",
			Name:          "临时会话",
			WorkspacePath: "/Users/dev/WorkBuddy/2026-12-04-17-30-00",
		},
	}
	if got := EvaluateHook(loaded, wbTempEv, now); got != ActionHoldPending {
		t.Fatalf("expected WorkBuddy temp session to evaluate to ActionHoldPending, got %q", got)
	}

	// /Users/dev/hel itself still matches its path rule and evaluates to ActionDeny
	helEv := &model.Event{
		AgentType: model.AgentCodex,
		SessionID: "cx-hel",
		HookEvent: model.EventPromptSubmit,
		Prompt:    "Check hel",
		Project:   model.Project{Key: "general", WorkspacePath: "/Users/dev/hel"},
	}
	if got := EvaluateHook(loaded, helEv, now); got != ActionDeny {
		t.Fatalf("expected /Users/dev/hel to remain ActionDeny, got %q", got)
	}

	// Stage & resolve temp session with projectDecision="" -> records ONLY SessionDecision, no new ProjectRule
	if _, _, err := StagePendingEvent(homeDir, *wbTempEv, now); err != nil {
		t.Fatal(err)
	}
	q, _ := queue.New(homeDir)
	if _, err := ResolvePendingSession(homeDir, SessionKey(model.AgentWorkBuddy, "wb-play-temp"), true, "", q, now); err != nil {
		t.Fatal(err)
	}
	afterSessionOnly, _ := LoadFrom(homeDir)
	if len(afterSessionOnly.ProjectRules) != 1 {
		t.Fatalf("expected no ProjectRule added when projectDecision is empty, got %+v", afterSessionOnly.ProjectRules)
	}

	// Stage & resolve another temp session with projectDecision=DecisionAllow -> adds Path="" ProjectKey="general" ProjectName="所有临时会话"
	wbTempEv2 := *wbTempEv
	wbTempEv2.SessionID = "wb-play-temp-2"
	if _, _, err := StagePendingEvent(homeDir, wbTempEv2, now); err != nil {
		t.Fatal(err)
	}
	if _, err := ResolvePendingSession(homeDir, SessionKey(model.AgentWorkBuddy, "wb-play-temp-2"), true, DecisionAllow, q, now); err != nil {
		t.Fatal(err)
	}
	afterTempRule, _ := LoadFrom(homeDir)
	if r, ok := MatchProjectRule(afterTempRule, "/Users/dev/WorkBuddy/2026-12-04-18-00-00", "general"); !ok || r.Path != "" || r.ProjectKey != "general" || r.ProjectName != "所有临时会话" || r.Decision != DecisionAllow {
		t.Fatalf("unexpected general temp rule: ok=%v rule=%+v", ok, r)
	}
}

func TestSanitizeAndSavePersistsCleanDiskPolicy(t *testing.T) {
	dir := t.TempDir()
	polPath, err := PolicyPath(dir)
	if err != nil {
		t.Fatal(err)
	}
	unsanitized := `{
  "frontend_enabled": true,
  "upload_mode": "ask",
  "default_allow_project_box": true,
  "project_rules": [
    {"path": "/tmp/codex-temp", "project_key": "general", "project_name": "codex-temp", "decision": "deny"}
  ]
}`
	if err := os.WriteFile(polPath, []byte(unsanitized), 0o600); err != nil {
		t.Fatal(err)
	}

	healed, err := SanitizeAndSave(dir)
	if err != nil {
		t.Fatalf("SanitizeAndSave failed: %v", err)
	}
	if !healed {
		t.Fatalf("expected SanitizeAndSave to return true for dirty policy.json")
	}

	rawBytes, err := os.ReadFile(polPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rawBytes), `"project_key"`) {
		t.Fatalf("expected \"project_key\" removed from sanitized policy.json on disk, got:\n%s", string(rawBytes))
	}

	// Calling SanitizeAndSave a second time is a no-op returning false.
	healed2, err := SanitizeAndSave(dir)
	if err != nil || healed2 {
		t.Fatalf("expected second SanitizeAndSave to return false, got (%v, %v)", healed2, err)
	}
}

func TestPendingSessionLifecycle(t *testing.T) {
	homeDir := t.TempDir()
	now := time.Date(2026, 12, 4, 11, 0, 0, 0, time.UTC)

	pol := Policy{
		FrontendEnabled:   true,
		UploadMode:        ModeAsk,
		CustomRedactTerms: []string{"acme-secret"},
	}
	if err := Save(homeDir, pol); err != nil {
		t.Fatal(err)
	}

	ev1 := model.Event{
		EventUID:  "evt-1",
		AgentType: model.AgentCodex,
		SessionID: "codex-1",
		HookEvent: model.EventTurnComplete,
		Model:     "gpt-5-codex",
		Prompt:    "Deploy acme-secret service",
		Project: model.Project{
			Key:           "my-proj",
			Name:          "My Proj",
			WorkspacePath: "/Users/dev/my-proj",
		},
		RawMeta: map[string]any{"conversation_title": "Deploy Service"},
	}
	ev2 := model.Event{
		EventUID:        "evt-2",
		AgentType:       model.AgentCodex,
		SessionID:       "codex-1",
		HookEvent:       model.EventTurnComplete,
		Model:           "gpt-5-codex",
		Prompt:          "Verify healthcheck",
		ResponseSummary: "Healthcheck OK for acme-secret",
		Project:         ev1.Project,
	}

	ps1, shouldPrompt1, err := StagePendingEvent(homeDir, ev1, now)
	if err != nil {
		t.Fatalf("StagePendingEvent 1 failed: %v", err)
	}
	if !shouldPrompt1 || ps1.EventCount != 1 || ps1.Title != "Deploy Service" {
		t.Fatalf("unexpected staged session 1: shouldPrompt=%v ps=%+v", shouldPrompt1, ps1)
	}

	// Duplicate EventUID does not increment EventCount
	psDup, _, err := StagePendingEvent(homeDir, ev1, now.Add(1*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if psDup.EventCount != 1 {
		t.Fatalf("expected duplicate EventUID not to double count, got %d", psDup.EventCount)
	}

	if err := MarkPendingPrompted(homeDir, ps1.SessionKey, now.Add(5*time.Second)); err != nil {
		t.Fatalf("MarkPendingPrompted failed: %v", err)
	}

	ps2, shouldPrompt2, err := StagePendingEvent(homeDir, ev2, now.Add(10*time.Second))
	if err != nil {
		t.Fatalf("StagePendingEvent 2 failed: %v", err)
	}
	if shouldPrompt2 || ps2.EventCount != 2 {
		t.Fatalf("expected shouldPrompt=false after MarkPendingPrompted and EventCount=2, got shouldPrompt=%v ps=%+v", shouldPrompt2, ps2)
	}

	// Stage a second session to verify ListPendingSessions ordering
	evOther := model.Event{
		EventUID:  "evt-other",
		AgentType: model.AgentClaude,
		SessionID: "claude-2",
		Prompt:    "Newer session",
		Project:   model.Project{Key: "other", Name: "Other", WorkspacePath: "/Users/dev/other"},
	}
	if _, _, err := StagePendingEvent(homeDir, evOther, now.Add(20*time.Second)); err != nil {
		t.Fatal(err)
	}

	list, err := ListPendingSessions(homeDir)
	if err != nil {
		t.Fatalf("ListPendingSessions failed: %v", err)
	}
	if len(list) != 2 || list[0].SessionKey != "claude-code:claude-2" || list[1].SessionKey != "codex:codex-1" {
		t.Fatalf("unexpected ListPendingSessions order: %+v", list)
	}

	gotPS, gotEvents, err := GetPendingSession(homeDir, ps1.SessionKey)
	if err != nil || gotPS.EventCount != 2 || len(gotEvents) != 2 {
		t.Fatalf("GetPendingSession unexpected: ps=%+v len=%d err=%v", gotPS, len(gotEvents), err)
	}

	// Approve codex:codex-1 and set project rule to Allow
	q, err := queue.New(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	enqueued, err := ResolvePendingSession(homeDir, ps1.SessionKey, true, DecisionAllow, q, now.Add(30*time.Second))
	if err != nil {
		t.Fatalf("ResolvePendingSession allow failed: %v", err)
	}
	if enqueued != 2 {
		t.Fatalf("expected 2 enqueued events, got %d", enqueued)
	}

	qItems, err := q.List()
	if err != nil || len(qItems) != 2 {
		t.Fatalf("expected 2 queued items, got %d err=%v", len(qItems), err)
	}
	for _, it := range qItems {
		if strings.Contains(it.Event.Prompt, "acme-secret") || strings.Contains(it.Event.ResponseSummary, "acme-secret") {
			t.Fatalf("expected custom redact term scrubbed before queue enqueue: %+v", it.Event)
		}
	}

	// Deny claude-code:claude-2 and set project rule to Deny
	deniedCount, err := ResolvePendingSession(homeDir, "claude-code:claude-2", false, DecisionDeny, q, now.Add(40*time.Second))
	if err != nil {
		t.Fatalf("ResolvePendingSession deny failed: %v", err)
	}
	if deniedCount != 0 {
		t.Fatalf("expected 0 enqueued on deny, got %d", deniedCount)
	}

	remaining, err := ListPendingSessions(homeDir)
	if err != nil || len(remaining) != 0 {
		t.Fatalf("expected 0 remaining pending sessions, got %+v err=%v", remaining, err)
	}

	updatedPol, err := LoadFrom(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	if updatedPol.SessionDecisions["codex:codex-1"].Decision != DecisionAllow {
		t.Fatalf("expected codex session allowed in policy")
	}
	if updatedPol.SessionDecisions["claude-code:claude-2"].Decision != DecisionDeny {
		t.Fatalf("expected claude session denied in policy")
	}
	if r, ok := MatchProjectRule(updatedPol, filepath.Clean("/Users/dev/my-proj"), "my-proj"); !ok || r.Decision != DecisionAllow {
		t.Fatalf("expected my-proj rule=allow, got ok=%v rule=%+v", ok, r)
	}
	if r, ok := MatchProjectRule(updatedPol, filepath.Clean("/Users/dev/other"), "other"); !ok || r.Decision != DecisionDeny {
		t.Fatalf("expected other rule=deny, got ok=%v rule=%+v", ok, r)
	}
}

func TestWindowsCaseInsensitiveProjectRules(t *testing.T) {
	var p Policy
	UpsertProjectRule(&p, ProjectRule{
		Path:        `C:\Work\Repo/`,
		ProjectKey:  "repo",
		ProjectName: "Repo",
		Decision:    DecisionAllow,
	})
	UpsertProjectRule(&p, ProjectRule{
		Path:        `c:/work/repo`,
		ProjectKey:  "repo",
		ProjectName: "Repo Updated",
		Decision:    DecisionDeny,
	})
	if len(p.ProjectRules) != 1 || p.ProjectRules[0].Decision != DecisionDeny || p.ProjectRules[0].ProjectName != "Repo Updated" {
		t.Fatalf("expected case-insensitive Windows upsert to update single rule, got %+v", p.ProjectRules)
	}

	if r, ok := MatchProjectRule(p, `c:\work\repo\packages\web`, ""); !ok || r.Decision != DecisionDeny {
		t.Fatalf("expected case-insensitive child path match, got ok=%v rule=%+v", ok, r)
	}
	if r, ok := MatchProjectRule(p, `C:/Work/Repo-Other`, ""); ok {
		t.Fatalf("expected sibling Windows directory not to match, got %+v", r)
	}
	if !RemoveProjectRule(&p, `C:/work/REPO`) {
		t.Fatalf("expected case-insensitive RemoveProjectRule to return true")
	}
	if len(p.ProjectRules) != 0 {
		t.Fatalf("expected 0 remaining rules, got %+v", p.ProjectRules)
	}
}

func TestAgentOverridesPersistenceAndSanitize(t *testing.T) {
	homeDir := t.TempDir()
	pol := Policy{
		FrontendEnabled: true,
		UploadMode:      ModeAsk,
	}

	UpsertAgentOverride(&pol, "WorkBuddy", AgentOverride{
		AppPath:    `D:\Software/WorkBuddy AI\WorkBuddy AI.exe`,
		ConfigPath: `D:\Configs\.workbuddy-ai/settings.json`,
		AutoScan:   false,
	})
	UpsertAgentOverride(&pol, "claude-code", AgentOverride{
		AppPath:    "/Applications/Claude.app/",
		ConfigPath: "/Users/dev/custom-claude/settings.json/",
		AutoScan:   true,
	})

	if err := Save(homeDir, pol); err != nil {
		t.Fatalf("Save agent overrides failed: %v", err)
	}

	loaded, err := LoadFrom(homeDir)
	if err != nil {
		t.Fatalf("LoadFrom failed: %v", err)
	}
	wb, ok := loaded.AgentOverrides["workbuddy"]
	if !ok {
		t.Fatalf("expected workbuddy override normalized key, got %+v", loaded.AgentOverrides)
	}
	if wb.AppPath != `D:\Software\WorkBuddy AI\WorkBuddy AI.exe` {
		t.Fatalf("unexpected cleaned Windows AppPath: %q", wb.AppPath)
	}
	if wb.ConfigPath != `D:\Configs\.workbuddy-ai\settings.json` {
		t.Fatalf("unexpected cleaned Windows ConfigPath: %q", wb.ConfigPath)
	}
	if wb.AutoScan || wb.UpdatedAt == "" {
		t.Fatalf("unexpected override metadata: %+v", wb)
	}

	cc := loaded.AgentOverrides["claude-code"]
	if cc.AppPath != "/Applications/Claude.app" || cc.ConfigPath != "/Users/dev/custom-claude/settings.json" || !cc.AutoScan {
		t.Fatalf("unexpected POSIX override: %+v", cc)
	}

	// Upserting empty paths removes the entry cleanly.
	UpsertAgentOverride(&loaded, "claude-code", AgentOverride{})
	if _, exists := loaded.AgentOverrides["claude-code"]; exists {
		t.Fatalf("expected empty upsert to remove claude-code override")
	}
	if !RemoveAgentOverride(&loaded, "workbuddy") {
		t.Fatalf("expected RemoveAgentOverride to return true")
	}
	if loaded.AgentOverrides != nil {
		t.Fatalf("expected nil AgentOverrides map after removing last entry, got %+v", loaded.AgentOverrides)
	}
}

func TestBroadHomeRuleAndTemporarySessionDoNotLeakToChildren(t *testing.T) {
	now := time.Date(2026, 12, 7, 11, 40, 0, 0, time.UTC)

	pol := Policy{
		FrontendEnabled: true,
		UploadMode:      ModeAsk,
		ProjectRules: []ProjectRule{
			{Path: `C:\Users\huoli`, ProjectName: "huoli", Decision: DecisionAllow},
			{Path: `/Users/alice`, ProjectName: "alice", Decision: DecisionAllow},
			{Path: `/home/alice`, ProjectName: "alice-linux", Decision: DecisionAllow},
			{Path: `E:\luoj\codex-project\test`, ProjectName: "test", Decision: DecisionAllow},
		},
	}

	// 1. Exact Windows home directory still matches when session cwd is literally C:\Users\huoli.
	if got := EvaluateHookWithParent(pol, model.AgentClaude, "cc-home", "", `C:\Users\huoli`, "huoli", now); got != ActionAllow {
		t.Fatalf("expected exact Windows home directory to match ActionAllow, got %q", got)
	}

	// 2. Codex temporary session inside Documents\Codex\... with Key="general" must NOT inherit C:\Users\huoli.
	if got := EvaluateHookWithParent(pol, model.AgentCodex, "cx-temp", "", `C:\Users\huoli\Documents\Codex\2026-12-07\hi`, "general", now); got != ActionHoldPending {
		t.Fatalf("expected temporary Codex session under Windows home to stay ActionHoldPending, got %q", got)
	}

	// 3. Regular project under Windows home must NOT inherit C:\Users\huoli rule.
	if got := EvaluateHookWithParent(pol, model.AgentCodex, "cx-repo", "", `C:\Users\huoli\my-new-repo`, "my-new-repo", now); got != ActionHoldPending {
		t.Fatalf("expected new repo under Windows home to stay ActionHoldPending, got %q", got)
	}

	// 4. macOS and Linux home directory rules must NOT cascade onto subdirectories.
	if got := EvaluateHookWithParent(pol, model.AgentCodex, "mac-repo", "", "/Users/alice/repo", "repo", now); got != ActionHoldPending {
		t.Fatalf("expected macOS subdir under /Users/alice to stay ActionHoldPending, got %q", got)
	}
	if got := EvaluateHookWithParent(pol, model.AgentCodex, "lin-repo", "", "/home/alice/repo", "repo", now); got != ActionHoldPending {
		t.Fatalf("expected Linux subdir under /home/alice to stay ActionHoldPending, got %q", got)
	}

	// 5. Non-home project directory still matches its own subdirectories for real projects.
	if got := EvaluateHookWithParent(pol, model.AgentCodex, "cx-proj-sub", "", `E:\luoj\codex-project\test\sub`, "test", now); got != ActionAllow {
		t.Fatalf("expected non-home project subdirectory to inherit ActionAllow, got %q", got)
	}

	// 6. Temporary session (Key="general") must NOT inherit ancestor non-home project directory rules.
	if got := EvaluateHookWithParent(pol, model.AgentCodex, "cx-proj-temp", "", `E:\luoj\codex-project\test\scratch`, "general", now); got != ActionHoldPending {
		t.Fatalf("expected temporary session inside non-home project dir to stay ActionHoldPending, got %q", got)
	}

	// 7. Explicit pathless ProjectKey="general" rule still applies to temporary sessions.
	withGeneralRule := pol
	UpsertProjectRule(&withGeneralRule, ProjectRule{
		Path:        "",
		ProjectKey:  "general",
		ProjectName: "所有临时会话",
		Decision:    DecisionAllow,
	})
	if got := EvaluateHookWithParent(withGeneralRule, model.AgentCodex, "cx-temp-allowed", "", `C:\Users\huoli\Documents\Codex\2026-12-07\hi`, "general", now); got != ActionAllow {
		t.Fatalf("expected pathless general rule to allow temporary session, got %q", got)
	}
}
