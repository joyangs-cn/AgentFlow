package sync

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/model"
	"modelreporter/agent-flow/internal/policy"
	"modelreporter/agent-flow/internal/queue"
	"modelreporter/agent-flow/internal/state"
)

func TestScanLocalSessionsAllFiveAgentsAndFilters(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)

	// 1. Claude Code (2 turns, 1 synced in state.Store -> partial)
	claudePath := filepath.Join(userHome, ".claude", "projects", "repo-alpha", "cl-1.jsonl")
	writeFile(t, claudePath, strings.Join([]string{
		`{"type":"ai-title","aiTitle":"Alpha Auth Fix","sessionId":"cl-1"}`,
		`{"type":"user","sessionId":"cl-1","cwd":"/work/alpha","timestamp":"2026-12-03T10:00:00Z","message":{"content":"Fix login with acme-secret-token"}}`,
		`{"type":"assistant","timestamp":"2026-12-03T10:01:00Z","message":{"model":"claude-sonnet-4-20250514","usage":{"input_tokens":100,"output_tokens":50},"content":[{"type":"text","text":"Fixed login"},{"type":"tool_use","name":"Edit","input":{"file_path":"auth.go"}}]}}`,
		`{"type":"user","sessionId":"cl-1","cwd":"/work/alpha","timestamp":"2026-12-04T09:00:00Z","message":{"content":"Add unit tests"}}`,
		`{"type":"assistant","timestamp":"2026-12-04T09:02:00Z","message":{"model":"claude-sonnet-4-20250514","usage":{"input_tokens":120,"output_tokens":60},"content":[{"type":"text","text":"Added tests"}]}}`,
	}, "\n")+"\n")

	// 2. Codex JSONL (Nov 29 - outside Dec 2..Dec 4 window, inside 30-day window)
	codexPath := filepath.Join(userHome, ".codex", "sessions", "2026", "11", "29", "rollout-cx-1.jsonl")
	writeFile(t, codexPath, strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"cx-1","cwd":"/work/beta"}}`,
		`{"type":"event_msg","timestamp":"2026-11-29T10:00:00Z","payload":{"type":"user_message","message":"Build beta CLI"}}`,
		`{"type":"event_msg","timestamp":"2026-11-29T10:01:00Z","payload":{"type":"agent_message","message":"Built beta CLI"}}`,
		`{"type":"event_msg","timestamp":"2026-11-29T10:01:01Z","payload":{"type":"token_count","info":{"model":"gpt-5-codex","total_token_usage":{"input_tokens":300,"output_tokens":80,"total_tokens":380}}}}`,
	}, "\n")+"\n")

	// 3. Antigravity
	agyPath := filepath.Join(userHome, ".gemini", "antigravity", "brain", "ag-1", ".system_generated", "logs", "transcript.jsonl")
	writeFile(t, agyPath, strings.Join([]string{
		`{"type":"USER_INPUT","created_at":"2026-12-03T12:00:00Z","cwd":"/work/gamma","content":"Refactor gamma"}`,
		`{"type":"PLANNER_RESPONSE","created_at":"2026-12-03T12:01:00Z","status":"DONE","model":"gemini-2.5-pro","input_tokens":200,"output_tokens":70,"content":"Refactored gamma"}`,
	}, "\n")+"\n")

	// 4. WorkBuddy
	wbPath := filepath.Join(userHome, ".workbuddy", "projects", "delta", "wb-1.jsonl")
	writeFile(t, wbPath, strings.Join([]string{
		`{"type":"message","role":"user","sessionId":"wb-1","cwd":"/work/delta","timestamp":"2026-12-04T08:00:00Z","content":[{"type":"input_text","text":"<user_query>Draft delta spec</user_query>"}]}`,
		`{"type":"message","role":"assistant","timestamp":"2026-12-04T08:01:00Z","providerData":{"messageId":"m1","model":"glm-5.4","rawUsage":{"prompt_tokens":150,"completion_tokens":50,"total_tokens":200}},"content":[{"type":"output_text","text":"Drafted spec"}]}`,
	}, "\n")+"\n")

	// 5. Cursor
	cursorPath := filepath.Join(userHome, ".cursor", "projects", "epsilon", "agent-transcripts", "cur-1.jsonl")
	writeFile(t, cursorPath, strings.Join([]string{
		`{"type":"user","session_id":"cur-1","cwd":"/work/epsilon","timestamp":"2026-12-02T14:00:00Z","text":"Check epsilon"}`,
		`{"type":"assistant","timestamp":"2026-12-02T14:01:00Z","model":"claude-3.7-sonnet","input_tokens":90,"output_tokens":30,"text":"Checked epsilon"}`,
	}, "\n")+"\n")

	// Mark claude-code:cl-1 as partial (1/2 turns synced) and antigravity:ag-1 as synced (1/1)
	stStore, err := state.NewStore(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := stStore.Save(model.AgentClaude, "cl-1", state.SessionState{TurnCount: 1, TranscriptPath: claudePath}); err != nil {
		t.Fatal(err)
	}
	if err := stStore.Save(model.AgentAntigravity, "ag-1", state.SessionState{TurnCount: 1, TranscriptPath: agyPath}); err != nil {
		t.Fatal(err)
	}

	// Policy: frontend ask mode, allow /work/gamma, mark cursor:cur-1 deleted remote
	pol := policy.Policy{
		FrontendEnabled: true,
		UploadMode:      policy.ModeAsk,
		ProjectRules: []policy.ProjectRule{
			{Path: "/work/gamma", ProjectKey: "gamma", Decision: policy.DecisionAllow},
		},
	}
	policy.MarkSessionsDeletedRemote(&pol, []string{"cursor:cur-1"}, now)
	if err := policy.Save(homeDir, pol); err != nil {
		t.Fatal(err)
	}

	cfg := config.Config{
		Employee: model.Employee{ID: "emp-1", Name: "Tester"},
	}

	// Scan 30 days -> all 5 agents appear
	res30, err := ScanLocalSessions(ScanOptions{
		HomeDir:  homeDir,
		UserHome: userHome,
		Config:   cfg,
		Days:     30,
		Now:      func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("ScanLocalSessions(30d) failed: %v", err)
	}
	if res30.Total != 5 {
		t.Fatalf("expected 5 sessions across 5 agents, got %d: %+v", res30.Total, res30.Sessions)
	}
	for _, ag := range []model.AgentType{model.AgentClaude, model.AgentCodex, model.AgentAntigravity, model.AgentWorkBuddy, model.AgentCursor} {
		if res30.ByAgent[string(ag)] != 1 {
			t.Fatalf("expected ByAgent[%s]=1, got %+v", ag, res30.ByAgent)
		}
	}

	byKey := make(map[string]LocalSessionItem)
	for _, s := range res30.Sessions {
		byKey[s.SessionKey] = s
	}
	if s := byKey["claude-code:cl-1"]; s.SyncStatus != "partial" || s.SyncedTurns != 1 || s.TurnCount != 2 || s.PolicyDecision != "ask" || s.Title != "Alpha Auth Fix" {
		t.Fatalf("unexpected claude item: %+v", s)
	}
	if s := byKey["antigravity:ag-1"]; s.SyncStatus != "synced" || s.SyncedTurns != 1 || s.PolicyDecision != "allow" {
		t.Fatalf("unexpected antigravity item: %+v", s)
	}
	if s := byKey["cursor:cur-1"]; s.SyncStatus != "unsynced" || s.PolicyDecision != "deny" {
		t.Fatalf("unexpected cursor item: %+v", s)
	}

	// Scan explicit StartDate/EndDate inclusive window (2026-12-02 .. 2026-12-04) -> excludes Nov 29 codex
	resWindow, err := ScanLocalSessions(ScanOptions{
		HomeDir:   homeDir,
		UserHome:  userHome,
		Config:    cfg,
		StartDate: "2026-12-02",
		EndDate:   "2026-12-04",
		Now:       func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("ScanLocalSessions(date window) failed: %v", err)
	}
	if resWindow.Total != 4 || resWindow.StartDate != "2026-12-02" || resWindow.EndDate != "2026-12-04" || resWindow.Days != 3 {
		t.Fatalf("unexpected date-window result: %+v", resWindow)
	}

	// Query + Project filters
	resFiltered, err := ScanLocalSessions(ScanOptions{
		HomeDir:  homeDir,
		UserHome: userHome,
		Config:   cfg,
		Days:     30,
		Project:  "delta",
		Query:    "spec",
		Now:      func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}
	if resFiltered.Total != 1 || resFiltered.Sessions[0].SessionKey != "workbuddy:wb-1" {
		t.Fatalf("unexpected filtered result: %+v", resFiltered)
	}
}

func TestPreviewAndSyncSelectedSessions(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)

	claudePath := filepath.Join(userHome, ".claude", "projects", "repo-a", "cl-sel.jsonl")
	writeFile(t, claudePath, strings.Join([]string{
		`{"type":"user","sessionId":"cl-sel","cwd":"/work/repo-a","timestamp":"2026-12-04T10:00:00Z","message":{"content":"Use internal-host.local with sk-ant-api03-1234567890abcdef"}}`,
		`{"type":"assistant","timestamp":"2026-12-04T10:01:00Z","message":{"model":"claude-sonnet-4-20250514","usage":{"input_tokens":50,"output_tokens":20},"content":[{"type":"text","text":"Connected to internal-host.local"}]}}`,
	}, "\n")+"\n")

	cursorPath := filepath.Join(userHome, ".cursor", "projects", "repo-b", "agent-transcripts", "cur-unsel.jsonl")
	writeFile(t, cursorPath, strings.Join([]string{
		`{"type":"user","session_id":"cur-unsel","cwd":"/work/repo-b","timestamp":"2026-12-04T11:00:00Z","text":"Unselected session"}`,
		`{"type":"assistant","timestamp":"2026-12-04T11:01:00Z","model":"gpt-4o","input_tokens":30,"output_tokens":10,"text":"Reply"}`,
	}, "\n")+"\n")

	// Pre-mark claude-code:cl-sel as DeletedRemote=true; SyncSelectedSessions must reset it to DecisionAllow & DeletedRemote=false.
	var pol policy.Policy
	pol.FrontendEnabled = true
	pol.UploadMode = policy.ModeAsk
	policy.MarkSessionsDeletedRemote(&pol, []string{"claude-code:cl-sel"}, now.Add(-1*time.Hour))
	if err := policy.Save(homeDir, pol); err != nil {
		t.Fatal(err)
	}

	opts := ScanOptions{
		HomeDir:  homeDir,
		UserHome: userHome,
		Config:   config.Config{Employee: model.Employee{ID: "emp-1", Name: "Tester"}},
		Days:     7,
		Now:      func() time.Time { return now },
	}

	preview, err := PreviewLocalSession(opts, "claude-code:cl-sel", []string{"internal-host.local"})
	if err != nil {
		t.Fatalf("PreviewLocalSession failed: %v", err)
	}
	if len(preview.Turns) != 1 {
		t.Fatalf("expected 1 turn in preview, got %d", len(preview.Turns))
	}
	if strings.Contains(preview.Turns[0].Prompt, "internal-host.local") || strings.Contains(preview.Turns[0].Prompt, "sk-ant-api03") {
		t.Fatalf("expected preview prompt redacted: %q", preview.Turns[0].Prompt)
	}
	if strings.Contains(preview.Turns[0].ResponseSummary, "internal-host.local") {
		t.Fatalf("expected preview response redacted: %q", preview.Turns[0].ResponseSummary)
	}

	// Sync ONLY claude-code:cl-sel
	sum, err := SyncSelectedSessions(SyncSelectedOptions{
		ScanOptions:       opts,
		SessionKeys:       []string{"claude-code:cl-sel"},
		CustomRedactTerms: []string{"internal-host.local"},
	})
	if err != nil {
		t.Fatalf("SyncSelectedSessions failed: %v", err)
	}
	if sum.SessionsScanned != 1 || sum.TurnsParsed != 1 || sum.EventsQueued != 1 {
		t.Fatalf("unexpected selective sync summary: %+v", sum)
	}

	q, err := queue.New(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	items, err := q.List()
	if err != nil || len(items) != 1 {
		t.Fatalf("expected 1 queued item, got %d err=%v", len(items), err)
	}
	if items[0].Event.SessionID != "cl-sel" || !strings.HasPrefix(items[0].Event.EventUID, "sync_") {
		t.Fatalf("unexpected queued event: %+v", items[0].Event)
	}
	if strings.Contains(items[0].Event.Prompt, "internal-host.local") || strings.Contains(items[0].Event.ResponseSummary, "internal-host.local") {
		t.Fatalf("custom redact term leaked in queued event: %+v", items[0].Event)
	}

	// Verify state.Store updated ONLY for claude-code:cl-sel, NOT cursor:cur-unsel
	stStore, _ := state.NewStore(homeDir)
	stSel, _ := stStore.Load(model.AgentClaude, "cl-sel")
	stUnsel, _ := stStore.Load(model.AgentCursor, "cur-unsel")
	if stSel.TurnCount != 1 || stSel.TranscriptOffset == 0 {
		t.Fatalf("expected selected session state updated, got %+v", stSel)
	}
	if stUnsel.TurnCount != 0 || stUnsel.TranscriptOffset != 0 {
		t.Fatalf("expected unselected session state untouched, got %+v", stUnsel)
	}

	// Verify policy decision updated to Allow and DeletedRemote=false
	updatedPol, err := policy.LoadFrom(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	sd := updatedPol.SessionDecisions["claude-code:cl-sel"]
	if sd.Decision != policy.DecisionAllow || sd.DeletedRemote {
		t.Fatalf("expected claude-code:cl-sel decision allow & deleted_remote=false, got %+v", sd)
	}

	// Re-scan shows cl-sel synced and cur-unsel unsynced
	resAfter, err := ScanLocalSessions(opts)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range resAfter.Sessions {
		switch s.SessionKey {
		case "claude-code:cl-sel":
			if s.SyncStatus != "synced" || s.PolicyDecision != "allow" {
				t.Fatalf("expected synced/allow after selective sync, got %+v", s)
			}
		case "cursor:cur-unsel":
			if s.SyncStatus != "unsynced" {
				t.Fatalf("expected cur-unsel still unsynced, got %+v", s)
			}
		}
	}
}

func TestScanLocalSessionsCodexSQLiteAndDateWindow(t *testing.T) {
	sqliteBin, err := exec.LookPath("sqlite3")
	if err != nil {
		t.Skip("sqlite3 CLI not available")
	}

	homeDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)

	ws := filepath.Join(userHome, "git", "proj-sql")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}

	stateDB := filepath.Join(userHome, ".codex", "state_5.sqlite")
	if err := os.MkdirAll(filepath.Dir(stateDB), 0o755); err != nil {
		t.Fatal(err)
	}
	tsOld := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC).Unix()
	tsTarget := time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC).Unix()
	runSQLiteScript(t, sqliteBin, stateDB, `
CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, metadata TEXT, position INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER);
CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT, status TEXT);
CREATE TABLE threads (
  id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
  source TEXT, model_provider TEXT, cwd TEXT, title TEXT, tokens_used INTEGER,
  model TEXT, git_origin_url TEXT, git_branch TEXT, archived INTEGER,
  first_user_message TEXT, name TEXT, project_id TEXT, thread_source TEXT
);
INSERT INTO threads VALUES
  ('sql-old', '/deleted/1.jsonl', `+itoa64(tsOld)+`, `+itoa64(tsOld)+`, 'vscode', 'openai', '`+filepath.ToSlash(ws)+`', 'Old task', 1000, 'gpt-5-codex', '', '', 0, 'Old prompt', 'Old task', NULL, 'user'),
  ('sql-target', '/deleted/2.jsonl', `+itoa64(tsTarget)+`, `+itoa64(tsTarget)+`, 'vscode', 'openai', '`+filepath.ToSlash(ws)+`', 'Target task', 2500, 'gpt-5-codex', '', '', 0, 'Target prompt', 'Target task', NULL, 'user');
`)

	res, err := ScanLocalSessions(ScanOptions{
		HomeDir:   homeDir,
		UserHome:  userHome,
		Config:    config.Config{Employee: model.Employee{ID: "emp-1"}},
		StartDate: "2026-12-03",
		EndDate:   "2026-12-03",
		Now:       func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("ScanLocalSessions failed: %v", err)
	}
	if res.Total != 1 || res.Sessions[0].SessionKey != "codex:sql-target" {
		t.Fatalf("expected only codex:sql-target inside 2026-12-03 window, got %+v", res)
	}

	// Sync SQLite-only session
	sum, err := SyncSelectedSessions(SyncSelectedOptions{
		ScanOptions: ScanOptions{
			HomeDir:   homeDir,
			UserHome:  userHome,
			Config:    config.Config{Employee: model.Employee{ID: "emp-1"}},
			StartDate: "2026-12-03",
			EndDate:   "2026-12-03",
			Now:       func() time.Time { return now },
		},
		SessionKeys: []string{"codex:sql-target"},
	})
	if err != nil || sum.EventsQueued != 1 {
		t.Fatalf("expected 1 queued event for codex sqlite session, got sum=%+v err=%v", sum, err)
	}

	resAfter, err := ScanLocalSessions(ScanOptions{
		HomeDir:   homeDir,
		UserHome:  userHome,
		Config:    config.Config{Employee: model.Employee{ID: "emp-1"}},
		StartDate: "2026-12-03",
		EndDate:   "2026-12-03",
		Now:       func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}
	if resAfter.Total != 1 || resAfter.Sessions[0].SyncStatus != "synced" {
		t.Fatalf("expected codex:sql-target synced after selective sync, got %+v", resAfter)
	}
}

func TestScanAndSyncFoldsSubagentsAndMultiFileTurnsIntoRootSession(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)

	ws := filepath.Join(userHome, "git", "my-repo")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. Antigravity root + FS subagent (no sqlite3 needed!)
	agRootPath := filepath.Join(userHome, ".gemini", "antigravity", "brain", "ag-root-1", ".system_generated", "logs", "transcript.jsonl")
	writeFile(t, agRootPath, strings.Join([]string{
		`{"type":"USER_INPUT","created_at":"2026-12-04T09:00:00Z","cwd":"`+filepath.ToSlash(ws)+`","content":"Build feature X"}`,
		`{"type":"PLANNER_RESPONSE","created_at":"2026-12-04T09:02:00Z","status":"DONE","model":"gemini-2.5-pro","input_tokens":100,"output_tokens":40,"content":"Root completed feature X"}`,
	}, "\n")+"\n")

	agSubMeta := filepath.Join(userHome, ".gemini", "antigravity", "brain", "ag-root-1", ".system_generated", "subagents", "ag-sub-1.json")
	writeFile(t, agSubMeta, `{"conversationId":"ag-sub-1","subagentDescriptor":{"typeName":"worker","role":"Explorer"},"workspaceUris":["file://`+filepath.ToSlash(ws)+`"]}`)

	agSubPath := filepath.Join(userHome, ".gemini", "antigravity", "brain", "ag-sub-1", ".system_generated", "logs", "transcript.jsonl")
	writeFile(t, agSubPath, strings.Join([]string{
		`{"type":"USER_INPUT","created_at":"2026-12-04T09:01:00Z","content":"Explore module Y"}`,
		`{"type":"PLANNER_RESPONSE","created_at":"2026-12-04T09:01:30Z","status":"DONE","model":"gemini-2.5-pro","input_tokens":80,"output_tokens":30,"content":"Found module Y"}`,
	}, "\n")+"\n")

	// 2. Codex root + subagent linked via session_meta.source.subagent.thread_spawn.parent_thread_id
	cxRootPath := filepath.Join(userHome, ".codex", "sessions", "2026", "12", "04", "rollout-cx-root.jsonl")
	writeFile(t, cxRootPath, strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"cx-root-1","cwd":"`+filepath.ToSlash(ws)+`"}}`,
		`{"type":"event_msg","timestamp":"2026-12-04T10:00:00Z","payload":{"type":"user_message","message":"Root codex prompt"}}`,
		`{"type":"event_msg","timestamp":"2026-12-04T10:03:00Z","payload":{"type":"agent_message","message":"Root codex done"}}`,
		`{"type":"event_msg","timestamp":"2026-12-04T10:03:01Z","payload":{"type":"token_count","info":{"model":"gpt-5-codex","total_token_usage":{"input_tokens":200,"output_tokens":50,"total_tokens":250}}}}`,
	}, "\n")+"\n")

	cxSubPath := filepath.Join(userHome, ".codex", "sessions", "2026", "12", "04", "rollout-cx-sub.jsonl")
	writeFile(t, cxSubPath, strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"cx-sub-1","cwd":"`+filepath.ToSlash(ws)+`","source":{"subagent":{"thread_spawn":{"parent_thread_id":"cx-root-1"}}}}}`,
		`{"type":"event_msg","timestamp":"2026-12-04T10:01:00Z","payload":{"type":"user_message","message":"Subagent codex prompt"}}`,
		`{"type":"event_msg","timestamp":"2026-12-04T10:01:30Z","payload":{"type":"agent_message","message":"Subagent codex done"}}`,
		`{"type":"event_msg","timestamp":"2026-12-04T10:01:31Z","payload":{"type":"token_count","info":{"model":"gpt-5-codex","total_token_usage":{"input_tokens":100,"output_tokens":20,"total_tokens":120}}}}`,
	}, "\n")+"\n")

	// Mark only ag-root-1 as synced (1 turn), leaving ag-sub-1 unsynced -> merged ag-root-1 should be "partial" (1/2)
	stStore, err := state.NewStore(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := stStore.Save(model.AgentAntigravity, "ag-root-1", state.SessionState{TurnCount: 1, TranscriptPath: agRootPath}); err != nil {
		t.Fatal(err)
	}

	scanOpts := ScanOptions{
		HomeDir:  homeDir,
		UserHome: userHome,
		Config:   config.Config{Employee: model.Employee{ID: "emp-1", Name: "Tester"}},
		Days:     7,
		Now:      func() time.Time { return now },
	}

	res, err := ScanLocalSessions(scanOpts)
	if err != nil {
		t.Fatalf("ScanLocalSessions failed: %v", err)
	}
	if res.Total != 2 {
		t.Fatalf("expected 2 merged root sessions (not 4), got %d: %+v", res.Total, res.Sessions)
	}

	byKey := make(map[string]LocalSessionItem)
	for _, s := range res.Sessions {
		byKey[s.SessionKey] = s
	}

	ag := byKey["antigravity:ag-root-1"]
	if ag.TurnCount != 2 || ag.SyncedTurns != 1 || ag.SyncStatus != "partial" || ag.SubagentCount != 1 {
		t.Fatalf("unexpected merged antigravity session: %+v", ag)
	}
	if ag.FirstPrompt != "Build feature X" || ag.LatestSummary != "Root completed feature X" || ag.Title != "Build feature X" {
		t.Fatalf("expected root-preferred title/prompt/summary, got %+v", ag)
	}
	if ag.Tokens.TotalTokens != 250 {
		t.Fatalf("expected aggregated tokens=250, got %+v", ag.Tokens)
	}

	cx := byKey["codex:cx-root-1"]
	if cx.TurnCount != 2 || cx.SyncedTurns != 0 || cx.SyncStatus != "unsynced" || cx.SubagentCount != 1 {
		t.Fatalf("unexpected merged codex session: %+v", cx)
	}
	if cx.FirstPrompt != "Root codex prompt" || cx.LatestSummary != "Root codex done" || cx.Tokens.TotalTokens != 370 {
		t.Fatalf("unexpected merged codex prompt/summary/tokens: %+v", cx)
	}

	// Preview separates subagent turns into SubagentSummaries and keeps clean root turns
	preview, err := PreviewLocalSession(scanOpts, "antigravity:ag-root-1", nil)
	if err != nil || len(preview.Turns) != 1 || preview.Turns[0].SessionID != "ag-root-1" {
		t.Fatalf("PreviewLocalSession unexpected turns: preview=%+v err=%v", preview, err)
	}
	if len(preview.SubagentSummaries) != 1 || preview.SubagentSummaries[0].SubagentName != "Explorer" ||
		preview.SubagentSummaries[0].TurnCount != 1 || preview.SubagentSummaries[0].TotalTokens != 110 {
		t.Fatalf("expected 1 folded subagent summary Explorer, got %+v", preview.SubagentSummaries)
	}

	// SyncSelectedSessions for codex:cx-root-1 enqueues both turns preserving original SessionIDs
	// and advances state.Store for BOTH cx-root-1 and cx-sub-1!
	sum, err := SyncSelectedSessions(SyncSelectedOptions{
		ScanOptions: scanOpts,
		SessionKeys: []string{"codex:cx-root-1"},
	})
	if err != nil {
		t.Fatalf("SyncSelectedSessions failed: %v", err)
	}
	if sum.SessionsScanned != 1 || sum.TurnsParsed != 2 || sum.EventsQueued != 2 {
		t.Fatalf("unexpected selective sync summary: %+v", sum)
	}

	q, _ := queue.New(homeDir)
	items, _ := q.List()
	if len(items) != 2 {
		t.Fatalf("expected 2 queued events, got %d", len(items))
	}
	seenIDs := map[string]bool{}
	for _, it := range items {
		seenIDs[it.Event.SessionID] = true
		if it.Event.SessionID == "cx-sub-1" && it.Event.RawMeta["parent_thread_id"] != "cx-root-1" {
			t.Fatalf("expected child event raw_meta.parent_thread_id preserved, got %+v", it.Event.RawMeta)
		}
	}
	if !seenIDs["cx-root-1"] || !seenIDs["cx-sub-1"] {
		t.Fatalf("expected original SessionIDs preserved in queued events, got %+v", seenIDs)
	}

	stRoot, _ := stStore.Load(model.AgentCodex, "cx-root-1")
	stSub, _ := stStore.Load(model.AgentCodex, "cx-sub-1")
	if stRoot.TurnCount != 1 || stRoot.TranscriptOffset == 0 || stSub.TurnCount != 1 || stSub.TranscriptOffset == 0 {
		t.Fatalf("expected state offsets advanced for both root and subagent: root=%+v sub=%+v", stRoot, stSub)
	}

	resAfter, err := ScanLocalSessions(scanOpts)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range resAfter.Sessions {
		if s.SessionKey == "codex:cx-root-1" && (s.SyncStatus != "synced" || s.SyncedTurns != 2) {
			t.Fatalf("expected codex:cx-root-1 fully synced (2/2) after selective sync, got %+v", s)
		}
	}
}

func TestScanLocalSessionsTodayStrictlyExcludesYesterday(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	cst := time.FixedZone("CST", 8*3600)
	now := time.Date(2026, 12, 4, 14, 30, 0, 0, cst)

	// Yesterday 22:00+08:00 (16.5h ago — must be excluded for strict local today Days=1)
	yestPath := filepath.Join(userHome, ".claude", "projects", "proj-a", "sess-yest.jsonl")
	writeFile(t, yestPath, strings.Join([]string{
		`{"type":"user","sessionId":"sess-yest","cwd":"/work/proj-a","timestamp":"2026-12-03T14:00:00Z","message":{"content":"Yesterday night prompt"}}`,
		`{"type":"assistant","timestamp":"2026-12-03T14:01:00Z","message":{"model":"claude-sonnet-4-20250514","usage":{"input_tokens":50,"output_tokens":20},"content":[{"type":"text","text":"Done yesterday"}]}}`,
	}, "\n")+"\n")

	// Today 09:00+08:00 (01:00Z — must be included)
	todayPath := filepath.Join(userHome, ".claude", "projects", "proj-a", "sess-today.jsonl")
	writeFile(t, todayPath, strings.Join([]string{
		`{"type":"user","sessionId":"sess-today","cwd":"/work/proj-a","timestamp":"2026-12-04T01:00:00Z","message":{"content":"Today morning prompt"}}`,
		`{"type":"assistant","timestamp":"2026-12-04T01:01:00Z","message":{"model":"claude-sonnet-4-20250514","usage":{"input_tokens":60,"output_tokens":25},"content":[{"type":"text","text":"Done today"}]}}`,
	}, "\n")+"\n")

	res, err := ScanLocalSessions(ScanOptions{
		HomeDir:     homeDir,
		UserHome:    userHome,
		Config:      config.Config{Employee: model.Employee{ID: "emp-1"}},
		Days:        1,
		TzOffsetMin: -480,
		Now:         func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("ScanLocalSessions failed: %v", err)
	}
	if res.StartDate != "2026-12-04" || res.EndDate != "2026-12-04" {
		t.Fatalf("expected StartDate=2026-12-04 EndDate=2026-12-04, got %s..%s", res.StartDate, res.EndDate)
	}
	if res.Total != 1 || res.Sessions[0].SessionKey != "claude-code:sess-today" {
		t.Fatalf("expected only today's session included, got %+v", res.Sessions)
	}
}

func TestPreviewLocalSessionClearsPlaceholdersAndFallsBackToSubagentTurns(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)

	// Claude session where root turn only used a tool (no assistant text -> placeholder "Used tools: Bash" would be generated)
	clPath := filepath.Join(userHome, ".claude", "projects", "proj-p", "cl-tool-only.jsonl")
	writeFile(t, clPath, strings.Join([]string{
		`{"type":"user","sessionId":"cl-tool-only","cwd":"/work/proj-p","timestamp":"2026-12-04T10:00:00Z","message":{"content":"Run build check"}}`,
		`{"type":"assistant","timestamp":"2026-12-04T10:00:10Z","message":{"model":"claude-sonnet-4-20250514","usage":{"input_tokens":50,"output_tokens":10},"content":[{"type":"tool_use","name":"Bash","input":{"command":"go test"}}]}}`,
	}, "\n")+"\n")

	// Antigravity subagent-only session (root has no transcript in window -> fallback to non-empty subagent turns)
	agSubMeta := filepath.Join(userHome, ".gemini", "antigravity", "brain", "ag-root-empty", ".system_generated", "subagents", "ag-sub-only.json")
	writeFile(t, agSubMeta, `{"conversationId":"ag-sub-only","subagentDescriptor":{"typeName":"worker","role":"Auditor"}}`)
	agSubPath := filepath.Join(userHome, ".gemini", "antigravity", "brain", "ag-sub-only", ".system_generated", "logs", "transcript.jsonl")
	writeFile(t, agSubPath, strings.Join([]string{
		`{"type":"USER_INPUT","created_at":"2026-12-04T11:00:00Z","content":"Audit module"}`,
		`{"type":"PLANNER_RESPONSE","created_at":"2026-12-04T11:01:00Z","status":"DONE","model":"gemini-2.5-pro","input_tokens":40,"output_tokens":20,"content":"Audit complete"}`,
	}, "\n")+"\n")

	opts := ScanOptions{
		HomeDir:  homeDir,
		UserHome: userHome,
		Config:   config.Config{Employee: model.Employee{ID: "emp-1"}},
		Days:     7,
		Now:      func() time.Time { return now },
	}

	prevTool, err := PreviewLocalSession(opts, "claude-code:cl-tool-only", nil)
	if err != nil || len(prevTool.Turns) != 1 {
		t.Fatalf("PreviewLocalSession tool-only failed: %+v err=%v", prevTool, err)
	}
	if prevTool.Turns[0].ResponseSummary == "" && strings.HasPrefix(prevTool.Turns[0].WorkSummary, "Used tools:") {
		t.Fatalf("expected Used tools placeholder cleared when ResponseSummary empty, got %q", prevTool.Turns[0].WorkSummary)
	}

	prevSubOnly, err := PreviewLocalSession(opts, "antigravity:ag-root-empty", nil)
	if err != nil {
		t.Fatalf("PreviewLocalSession subagent-only failed: %v", err)
	}
	if len(prevSubOnly.SubagentSummaries) != 1 || prevSubOnly.SubagentSummaries[0].SubagentName != "Auditor" {
		t.Fatalf("expected 1 Auditor subagent summary, got %+v", prevSubOnly.SubagentSummaries)
	}
	if len(prevSubOnly.Turns) != 1 || prevSubOnly.Turns[0].ResponseSummary != "Audit complete" {
		t.Fatalf("expected fallback to non-empty subagent turn, got %+v", prevSubOnly.Turns)
	}
}

func TestScanLocalSessionsIgnoresDeniedAndDeletedStaleState(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)

	// 1. Legacy state with TurnCount=1 & SyncedTurns=nil, but session is marked DecisionDeny
	wbDenyPath := filepath.Join(userHome, ".workbuddy", "projects", "Users-dev-WorkBuddy-2026-12-09-10-00-00", "wb-deny-legacy.jsonl")
	writeFile(t, wbDenyPath, strings.Join([]string{
		`{"type":"user","sessionId":"wb-deny-legacy","cwd":"/Users/dev/WorkBuddy/2026-12-09-10-00-00","timestamp":"2026-12-09T10:00:00Z","message":{"content":"hi"}}`,
		`{"type":"assistant","timestamp":"2026-12-09T10:00:05Z","message":{"model":"hy4-flash","usage":{"input_tokens":100,"output_tokens":20},"content":"hello"}}`,
	}, "\n")+"\n")

	// 2. Legacy state under a project rule with DecisionDeny
	clRuleDenyPath := filepath.Join(userHome, ".claude", "projects", "secret-dir", "cl-rule-deny.jsonl")
	writeFile(t, clRuleDenyPath, strings.Join([]string{
		`{"type":"user","sessionId":"cl-rule-deny","cwd":"/work/secret-dir","timestamp":"2026-12-09T10:10:00Z","message":{"content":"secret prompt"}}`,
		`{"type":"assistant","timestamp":"2026-12-09T10:10:05Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":50,"output_tokens":10},"content":"secret reply"}}`,
	}, "\n")+"\n")

	// 3. Explicit SyncedTurns=0 with TurnCount=2 (held pending or denied after turn 2 parsed)
	clZeroSyncedPath := filepath.Join(userHome, ".claude", "projects", "pending-dir", "cl-zero-synced.jsonl")
	writeFile(t, clZeroSyncedPath, strings.Join([]string{
		`{"type":"user","sessionId":"cl-zero-synced","cwd":"/work/pending-dir","timestamp":"2026-12-09T10:20:00Z","message":{"content":"turn 1"}}`,
		`{"type":"assistant","timestamp":"2026-12-09T10:20:05Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":50,"output_tokens":10},"content":"reply 1"}}`,
		`{"type":"user","sessionId":"cl-zero-synced","cwd":"/work/pending-dir","timestamp":"2026-12-09T10:21:00Z","message":{"content":"turn 2"}}`,
		`{"type":"assistant","timestamp":"2026-12-09T10:21:05Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":50,"output_tokens":10},"content":"reply 2"}}`,
	}, "\n")+"\n")

	// 4. Explicit SyncedTurns=1 with TurnCount=2 (partial upload, 2nd turn denied later)
	clPartialSyncedPath := filepath.Join(userHome, ".claude", "projects", "partial-dir", "cl-partial-synced.jsonl")
	writeFile(t, clPartialSyncedPath, strings.Join([]string{
		`{"type":"user","sessionId":"cl-partial-synced","cwd":"/work/partial-dir","timestamp":"2026-12-09T10:30:00Z","message":{"content":"t1"}}`,
		`{"type":"assistant","timestamp":"2026-12-09T10:30:05Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":50,"output_tokens":10},"content":"r1"}}`,
		`{"type":"user","sessionId":"cl-partial-synced","cwd":"/work/partial-dir","timestamp":"2026-12-09T10:31:00Z","message":{"content":"t2"}}`,
		`{"type":"assistant","timestamp":"2026-12-09T10:31:05Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":50,"output_tokens":10},"content":"r2"}}`,
	}, "\n")+"\n")

	stStore, err := state.NewStore(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := stStore.Save(model.AgentWorkBuddy, "wb-deny-legacy", state.SessionState{TurnCount: 1, TranscriptOffset: 100, TranscriptPath: wbDenyPath}); err != nil {
		t.Fatal(err)
	}
	if err := stStore.Save(model.AgentClaude, "cl-rule-deny", state.SessionState{TurnCount: 1, TranscriptOffset: 100, TranscriptPath: clRuleDenyPath}); err != nil {
		t.Fatal(err)
	}
	stZero := state.SessionState{TurnCount: 2, TranscriptOffset: 200, TranscriptPath: clZeroSyncedPath}
	stZero.SetSyncedTurns(0)
	if err := stStore.Save(model.AgentClaude, "cl-zero-synced", stZero); err != nil {
		t.Fatal(err)
	}
	stPartial := state.SessionState{TurnCount: 2, TranscriptOffset: 200, TranscriptPath: clPartialSyncedPath}
	stPartial.SetSyncedTurns(1)
	if err := stStore.Save(model.AgentClaude, "cl-partial-synced", stPartial); err != nil {
		t.Fatal(err)
	}

	pol := policy.Policy{
		FrontendEnabled: true,
		UploadMode:      policy.ModeAsk,
		ProjectRules: []policy.ProjectRule{
			{Path: "/work/secret-dir", ProjectKey: "secret-dir", Decision: policy.DecisionDeny},
		},
		SessionDecisions: map[string]policy.SessionDecision{
			"workbuddy:wb-deny-legacy": {SessionKey: "workbuddy:wb-deny-legacy", Decision: policy.DecisionDeny},
		},
	}
	if err := policy.Save(homeDir, pol); err != nil {
		t.Fatal(err)
	}

	res, err := ScanLocalSessions(ScanOptions{
		HomeDir:  homeDir,
		UserHome: userHome,
		Config:   config.Config{Employee: model.Employee{ID: "emp-1"}},
		Days:     7,
		Now:      func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("ScanLocalSessions failed: %v", err)
	}

	byKey := make(map[string]LocalSessionItem)
	for _, s := range res.Sessions {
		byKey[s.SessionKey] = s
	}

	if s := byKey["workbuddy:wb-deny-legacy"]; s.SyncStatus != "unsynced" || s.SyncedTurns != 0 || s.PolicyDecision != "deny" {
		t.Fatalf("expected denied legacy workbuddy unsynced/0/deny, got %+v", s)
	}
	if s := byKey["claude-code:cl-rule-deny"]; s.SyncStatus != "unsynced" || s.SyncedTurns != 0 || s.PolicyDecision != "deny" {
		t.Fatalf("expected project-denied legacy claude unsynced/0/deny, got %+v", s)
	}
	if s := byKey["claude-code:cl-zero-synced"]; s.SyncStatus != "unsynced" || s.SyncedTurns != 0 {
		t.Fatalf("expected explicit SyncedTurns=0 session unsynced/0, got %+v", s)
	}
	if s := byKey["claude-code:cl-partial-synced"]; s.SyncStatus != "partial" || s.SyncedTurns != 1 || s.TurnCount != 2 {
		t.Fatalf("expected explicit SyncedTurns=1 session partial 1/2, got %+v", s)
	}
}

func TestScanParsedTranscriptCacheHitInvalidationAndCutoffUIDConsistency(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)

	clPath := filepath.Join(userHome, ".claude", "projects", "proj-cache", "cl-cache-1.jsonl")
	writeFile(t, clPath, strings.Join([]string{
		`{"type":"user","sessionId":"cl-cache-1","cwd":"/work/proj-cache","timestamp":"2026-12-01T10:00:00Z","message":{"content":"Turn 1 old"}}`,
		`{"type":"assistant","timestamp":"2026-12-01T10:01:00Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":50,"output_tokens":10},"content":[{"type":"text","text":"Reply 1"}]}}`,
		`{"type":"user","sessionId":"cl-cache-1","cwd":"/work/proj-cache","timestamp":"2026-12-09T10:00:00Z","message":{"content":"Turn 2 recent"}}`,
		`{"type":"assistant","timestamp":"2026-12-09T10:01:00Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":80,"output_tokens":20},"content":[{"type":"text","text":"Reply 2"}]}}`,
	}, "\n")+"\n")
	// Set mtime older than the 1-second cache freshness guard so parsed transcript cache is exercised.
	oldWallTime := time.Now().Add(-30 * time.Second)
	if err := os.Chtimes(clPath, oldWallTime, oldWallTime); err != nil {
		t.Fatal(err)
	}

	opts30 := ScanOptions{
		HomeDir:  homeDir,
		UserHome: userHome,
		Config:   config.Config{Employee: model.Employee{ID: "emp-cache"}},
		Days:     30,
		Now:      func() time.Time { return now },
	}
	res30, err := ScanLocalSessions(opts30)
	if err != nil || res30.Total != 1 || res30.Sessions[0].TurnCount != 2 {
		t.Fatalf("expected 2 turns in 30d scan, got res=%+v err=%v", res30, err)
	}

	// Narrower window (Days=3) skips Turn 1 -> Turn 2 becomes sync-turn-1 (different EventUID/TurnID!).
	opts3 := opts30
	opts3.Days = 3
	res3, err := ScanLocalSessions(opts3)
	if err != nil || res3.Total != 1 || res3.Sessions[0].TurnCount != 1 {
		t.Fatalf("expected 1 turn in 3d scan, got res=%+v err=%v", res3, err)
	}
	prev3, err := PreviewLocalSession(opts3, "claude-code:cl-cache-1", nil)
	if err != nil || len(prev3.Turns) != 1 || prev3.Turns[0].TurnID != "sync-turn-1" {
		t.Fatalf("expected narrow cutoff turn ID reset to sync-turn-1, got %+v err=%v", prev3, err)
	}

	// Expanding back to 30d must NOT reuse stale 3d skipped-turn cache entry!
	prev30, err := PreviewLocalSession(opts30, "claude-code:cl-cache-1", nil)
	if err != nil || len(prev30.Turns) != 2 || prev30.Turns[1].TurnID != "sync-turn-2" {
		t.Fatalf("expected 30d preview to re-parse both turns with sync-turn-2, got %+v err=%v", prev30, err)
	}

	// Updating the file must invalidate cache immediately.
	appendLine := `{"type":"user","sessionId":"cl-cache-1","cwd":"/work/proj-cache","timestamp":"2026-12-10T09:00:00Z","message":{"content":"Turn 3 new"}}` + "\n" +
		`{"type":"assistant","timestamp":"2026-12-10T09:01:00Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":40,"output_tokens":10},"content":[{"type":"text","text":"Reply 3"}]}}` + "\n"
	f, err := os.OpenFile(clPath, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(appendLine)
	_ = f.Close()
	newWallTime := time.Now().Add(-10 * time.Second)
	_ = os.Chtimes(clPath, newWallTime, newWallTime)

	resAfterEdit, err := ScanLocalSessions(opts30)
	if err != nil || resAfterEdit.Total != 1 || resAfterEdit.Sessions[0].TurnCount != 3 {
		t.Fatalf("expected cache invalidated and 3 turns after edit, got res=%+v err=%v", resAfterEdit, err)
	}
}

func TestTargetedPreviewAndSyncWithSubagentsAndIgnoredDirs(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 12, 10, 15, 0, 0, 0, time.UTC)
	ws := filepath.Join(userHome, "repo", "fast-proj")
	_ = os.MkdirAll(ws, 0o755)

	// Antigravity valid session + irrelevant steps/artifacts files that must be ignored
	agRoot := filepath.Join(userHome, ".gemini", "antigravity", "brain", "ag-main", ".system_generated", "logs", "transcript.jsonl")
	writeFile(t, agRoot, strings.Join([]string{
		`{"type":"USER_INPUT","created_at":"2026-12-10T10:00:00Z","cwd":"`+filepath.ToSlash(ws)+`","content":"Main task"}`,
		`{"type":"GENERIC","text":"huge noise"}`,
		`{"type":"PLANNER_RESPONSE","created_at":"2026-12-10T10:01:00Z","status":"DONE","model":"gemini-2.5-pro","input_tokens":100,"output_tokens":40,"content":"Main done"}`,
	}, "\n")+"\n")
	writeFile(t, filepath.Join(userHome, ".gemini", "antigravity", "brain", "ag-main", ".system_generated", "steps", "1", "output.txt"), "ignored")
	writeFile(t, filepath.Join(userHome, ".gemini", "antigravity", "brain", "ag-main", ".system_generated", "subagents", "ag-child.json"), `{"conversationId":"ag-child","subagentDescriptor":{"role":"Researcher"}}`)
	writeFile(t, filepath.Join(userHome, ".gemini", "antigravity", "brain", "ag-child", ".system_generated", "logs", "transcript.jsonl"), strings.Join([]string{
		`{"type":"USER_INPUT","created_at":"2026-12-10T10:00:30Z","content":"Sub task"}`,
		`{"type":"PLANNER_RESPONSE","created_at":"2026-12-10T10:00:45Z","status":"DONE","model":"gemini-2.5-pro","input_tokens":50,"output_tokens":10,"content":"Sub done"}`,
	}, "\n")+"\n")

	// Cursor valid transcript + irrelevant terminals/mcps files
	curMain := filepath.Join(userHome, ".cursor", "projects", "fast-proj", "agent-transcripts", "cur-1", "cur-1.jsonl")
	writeFile(t, curMain, strings.Join([]string{
		`{"role":"user","timestamp":"2026-12-10T11:00:00Z","cwd":"`+filepath.ToSlash(ws)+`","message":{"content":"Cursor task"}}`,
		`{"role":"assistant","timestamp":"2026-12-10T11:00:20Z","message":{"model":"claude-4","content":"Cursor done"}}`,
	}, "\n")+"\n")
	writeFile(t, filepath.Join(userHome, ".cursor", "projects", "fast-proj", "terminals", "1.jsonl"), `{"role":"user","message":{"content":"Terminal noise"}}`+"\n")

	// Codex root + subagent linked via session_meta + unrelated Codex file
	writeFile(t, filepath.Join(userHome, ".codex", "sessions", "2026", "12", "10", "rollout-main.jsonl"), strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"cx-main","cwd":"`+filepath.ToSlash(ws)+`"}}`,
		`{"type":"event_msg","timestamp":"2026-12-10T12:00:00Z","payload":{"type":"user_message","message":"Codex root"}}`,
		`{"type":"event_msg","timestamp":"2026-12-10T12:00:10Z","payload":{"type":"agent_message","message":"Codex root ok"}}`,
	}, "\n")+"\n")
	writeFile(t, filepath.Join(userHome, ".codex", "sessions", "2026", "12", "10", "rollout-sub.jsonl"), strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"cx-sub","cwd":"`+filepath.ToSlash(ws)+`","source":{"subagent":{"thread_spawn":{"parent_thread_id":"cx-main"}}}}}`,
		`{"type":"event_msg","timestamp":"2026-12-10T12:00:03Z","payload":{"type":"user_message","message":"Codex sub"}}`,
		`{"type":"event_msg","timestamp":"2026-12-10T12:00:05Z","payload":{"type":"agent_message","message":"Codex sub ok"}}`,
	}, "\n")+"\n")
	writeFile(t, filepath.Join(userHome, ".codex", "sessions", "2026", "12", "10", "rollout-other.jsonl"), strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"cx-other","cwd":"`+filepath.ToSlash(ws)+`"}}`,
		`{"type":"event_msg","timestamp":"2026-12-10T12:05:00Z","payload":{"type":"user_message","message":"Other"}}`,
		`{"type":"event_msg","timestamp":"2026-12-10T12:05:10Z","payload":{"type":"agent_message","message":"Other ok"}}`,
	}, "\n")+"\n")

	opts := ScanOptions{
		HomeDir:  homeDir,
		UserHome: userHome,
		Config:   config.Config{Employee: model.Employee{ID: "emp-1"}},
		Days:     7,
		Now:      func() time.Time { return now },
	}

	res, err := ScanLocalSessions(opts)
	if err != nil {
		t.Fatalf("ScanLocalSessions failed: %v", err)
	}
	if res.Total != 4 {
		t.Fatalf("expected 4 sessions (ag-main, cur-1, cx-main, cx-other), got %d: %+v", res.Total, res.Sessions)
	}

	agPrev, err := PreviewLocalSession(opts, "antigravity:ag-main", nil)
	if err != nil || len(agPrev.Turns) != 1 || len(agPrev.SubagentSummaries) != 1 || agPrev.SubagentSummaries[0].SubagentName != "Researcher" {
		t.Fatalf("targeted antigravity preview failed: prev=%+v err=%v", agPrev, err)
	}

	cxPrev, err := PreviewLocalSession(opts, "codex:cx-main", nil)
	if err != nil || len(cxPrev.Turns) != 1 || len(cxPrev.SubagentSummaries) != 1 {
		t.Fatalf("targeted codex preview failed to fold subagent: prev=%+v err=%v", cxPrev, err)
	}

	curPrev, err := PreviewLocalSession(opts, "cursor:cur-1", nil)
	if err != nil || len(curPrev.Turns) != 1 || curPrev.Turns[0].Prompt != "Cursor task" {
		t.Fatalf("targeted cursor preview failed: prev=%+v err=%v", curPrev, err)
	}
}

func TestSyncAllLocalSessionsRespectsDisabledAndDenyAndIsIdempotent(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)

	clAllowedPath := filepath.Join(userHome, ".claude", "projects", "proj-a", "cl-allow.jsonl")
	clDeniedPath := filepath.Join(userHome, ".claude", "projects", "proj-a", "cl-deny.jsonl")
	clDeletedPath := filepath.Join(userHome, ".claude", "projects", "proj-a", "cl-deleted.jsonl")
	clOldPath := filepath.Join(userHome, ".claude", "projects", "proj-a", "cl-old.jsonl")
	cxPath := filepath.Join(userHome, ".codex", "sessions", "2026", "12", "15", "rollout-cx-disabled.jsonl")
	curPath := filepath.Join(userHome, ".cursor", "projects", "proj-c", "agent-transcripts", "cur-allow.jsonl")

	writeFile(t, clAllowedPath, strings.Join([]string{
		`{"type":"user","sessionId":"cl-allow","cwd":"/work/proj-a","timestamp":"2026-12-10T10:00:00Z","message":{"content":"Ship secret MY_TOP_SECRET"}}`,
		`{"type":"assistant","timestamp":"2026-12-10T10:01:00Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":50,"output_tokens":15},"content":[{"type":"text","text":"Done"}]}}`,
	}, "\n")+"\n")
	writeFile(t, clDeniedPath, strings.Join([]string{
		`{"type":"user","sessionId":"cl-deny","cwd":"/work/proj-a","timestamp":"2026-12-10T11:00:00Z","message":{"content":"Private task"}}`,
		`{"type":"assistant","timestamp":"2026-12-10T11:01:00Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":10,"output_tokens":5},"content":[{"type":"text","text":"Private"}]}}`,
	}, "\n")+"\n")
	writeFile(t, clDeletedPath, strings.Join([]string{
		`{"type":"user","sessionId":"cl-deleted","cwd":"/work/proj-a","timestamp":"2026-12-10T12:00:00Z","message":{"content":"Deleted remote"}}`,
		`{"type":"assistant","timestamp":"2026-12-10T12:01:00Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":10,"output_tokens":5},"content":[{"type":"text","text":"Deleted"}]}}`,
	}, "\n")+"\n")
	writeFile(t, clOldPath, strings.Join([]string{
		`{"type":"user","sessionId":"cl-old","cwd":"/work/proj-a","timestamp":"2026-10-01T10:00:00Z","message":{"content":"Very old task"}}`,
		`{"type":"assistant","timestamp":"2026-10-01T10:01:00Z","message":{"model":"claude-sonnet-4","usage":{"input_tokens":10,"output_tokens":5},"content":[{"type":"text","text":"Old"}]}}`,
	}, "\n")+"\n")
	oldTime := now.Add(-60 * 24 * time.Hour)
	if err := os.Chtimes(clOldPath, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}

	writeFile(t, cxPath, strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"cx-disabled","cwd":"/work/proj-cx"}}`,
		`{"type":"event_msg","timestamp":"2026-12-12T10:00:00Z","payload":{"type":"user_message","message":"Disabled agent"}}`,
		`{"type":"event_msg","timestamp":"2026-12-12T10:00:05Z","payload":{"type":"agent_message","message":"Ignored"}}`,
	}, "\n")+"\n")
	writeFile(t, curPath, strings.Join([]string{
		`{"role":"user","timestamp":"2026-12-14T09:00:00Z","message":{"content":[{"type":"text","text":"Cursor sync me"}]}}`,
		`{"role":"assistant","timestamp":"2026-12-14T09:00:05Z","message":{"content":[{"type":"text","text":"Cursor done"}]}}`,
	}, "\n")+"\n")

	pol := policy.Policy{
		FrontendEnabled:   true,
		UploadMode:        policy.ModeAuto,
		DisabledAgents:    []string{"codex"},
		CustomRedactTerms: []string{"MY_TOP_SECRET"},
		SessionDecisions: map[string]policy.SessionDecision{
			"claude-code:cl-deny":    {SessionKey: "claude-code:cl-deny", Decision: policy.DecisionDeny},
			"claude-code:cl-deleted": {SessionKey: "claude-code:cl-deleted", Decision: policy.DecisionAllow, DeletedRemote: true},
		},
	}
	if err := policy.Save(homeDir, pol); err != nil {
		t.Fatal(err)
	}

	syncOpts := SyncAllOptions{
		ScanOptions: ScanOptions{
			HomeDir:  homeDir,
			UserHome: userHome,
			Config:   config.Config{Employee: model.Employee{ID: "emp-1"}},
			Now:      func() time.Time { return now },
		},
	}

	summary, err := SyncAllLocalSessions(syncOpts)
	if err != nil {
		t.Fatalf("SyncAllLocalSessions failed: %v", err)
	}
	if summary.Days != DefaultDays {
		t.Fatalf("expected default %d days, got %d", DefaultDays, summary.Days)
	}
	if summary.SessionsScanned != 2 || summary.EventsQueued != 2 {
		t.Fatalf("expected 2 sessions / 2 events queued (cl-allow + cur-allow), got %+v", summary)
	}

	q, err := queue.New(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	items, err := q.List()
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 2 {
		t.Fatalf("expected 2 queued items, got %d", len(items))
	}
	seenKeys := map[string]bool{}
	for _, it := range items {
		sk := string(it.Event.AgentType) + ":" + it.Event.SessionID
		seenKeys[sk] = true
		if sk == "claude-code:cl-allow" && strings.Contains(it.Event.Prompt, "MY_TOP_SECRET") {
			t.Fatalf("expected custom secret redacted in queued prompt, got %q", it.Event.Prompt)
		}
	}
	if !seenKeys["claude-code:cl-allow"] || !seenKeys["cursor:cur-allow"] {
		t.Fatalf("unexpected queued sessions: %+v", seenKeys)
	}

	polAfter, _ := policy.LoadFrom(homeDir)
	if polAfter.SessionDecisions["claude-code:cl-allow"].Decision != policy.DecisionAllow ||
		polAfter.SessionDecisions["cursor:cur-allow"].Decision != policy.DecisionAllow {
		t.Fatalf("expected DecisionAllow persisted for synced sessions, got %+v", polAfter.SessionDecisions)
	}

	scanAfter, err := ScanLocalSessions(syncOpts.ScanOptions)
	if err != nil {
		t.Fatal(err)
	}
	byKey := map[string]LocalSessionItem{}
	for _, s := range scanAfter.Sessions {
		byKey[s.SessionKey] = s
	}
	if s := byKey["claude-code:cl-allow"]; s.SyncStatus != "synced" || s.SyncedTurns != 1 {
		t.Fatalf("expected cl-allow synced/1 after initial sync, got %+v", s)
	}
	if s := byKey["cursor:cur-allow"]; s.SyncStatus != "synced" || s.SyncedTurns != 1 {
		t.Fatalf("expected cur-allow synced/1 after initial sync, got %+v", s)
	}

	// Second call must be idempotent and skip already-synced sessions.
	summary2, err := SyncAllLocalSessions(syncOpts)
	if err != nil {
		t.Fatalf("second SyncAllLocalSessions failed: %v", err)
	}
	if summary2.SessionsScanned != 0 || summary2.EventsQueued != 0 {
		t.Fatalf("expected 0 sessions/events on idempotent re-run, got %+v", summary2)
	}
}
