package sync

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/installer"
	"modelreporter/agent-flow/internal/model"
	"modelreporter/agent-flow/internal/parser"
	"modelreporter/agent-flow/internal/policy"
	"modelreporter/agent-flow/internal/queue"
	"modelreporter/agent-flow/internal/state"
)

const (
	DefaultDays     = 30
	maxFileSizeByte = 50 << 20
)

// Options configures scanning and backfilling recent local agent transcripts.
type Options struct {
	HomeDir  string // MODEL_REPORTER_HOME (~/.model-reporter)
	UserHome string // User OS home (~)
	Config   config.Config
	Days     int
	Targets  []installer.Target
	DryRun   bool
	Now      func() time.Time
}

// AgentStats captures per-agent backfill counts.
type AgentStats struct {
	Sessions     int `json:"sessions"`
	Turns        int `json:"turns"`
	EventsQueued int `json:"events_queued"`
}

// Summary aggregates backfill results across all scanned agents.
type Summary struct {
	Days            int                            `json:"days"`
	SessionsScanned int                            `json:"sessions_scanned"`
	TurnsParsed     int                            `json:"turns_parsed"`
	EventsQueued    int                            `json:"events_queued"`
	ByAgent         map[model.AgentType]AgentStats `json:"by_agent"`
}

type parsedSession struct {
	SessionID      string
	Events         []model.Event
	LastCodexTotal *model.TokenUsage
}

// Run scans recent local agent session files (default 30 days), converts turns into
// deterministic idempotent events, enqueues them, and advances incremental state offsets.
func Run(opts Options) (Summary, error) {
	days := opts.Days
	if days <= 0 {
		days = DefaultDays
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	now := nowFn().UTC()
	cutoff := now.Add(-time.Duration(days) * 24 * time.Hour)

	userHome := strings.TrimSpace(opts.UserHome)
	if userHome == "" {
		var err error
		userHome, err = os.UserHomeDir()
		if err != nil {
			return Summary{}, err
		}
	}

	targets := opts.Targets
	if len(targets) == 0 {
		targets = installer.AllTargets()
	}

	var q *queue.Queue
	var stStore *state.Store
	if !opts.DryRun {
		var err error
		q, err = queue.New(opts.HomeDir)
		if err != nil {
			return Summary{}, err
		}
		stStore, err = state.NewStore(opts.HomeDir)
		if err != nil {
			return Summary{}, err
		}
	}

	pol, _ := policy.LoadFrom(opts.HomeDir)

	summary := Summary{
		Days:    days,
		ByAgent: make(map[model.AgentType]AgentStats),
	}

	for _, target := range targets {
		agent := targetToAgent(target)
		if agent == "" {
			continue
		}
		customDir := customAgentConfigDir(pol.AgentOverrides, agent)
		var agMeta *parser.AntigravityMetadata
		var wbMeta *parser.WorkBuddyMetadata
		var codexMeta *parser.CodexMetadata
		processedCodexSessions := make(map[string]bool)
		switch agent {
		case model.AgentAntigravity:
			agMeta = parser.LoadAntigravityMetadata(userHome, customDir)
		case model.AgentWorkBuddy:
			wbMeta = parser.LoadWorkBuddyMetadata(userHome, customDir)
		case model.AgentCodex:
			codexMeta = parser.LoadCodexMetadata(userHome, customDir)
		}
		files := discoverTranscriptFilesWithOverrides(userHome, agent, cutoff, pol.AgentOverrides)
		stats := summary.ByAgent[agent]

		for _, file := range files {
			info, err := os.Stat(file)
			if err != nil || info.IsDir() || info.Size() == 0 || info.Size() > maxFileSizeByte {
				continue
			}
			modTime := info.ModTime().UTC()

			sess, err := parseTranscriptFile(agent, file, opts.Config, cutoff, modTime, agMeta, wbMeta, codexMeta)
			if err != nil {
				continue
			}
			if agent == model.AgentCodex && sess.SessionID != "" && len(sess.Events) > 0 {
				processedCodexSessions[sess.SessionID] = true
			}

			stats.Sessions++
			summary.SessionsScanned++
			stats.Turns += len(sess.Events)
			summary.TurnsParsed += len(sess.Events)

			if !opts.DryRun {
				for _, ev := range sess.Events {
					if _, err := q.Enqueue(ev); err == nil {
						stats.EventsQueued++
						summary.EventsQueued++
					}
				}
				advanceSessionState(stStore, agent, sess.SessionID, file, info.Size(), len(sess.Events), sess.LastCodexTotal)
			}
		}

		if agent == model.AgentCodex && codexMeta != nil {
			sqliteSessions := backfillCodexFromSQLite(codexMeta, processedCodexSessions, opts.Config, cutoff)
			for _, sess := range sqliteSessions {
				stats.Sessions++
				summary.SessionsScanned++
				stats.Turns += len(sess.Events)
				summary.TurnsParsed += len(sess.Events)
				if !opts.DryRun {
					for _, ev := range sess.Events {
						if _, err := q.Enqueue(ev); err == nil {
							stats.EventsQueued++
							summary.EventsQueued++
						}
					}
				}
			}
		}

		if stats.Sessions > 0 || stats.Turns > 0 {
			summary.ByAgent[agent] = stats
		}
	}

	return summary, nil
}

func advanceSessionState(stStore *state.Store, agent model.AgentType, sessionID, transcriptPath string, fileSize int64, turnCount int, lastCodexTotal *model.TokenUsage) error {
	if stStore == nil {
		return nil
	}
	stateKey := parser.StateKey(sessionID, transcriptPath)
	if stateKey == "" {
		return nil
	}
	existing, _ := stStore.Load(agent, stateKey)
	if fileSize > existing.TranscriptOffset {
		existing.TranscriptOffset = fileSize
	}
	if transcriptPath != "" {
		existing.TranscriptPath = transcriptPath
	}
	if turnCount > existing.TurnCount {
		existing.TurnCount = turnCount
	}
	existing.SetSyncedTurns(existing.TurnCount)
	if lastCodexTotal != nil {
		existing.LastCodexTotal = lastCodexTotal
	}
	return stStore.Save(agent, stateKey, existing)
}

func targetToAgent(t installer.Target) model.AgentType {
	switch t {
	case installer.TargetClaude:
		return model.AgentClaude
	case installer.TargetCodex:
		return model.AgentCodex
	case installer.TargetAntigravity:
		return model.AgentAntigravity
	case installer.TargetWorkBuddy:
		return model.AgentWorkBuddy
	case installer.TargetCursor:
		return model.AgentCursor
	default:
		return ""
	}
}

func customAgentConfigDir(overrides map[string]policy.AgentOverride, agent model.AgentType) string {
	if len(overrides) == 0 {
		return ""
	}
	ov, ok := overrides[strings.ToLower(strings.TrimSpace(string(agent)))]
	if !ok {
		return ""
	}
	cfgPath := strings.TrimSpace(ov.ConfigPath)
	if cfgPath == "" {
		return ""
	}
	dir := filepath.Clean(cfgPath)
	if strings.HasSuffix(strings.ToLower(dir), ".json") {
		dir = filepath.Dir(dir)
	}
	if agent == model.AgentAntigravity && strings.EqualFold(filepath.Base(dir), "config") {
		dir = filepath.Dir(dir)
	}
	return dir
}

func discoverTranscriptFiles(userHome string, agent model.AgentType, cutoff time.Time) []string {
	return discoverTranscriptFilesWithOverrides(userHome, agent, cutoff, nil)
}

func discoverTranscriptFilesWithOverrides(userHome string, agent model.AgentType, cutoff time.Time, overrides map[string]policy.AgentOverride) []string {
	var roots []string
	var nameFilter func(path string, d fs.DirEntry) bool
	customDir := customAgentConfigDir(overrides, agent)

	switch agent {
	case model.AgentClaude:
		if customDir != "" {
			roots = append(roots, filepath.Join(customDir, "projects"))
		}
		roots = append(roots, filepath.Join(userHome, ".claude", "projects"))
		nameFilter = func(p string, d fs.DirEntry) bool {
			return strings.HasSuffix(d.Name(), ".jsonl") && !strings.HasPrefix(d.Name(), "agent-")
		}
	case model.AgentCodex:
		if customDir != "" {
			roots = append(roots,
				filepath.Join(customDir, "sessions"),
				filepath.Join(customDir, "archived_sessions"),
			)
		}
		roots = append(roots,
			filepath.Join(userHome, ".codex", "sessions"),
			filepath.Join(userHome, ".codex", "archived_sessions"),
		)
		nameFilter = func(p string, d fs.DirEntry) bool {
			return strings.HasSuffix(d.Name(), ".jsonl")
		}
	case model.AgentAntigravity:
		if customDir != "" {
			roots = append(roots,
				filepath.Join(customDir, "antigravity", "brain"),
				filepath.Join(customDir, "antigravity-cli", "brain"),
				filepath.Join(customDir, "antigravity-ide", "brain"),
			)
		}
		roots = append(roots,
			filepath.Join(userHome, ".gemini", "antigravity", "brain"),
			filepath.Join(userHome, ".gemini", "antigravity-cli", "brain"),
			filepath.Join(userHome, ".gemini", "antigravity-ide", "brain"),
		)
		nameFilter = func(p string, d fs.DirEntry) bool {
			return d.Name() == "transcript.jsonl"
		}
	case model.AgentWorkBuddy:
		if customDir != "" {
			roots = append(roots,
				filepath.Join(customDir, "projects"),
				filepath.Join(customDir, "sessions"),
			)
		}
		roots = append(roots,
			filepath.Join(userHome, ".workbuddy-ai", "projects"),
			filepath.Join(userHome, ".workbuddy-ai", "sessions"),
			filepath.Join(userHome, ".workbuddy", "projects"),
			filepath.Join(userHome, ".workbuddy", "sessions"),
			filepath.Join(userHome, ".codebuddy", "projects"),
			filepath.Join(userHome, ".codebuddy", "sessions"),
		)
		nameFilter = func(p string, d fs.DirEntry) bool {
			return strings.HasSuffix(d.Name(), ".jsonl")
		}
	case model.AgentCursor:
		if customDir != "" {
			roots = append(roots, filepath.Join(customDir, "projects"))
		}
		roots = append(roots, filepath.Join(userHome, ".cursor", "projects"))
		nameFilter = func(p string, d fs.DirEntry) bool {
			return strings.HasSuffix(d.Name(), ".jsonl") && strings.Contains(filepath.ToSlash(p), "/agent-transcripts/")
		}
	default:
		return nil
	}

	var matched []string
	seen := make(map[string]struct{})
	for _, root := range roots {
		if _, err := os.Stat(root); err != nil {
			continue
		}
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			if d.IsDir() {
				return nil
			}
			if !nameFilter(p, d) {
				return nil
			}
			info, statErr := d.Info()
			if statErr != nil || info.ModTime().UTC().Before(cutoff) {
				return nil
			}
			if _, ok := seen[p]; !ok {
				seen[p] = struct{}{}
				matched = append(matched, p)
			}
			return nil
		})
	}
	sort.Strings(matched)
	return matched
}

func readJSONLLines(path string) ([]map[string]any, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	reader := bufio.NewReaderSize(f, 64*1024)
	var entries []map[string]any
	for {
		line, err := reader.ReadBytes('\n')
		trimmed := bytes.TrimSpace(parser.StripBOM(line))
		if len(trimmed) > 0 {
			var entry map[string]any
			if json.Unmarshal(trimmed, &entry) == nil && entry != nil {
				entries = append(entries, entry)
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return entries, err
		}
	}
	return entries, nil
}

func parseTranscriptFile(agent model.AgentType, path string, cfg config.Config, cutoff, fallbackTime time.Time, agMeta *parser.AntigravityMetadata, wbMeta *parser.WorkBuddyMetadata, codexMeta *parser.CodexMetadata) (parsedSession, error) {
	entries, err := readJSONLLines(path)
	if err != nil {
		return parsedSession{}, err
	}
	switch agent {
	case model.AgentClaude:
		return parseClaudeHistory(path, entries, cfg, cutoff, fallbackTime), nil
	case model.AgentCodex:
		return parseCodexHistory(path, entries, cfg, cutoff, fallbackTime, codexMeta), nil
	case model.AgentAntigravity:
		return parseAntigravityHistory(path, entries, cfg, cutoff, fallbackTime, agMeta), nil
	case model.AgentWorkBuddy:
		return parseWorkBuddyHistory(path, entries, cfg, cutoff, fallbackTime, wbMeta), nil
	case model.AgentCursor:
		return parseCursorHistory(path, entries, cfg, cutoff, fallbackTime), nil
	default:
		return parsedSession{}, fmt.Errorf("unsupported agent: %s", agent)
	}
}

func parseTimestamp(entry map[string]any, fallback time.Time) time.Time {
	for _, key := range []string{"timestamp", "created_at", "createdAt", "time", "ts"} {
		if s := parser.FirstStr(entry, key); s != "" {
			if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
				return t.UTC()
			}
			if t, err := time.Parse(time.RFC3339, s); err == nil {
				return t.UTC()
			}
		}
		if n, ok := parser.Int64Val(entry[key]); ok && n > 0 {
			if n >= 1_000_000_000_000 {
				return time.UnixMilli(n).UTC()
			}
			if n >= 1_000_000_000 {
				return time.Unix(n, 0).UTC()
			}
		}
	}
	return fallback.UTC()
}

func deterministicUID(agent model.AgentType, sessionID, turnID string, ts time.Time, prompt string) string {
	raw := fmt.Sprintf("%s|%s|%s|%s|%s", agent, sessionID, turnID, ts.UTC().Format(time.RFC3339Nano), prompt)
	sum := sha256.Sum256([]byte(raw))
	return "sync_" + hex.EncodeToString(sum[:])[:24]
}

func buildBackfillEvent(
	agent model.AgentType,
	sessionID string,
	turnIdx int,
	workspacePath string,
	modelName string,
	prompt string,
	response string,
	tokens model.TokenUsage,
	toolsUsed []string,
	filesTouched []string,
	ts time.Time,
	sourcePath string,
	cfg config.Config,
) model.Event {
	turnID := fmt.Sprintf("sync-turn-%d", turnIdx)
	rawMeta := map[string]any{
		"backfill":        true,
		"transcript_path": sourcePath,
	}
	ev := parser.FinalizeEvent(
		agent,
		model.EventTurnComplete,
		sessionID,
		turnID,
		workspacePath,
		modelName,
		prompt,
		response,
		tokens,
		toolsUsed,
		filesTouched,
		0,
		"completed",
		rawMeta,
		cfg,
		ts,
	)
	ev.EventUID = deterministicUID(agent, sessionID, turnID, ts, prompt)
	ev.Timestamp = ts.UTC().Format(time.RFC3339)
	return *ev
}

func parseClaudeHistory(path string, entries []map[string]any, cfg config.Config, cutoff, fallback time.Time) parsedSession {
	sessionID := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	var workspace, aiTitle string
	var events []model.Event

	var curPrompt, curResp, curModel string
	usageByMsgID := make(map[string]model.TokenUsage)
	var anonUsage model.TokenUsage
	var curTools, curFiles []string
	var curTime time.Time
	hasTurnData := false
	turnIdx := 0

	flushTurn := func() {
		if !hasTurnData {
			return
		}
		curTokens := parser.SumClaudeMessageUsage(usageByMsgID, anonUsage)
		ts := curTime
		if ts.IsZero() {
			ts = fallback
		}
		if !ts.Before(cutoff) && (curPrompt != "" || curResp != "" || parser.HasAnyToken(curTokens)) {
			turnIdx++
			events = append(events, buildBackfillEvent(
				model.AgentClaude, sessionID, turnIdx, workspace, curModel,
				curPrompt, curResp, curTokens, curTools, curFiles, ts, path, cfg,
			))
		}
		curPrompt, curResp, curModel = "", "", ""
		usageByMsgID = make(map[string]model.TokenUsage)
		anonUsage = model.TokenUsage{}
		curTools, curFiles = nil, nil
		curTime = time.Time{}
		hasTurnData = false
	}

	for _, entry := range entries {
		if s := parser.FirstStr(entry, "sessionId", "session_id"); s != "" {
			sessionID = s
		}
		if c := parser.FirstStr(entry, "cwd", "workspace_path"); c != "" {
			workspace = c
		}
		entryType := parser.FirstStr(entry, "type")
		msg := parser.MapVal(entry, "message")
		switch entryType {
		case "ai-title":
			if t := parser.FirstStr(entry, "aiTitle", "title"); t != "" {
				aiTitle = strings.TrimSpace(t)
			}
		case "user":
			if isMeta, ok := entry["isMeta"].(bool); ok && isMeta {
				continue
			}
			var text string
			if msg != nil {
				text = parser.ExtractAnthropicContentText(msg["content"])
			} else {
				text = parser.FirstStr(entry, "prompt", "text", "content")
			}
			text = parser.CleanClaudePrompt(text)
			if text == "" {
				continue
			}
			if hasTurnData && (curResp != "" || len(usageByMsgID) > 0 || parser.HasAnyToken(anonUsage)) {
				flushTurn()
			}
			curPrompt = text
			curTime = parseTimestamp(entry, fallback)
			hasTurnData = true
		case "assistant":
			src := msg
			if src == nil {
				src = entry
			}
			if m := parser.FirstStr(src, "model"); m != "" {
				curModel = m
			}
			if um := parser.MapVal(src, "usage"); um != nil {
				u := parser.ExtractUsage(um)
				u.Normalize()
				parser.AddClaudeMessageUsage(parser.FirstStr(src, "id"), u, usageByMsgID, &anonUsage)
			}
			text, tools, files := parser.ExtractAnthropicAssistantContent(src["content"])
			if text != "" {
				curResp = text
			}
			for _, t := range tools {
				parser.AddUnique(&curTools, t)
			}
			for _, f := range files {
				parser.AddUnique(&curFiles, f)
			}
			if t := parseTimestamp(entry, time.Time{}); !t.IsZero() {
				curTime = t
			}
			hasTurnData = true
		}
	}
	flushTurn()
	if aiTitle != "" {
		for i := range events {
			events[i].RawMeta["conversation_title"] = aiTitle
			if events[i].Project.Key == "general" {
				events[i].Project.Name = "临时会话 · " + aiTitle
			}
		}
	}
	return parsedSession{SessionID: sessionID, Events: events}
}

func parseCodexHistory(path string, entries []map[string]any, cfg config.Config, cutoff, fallback time.Time, codexMeta *parser.CodexMetadata) parsedSession {
	sessionID := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	var workspace, curModel, curPrompt, curResp, parentThreadID string
	var curTools, curFiles []string
	var curTime time.Time
	var prevTotal, latestTotal, prevSeenTotal *model.TokenUsage
	var lastSum model.TokenUsage
	var hasLast, hasTurn bool
	var events []model.Event
	turnIdx := 0

	flushTurn := func() {
		if !hasTurn {
			return
		}
		var turnTokens model.TokenUsage
		if latestTotal != nil {
			if prevTotal != nil {
				turnTokens = parser.DiffTokenUsage(*latestTotal, *prevTotal)
			} else if hasLast {
				turnTokens = lastSum
			} else {
				turnTokens = *latestTotal
			}
			copied := *latestTotal
			prevTotal = &copied
		} else if hasLast {
			turnTokens = lastSum
		}

		ts := curTime
		if ts.IsZero() {
			ts = fallback
		}
		if !ts.Before(cutoff) && (curPrompt != "" || curResp != "" || parser.HasAnyToken(turnTokens)) {
			turnIdx++
			events = append(events, buildBackfillEvent(
				model.AgentCodex, sessionID, turnIdx, workspace, curModel,
				curPrompt, curResp, turnTokens, curTools, curFiles, ts, path, cfg,
			))
		}
		curPrompt, curResp = "", ""
		curTools, curFiles = nil, nil
		curTime = time.Time{}
		lastSum = model.TokenUsage{}
		hasLast, hasTurn = false, false
	}

	for _, entry := range entries {
		entryType := parser.FirstStr(entry, "type")
		p := parser.MapVal(entry, "payload")
		if p == nil {
			p = entry
		}
		switch entryType {
		case "session_meta":
			if id := parser.FirstStr(p, "id", "session_id"); id != "" {
				sessionID = id
			}
			if parentThreadID == "" {
				if pid := parser.ExtractCodexParentThreadID(p["source"]); pid != "" {
					parentThreadID = pid
				} else if pid := parser.FirstStr(p, "parent_thread_id", "parentThreadId"); pid != "" {
					parentThreadID = pid
				}
			}
			if c := parser.FirstStr(p, "cwd"); c != "" {
				workspace = c
			}
			if m := parser.FirstStr(p, "model"); m != "" {
				curModel = m
			} else if bi := parser.MapVal(p, "base_instructions"); bi != nil {
				if prov := parser.MapVal(bi, "provenance"); prov != nil {
					if pm := parser.FirstStr(prov, "model"); pm != "" {
						curModel = pm
					}
				}
			}
		case "turn_context":
			if c := parser.FirstStr(p, "cwd"); c != "" {
				workspace = c
			}
			if m := parser.FirstStr(p, "model"); m != "" {
				curModel = m
			}
		case "response_item":
			switch parser.FirstStr(p, "type") {
			case "message":
				role := parser.FirstStr(p, "role")
				text := parser.ExtractCodexMessageText(p["content"])
				if role == "user" && text != "" {
					if parser.IsCodexInjectedBoilerplate(text) {
						continue
					}
					if hasTurn && (curResp != "" || latestTotal != nil || hasLast) {
						flushTurn()
					}
					curPrompt = text
					curTime = parseTimestamp(entry, fallback)
					hasTurn = true
				} else if role == "assistant" && text != "" {
					curResp = text
					if t := parseTimestamp(entry, time.Time{}); !t.IsZero() {
						curTime = t
					}
					hasTurn = true
				}
			case "function_call", "custom_tool_call", "tool_call":
				if name := parser.FirstStr(p, "name", "tool_name"); name != "" {
					parser.AddUnique(&curTools, name)
				}
				if args, ok := p["arguments"]; ok {
					parser.ExtractFilesFromValue(args, &curFiles)
				}
				if input, ok := p["input"]; ok {
					parser.ExtractFilesFromValue(input, &curFiles)
				}
				hasTurn = true
			}
		case "event_msg":
			switch parser.FirstStr(p, "type") {
			case "user_message":
				if msg := parser.FirstStr(p, "message", "text"); msg != "" {
					if parser.IsCodexInjectedBoilerplate(msg) {
						continue
					}
					if hasTurn && (curResp != "" || latestTotal != nil || hasLast) {
						flushTurn()
					}
					curPrompt = msg
					curTime = parseTimestamp(entry, fallback)
					hasTurn = true
				}
			case "agent_message":
				if msg := parser.FirstStr(p, "message", "text"); msg != "" {
					curResp = msg
					if t := parseTimestamp(entry, time.Time{}); !t.IsZero() {
						curTime = t
					}
					hasTurn = true
				}
			case "token_count":
				info := parser.MapVal(p, "info")
				if info == nil {
					info = p
				}
				if m := parser.FirstStr(info, "model"); m != "" {
					curModel = m
				}
				var curTot *model.TokenUsage
				if tm := parser.MapVal(info, "total_token_usage"); tm != nil {
					u := parser.ExtractUsage(tm)
					u.Normalize()
					curTot = &u
				}
				if lm := parser.MapVal(info, "last_token_usage"); lm != nil {
					if curTot == nil || prevSeenTotal == nil || !parser.TokensEqual(*curTot, *prevSeenTotal) {
						u := parser.ExtractUsage(lm)
						u.Normalize()
						lastSum.Add(u)
						hasLast = true
					}
				}
				if curTot != nil {
					latestTotal = curTot
					prevSeenTotal = curTot
				}
				if t := parseTimestamp(entry, time.Time{}); !t.IsZero() {
					curTime = t
				}
				hasTurn = true
			}
		}
	}
	flushTurn()

	if len(events) > 0 && codexMeta != nil {
		resolvedProj, tm := codexMeta.ResolveProject(sessionID, workspace)
		if parentThreadID == "" {
			if tm.ParentThreadID != "" {
				parentThreadID = tm.ParentThreadID
			} else {
				parentThreadID = codexMeta.ParentByChild[sessionID]
			}
		}
		for i := range events {
			events[i].Project = resolvedProj
			if tm.Name != "" {
				events[i].RawMeta["conversation_title"] = tm.Name
			}
			if events[i].Model == "" && tm.Model != "" {
				events[i].Model = tm.Model
			}
		}
	}
	if parentThreadID != "" && parentThreadID != sessionID {
		for i := range events {
			events[i].RawMeta["parent_thread_id"] = parentThreadID
		}
	}

	return parsedSession{SessionID: sessionID, Events: events, LastCodexTotal: prevTotal}
}

func backfillCodexFromSQLite(codexMeta *parser.CodexMetadata, processed map[string]bool, cfg config.Config, cutoff time.Time) []parsedSession {
	if codexMeta == nil || len(codexMeta.Threads) == 0 {
		return nil
	}
	cutoffUnix := cutoff.Unix()
	var missing []parser.CodexThreadMeta
	var missingIDs []string
	for id, tm := range codexMeta.Threads {
		if id == "" || processed[id] || tm.UpdatedAt < cutoffUnix {
			continue
		}
		missing = append(missing, tm)
		missingIDs = append(missingIDs, id)
	}
	if len(missing) == 0 {
		return nil
	}
	sort.Strings(missingIDs)
	sort.Slice(missing, func(i, j int) bool {
		if missing[i].UpdatedAt != missing[j].UpdatedAt {
			return missing[i].UpdatedAt < missing[j].UpdatedAt
		}
		return missing[i].ID < missing[j].ID
	})

	turnsByThread := parser.LoadCodexHistoryTurns(codexMeta.HistoryDBPath, missingIDs, cutoffUnix)
	var sessions []parsedSession

	for _, tm := range missing {
		resolvedProj, resolvedMeta := codexMeta.ResolveProject(tm.ID, tm.CWD)
		sourcePath := tm.RolloutPath
		if sourcePath == "" {
			if codexMeta.HistoryDBPath != "" {
				sourcePath = codexMeta.HistoryDBPath + "#" + tm.ID
			} else {
				sourcePath = codexMeta.StateDBPath + "#" + tm.ID
			}
		}
		modelName := strings.TrimSpace(tm.Model)
		if modelName == "" {
			modelName = resolvedMeta.Model
		}
		turns := turnsByThread[tm.ID]

		var validTurns []parser.CodexSQLiteTurn
		for i, tr := range turns {
			isLast := i == len(turns)-1
			if tr.Prompt == "" && tr.Response == "" && !(isLast && tm.TokensUsed > 0) {
				continue
			}
			ts := tr.Timestamp
			if ts.IsZero() && tm.UpdatedAt > 0 {
				ts = time.Unix(tm.UpdatedAt, 0).UTC()
			}
			if !ts.IsZero() && ts.Before(cutoff) {
				continue
			}
			tr.Timestamp = ts
			validTurns = append(validTurns, tr)
		}

		var events []model.Event
		if len(validTurns) > 0 {
			for i, tr := range validTurns {
				var tok model.TokenUsage
				if i == len(validTurns)-1 && tm.TokensUsed > 0 {
					tok = model.TokenUsage{TotalTokens: tm.TokensUsed}
				}
				prompt := tr.Prompt
				if prompt == "" && i == 0 {
					prompt = firstNonBoilerplateCodexText(tm.FirstUserMessage, tm.Title, tm.Name)
				}
				ev := buildBackfillEvent(
					model.AgentCodex, tm.ID, i+1, resolvedProj.WorkspacePath, modelName,
					prompt, tr.Response, tok, tr.ToolsUsed, tr.FilesTouched, tr.Timestamp, sourcePath, cfg,
				)
				ev.Project = resolvedProj
				ev.DurationMs = tr.DurationMs
				if tr.Status != "" {
					ev.Status = tr.Status
				}
				ev.RawMeta["source"] = "codex_history_sqlite"
				if resolvedMeta.Name != "" {
					ev.RawMeta["conversation_title"] = resolvedMeta.Name
				}
				if tm.ParentThreadID != "" {
					ev.RawMeta["parent_thread_id"] = tm.ParentThreadID
				}
				events = append(events, ev)
			}
		} else if tm.TokensUsed > 0 || tm.Title != "" || tm.FirstUserMessage != "" {
			tsSec := tm.UpdatedAt
			if tsSec <= 0 {
				tsSec = tm.CreatedAt
			}
			if tsSec > 0 {
				ts := time.Unix(tsSec, 0).UTC()
				if !ts.Before(cutoff) {
					prompt := firstNonBoilerplateCodexText(tm.FirstUserMessage, tm.Title, tm.Name)
					var tok model.TokenUsage
					if tm.TokensUsed > 0 {
						tok = model.TokenUsage{TotalTokens: tm.TokensUsed}
					}
					if prompt != "" || parser.HasAnyToken(tok) {
						ev := buildBackfillEvent(
							model.AgentCodex, tm.ID, 1, resolvedProj.WorkspacePath, modelName,
							prompt, "", tok, nil, nil, ts, sourcePath, cfg,
						)
						ev.Project = resolvedProj
						ev.RawMeta["source"] = "codex_state_sqlite"
						if resolvedMeta.Name != "" {
							ev.RawMeta["conversation_title"] = resolvedMeta.Name
						}
						if tm.ParentThreadID != "" {
							ev.RawMeta["parent_thread_id"] = tm.ParentThreadID
						}
						events = append(events, ev)
					}
				}
			}
		}

		if len(events) > 0 {
			sessions = append(sessions, parsedSession{SessionID: tm.ID, Events: events})
		}
	}

	return sessions
}

func firstNonBoilerplateCodexText(candidates ...string) string {
	for _, c := range candidates {
		trimmed := strings.TrimSpace(c)
		if trimmed == "" || parser.IsCodexInjectedBoilerplate(trimmed) {
			continue
		}
		return trimmed
	}
	return ""
}

func parseAntigravityHistory(path string, entries []map[string]any, cfg config.Config, cutoff, fallback time.Time, agMeta *parser.AntigravityMetadata) parsedSession {
	// Path is .../.gemini/antigravity/brain/<conversationId>/.system_generated/logs/transcript.jsonl
	sessionID := filepath.Base(filepath.Dir(filepath.Dir(filepath.Dir(path))))
	if sessionID == "." || sessionID == "/" {
		sessionID = path
	}

	var events []model.Event
	var curPrompt, curResp, curModel string
	var convMeta parser.AntigravityConversationMeta
	if agMeta != nil {
		convMeta = agMeta.Conversations[sessionID]
	}
	workspace := convMeta.WorkspacePath
	if workspace == "" {
		workspace = inferAntigravityWorkspace(entries)
	}
	resolvedProj, resolvedMeta := agMeta.ResolveProject(sessionID, workspace)
	var curTokens model.TokenUsage
	var curTools, curFiles []string
	var curTime time.Time
	hasTurn := false
	turnIdx := 0

	flushTurn := func() {
		if !hasTurn {
			return
		}
		ts := curTime
		if ts.IsZero() {
			ts = fallback
		}
		if !ts.Before(cutoff) && (curPrompt != "" || curResp != "" || parser.HasAnyToken(curTokens)) {
			turnIdx++
			ev := buildBackfillEvent(
				model.AgentAntigravity, sessionID, turnIdx, resolvedProj.WorkspacePath, curModel,
				curPrompt, curResp, curTokens, curTools, curFiles, ts, path, cfg,
			)
			ev.Project = resolvedProj
			if resolvedMeta.Title != "" {
				ev.RawMeta["conversation_title"] = resolvedMeta.Title
			}
			if resolvedMeta.ProjectID != "" && resolvedMeta.ProjectID != "outside-of-project" {
				ev.RawMeta["antigravity_project_id"] = resolvedMeta.ProjectID
			}
			if resolvedMeta.ProjectName != "" {
				ev.RawMeta["antigravity_project_name"] = resolvedMeta.ProjectName
			}
			if resolvedMeta.ParentConversationID != "" {
				ev.RawMeta["parent_conversation_id"] = resolvedMeta.ParentConversationID
			}
			if resolvedMeta.AgentName != "" {
				ev.RawMeta["subagent_name"] = resolvedMeta.AgentName
			}
			events = append(events, ev)
		}
		curPrompt, curResp, curModel = "", "", ""
		curTokens = model.TokenUsage{}
		curTools, curFiles = nil, nil
		curTime = time.Time{}
		hasTurn = false
	}

	for _, entry := range entries {
		switch parser.FirstStr(entry, "type") {
		case "USER_INPUT":
			if hasTurn && (curResp != "" || parser.HasAnyToken(curTokens)) {
				flushTurn()
			}
			raw := parser.FirstStr(entry, "content", "text", "lastUserInput", "userInput")
			if raw == "" {
				if p := parser.MapVal(entry, "payload"); p != nil {
					raw = parser.FirstStr(p, "content", "text", "lastUserInput")
				}
			}
			curPrompt = parser.CleanAntigravityPrompt(raw)
			curTime = parseTimestamp(entry, fallback)
			hasTurn = true
		case "PLANNER_RESPONSE":
			p := parser.MapVal(entry, "payload", "plannerResponse")
			if p == nil {
				p = entry
			}
			respStatus := parser.FirstStr(p, "status")
			if respStatus == "" {
				respStatus = parser.FirstStr(entry, "status")
			}
			if respStatus != "DONE" {
				continue
			}
			if m := parser.FirstStr(p, "model", "modelName"); m != "" {
				curModel = m
			}
			u := parser.ExtractUsage(p)
			if !parser.HasAnyToken(u) {
				if um := parser.MapVal(p, "usage", "tokenUsage"); um != nil {
					u = parser.ExtractUsage(um)
				}
			}
			u.Normalize()
			curTokens.Add(u)
			if c := parser.FirstStr(p, "content", "text", "response"); c != "" {
				curResp = c
			}
			parser.ExtractAntigravityToolCalls(p["tool_calls"], &curTools, &curFiles)
			parser.ExtractAntigravityToolCalls(p["toolCalls"], &curTools, &curFiles)
			if t := parseTimestamp(entry, time.Time{}); !t.IsZero() {
				curTime = t
			}
			hasTurn = true
		}
	}
	flushTurn()
	return parsedSession{SessionID: sessionID, Events: events}
}

func parseWorkspaceURIList(raw string) string {
	return parser.DecodeFileURIList(raw)
}

func inferAntigravityWorkspace(entries []map[string]any) string {
	for _, entry := range entries {
		if ws := parser.FirstStr(entry, "cwd", "workspacePath", "workspace_path"); ws != "" {
			return filepath.Clean(ws)
		}
		if wsList := parser.FirstSliceStr(entry, "workspacePaths", "workspace_paths", "workspaceRoots"); len(wsList) > 0 {
			return filepath.Clean(wsList[0])
		}
		if p := parser.MapVal(entry, "payload"); p != nil {
			if ws := parser.FirstStr(p, "cwd", "workspacePath", "workspace_path"); ws != "" {
				return filepath.Clean(ws)
			}
			if wsList := parser.FirstSliceStr(p, "workspacePaths", "workspace_paths", "workspaceRoots"); len(wsList) > 0 {
				return filepath.Clean(wsList[0])
			}
		}
	}

	argPathKeys := []string{"Cwd", "cwd", "DirectoryPath", "SearchPath", "Path", "TargetFile", "AbsolutePath", "path", "file_path"}
	for _, entry := range entries {
		if parser.FirstStr(entry, "type") != "PLANNER_RESPONSE" {
			continue
		}
		p := parser.MapVal(entry, "payload", "plannerResponse")
		if p == nil {
			p = entry
		}
		for _, tcField := range []string{"tool_calls", "toolCalls"} {
			v, exists := p[tcField]
			if !exists {
				continue
			}
			if arr, ok := v.([]any); ok {
				for _, item := range arr {
					tc, ok := item.(map[string]any)
					if !ok {
						continue
					}
					for _, k := range []string{"args", "arguments", "input", "parameters"} {
						if args := parser.MapVal(tc, k); args != nil {
							for _, ak := range argPathKeys {
								if raw := parser.FirstStr(args, ak); raw != "" {
									if ws := normalizeAntigravityCandidatePath(raw); ws != "" {
										return ws
									}
								}
							}
						}
					}
					if fn := parser.MapVal(tc, "function"); fn != nil {
						if args := parser.MapVal(fn, "arguments"); args != nil {
							for _, ak := range argPathKeys {
								if raw := parser.FirstStr(args, ak); raw != "" {
									if ws := normalizeAntigravityCandidatePath(raw); ws != "" {
										return ws
									}
								}
							}
						}
					}
				}
			}
			var unusedTools, extractedFiles []string
			parser.ExtractAntigravityToolCalls(v, &unusedTools, &extractedFiles)
			for _, f := range extractedFiles {
				if ws := normalizeAntigravityCandidatePath(f); ws != "" {
					return ws
				}
			}
		}
	}
	return ""
}

func normalizeAntigravityCandidatePath(raw string) string {
	p := strings.TrimSpace(raw)
	if strings.HasPrefix(p, `"`) && strings.HasSuffix(p, `"`) && len(p) >= 2 {
		if unquoted, err := strconv.Unquote(p); err == nil {
			p = strings.TrimSpace(unquoted)
		}
	}
	p = strings.TrimSpace(strings.Trim(p, `"'`))
	if p == "" || !filepath.IsAbs(p) {
		return ""
	}
	clean := filepath.Clean(p)
	slashed := strings.ToLower(filepath.ToSlash(clean))
	for _, ignored := range []string{"/.gemini/", "/.claude/", "/.codex/", "/.cursor/", "/.workbuddy/", "/.workbuddy-ai/", "/.codebuddy/"} {
		if strings.Contains(slashed, ignored) {
			return ""
		}
	}
	if strings.HasPrefix(slashed, "/tmp/") || slashed == "/tmp" ||
		strings.HasPrefix(slashed, "/var/folders/") || strings.HasPrefix(slashed, "/private/var/folders/") {
		return ""
	}
	if info, err := os.Stat(clean); err == nil && info.IsDir() {
		return resolveInferredRepoRoot(clean)
	}
	return resolveInferredRepoRoot(filepath.Dir(clean))
}

func resolveInferredRepoRoot(dir string) string {
	clean := filepath.Clean(dir)
	if clean == "" || clean == "." {
		return ""
	}
	home, _ := os.UserHomeDir()
	cleanHome := ""
	if home != "" {
		cleanHome = filepath.Clean(home)
	}
	cur := clean
	for {
		if cur == "" || cur == "." || (cleanHome != "" && strings.EqualFold(cur, cleanHome)) {
			break
		}
		if _, err := os.Stat(filepath.Join(cur, ".model-reporter.json")); err == nil {
			return cur
		}
		if _, err := os.Stat(filepath.Join(cur, ".git")); err == nil {
			return cur
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return clean
}

func parseWorkBuddyHistory(path string, entries []map[string]any, cfg config.Config, cutoff, fallback time.Time, wbMeta *parser.WorkBuddyMetadata) parsedSession {
	sessionID := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	var workspace, aiTitle, curPrompt, curResp, curModel string
	var curTokens model.TokenUsage
	var curTools, curFiles []string
	var curTime time.Time
	var events []model.Event
	seenMsgIDs := make(map[string]bool)
	hasTurn := false
	turnIdx := 0

	flushTurn := func() {
		if !hasTurn {
			return
		}
		ts := curTime
		if ts.IsZero() {
			ts = fallback
		}
		if !ts.Before(cutoff) && (curPrompt != "" || curResp != "" || parser.HasAnyToken(curTokens)) {
			turnIdx++
			events = append(events, buildBackfillEvent(
				model.AgentWorkBuddy, sessionID, turnIdx, workspace, curModel,
				curPrompt, curResp, curTokens, curTools, curFiles, ts, path, cfg,
			))
		}
		curPrompt, curResp, curModel = "", "", ""
		curTokens = model.TokenUsage{}
		curTools, curFiles = nil, nil
		curTime = time.Time{}
		hasTurn = false
	}

	for _, entry := range entries {
		if s := parser.FirstStr(entry, "session_id", "sessionId", "conversation_id", "conversationId"); s != "" {
			sessionID = s
		}
		if c := parser.FirstStr(entry, "cwd", "workspace_path", "workspacePath"); c != "" {
			workspace = c
		}

		entryType := parser.FirstStr(entry, "type")
		pd := parser.MapVal(entry, "providerData")
		if pd != nil && curModel == "" {
			if m := parser.FirstStr(pd, "model", "requestModelId"); m != "" {
				curModel = m
			}
		}

		switch entryType {
		case "ai-title":
			if t := parser.FirstStr(entry, "aiTitle", "title"); t != "" {
				aiTitle = t
			}
			continue
		case "reasoning":
			if t := parseTimestamp(entry, time.Time{}); !t.IsZero() {
				curTime = t
			}
			continue
		case "function_call":
			if name := parser.FirstStr(entry, "name", "tool_name", "toolName"); name != "" {
				parser.AddUnique(&curTools, name)
			}
			if args, ok := entry["arguments"]; ok {
				parser.ExtractFilesFromValue(args, &curFiles)
			}
			if pd != nil {
				if m := parser.FirstStr(pd, "model", "requestModelId"); m != "" {
					curModel = m
				}
				parser.AddWorkBuddyProviderUsage(pd, seenMsgIDs, &curTokens)
			}
			if t := parseTimestamp(entry, time.Time{}); !t.IsZero() {
				curTime = t
			}
			hasTurn = true
			continue
		case "function_call_result", "file-history-snapshot", "session-meta", "credit-usage":
			continue
		}

		role := parser.WorkBuddyEntryRole(entry)
		msg := parser.MapVal(entry, "message")
		src := msg
		if src == nil {
			src = entry
		}

		if role == "user" {
			if parser.IsWorkBuddyMetaMessage(entry) {
				continue
			}
			raw := parser.ExtractWorkBuddyText(entry["content"])
			if raw == "" && msg != nil {
				raw = parser.ExtractWorkBuddyText(msg["content"])
			}
			if raw == "" {
				raw = parser.FirstStr(src, "text", "prompt")
			}
			if raw == "" && msg != nil {
				raw = parser.FirstStr(entry, "text", "prompt")
			}
			if raw == "" {
				raw = parser.ExtractAnthropicContentText(src["content"])
			}
			cleaned := parser.CleanWorkBuddyPrompt(raw)
			if cleaned == "" {
				continue
			}
			if hasTurn && (curResp != "" || parser.HasAnyToken(curTokens)) {
				flushTurn()
			}
			curPrompt = cleaned
			curTime = parseTimestamp(entry, fallback)
			hasTurn = true
			continue
		}

		if role == "assistant" || msg != nil || parser.MapVal(src, "usage") != nil || parser.HasAnyToken(parser.ExtractUsage(src)) {
			if pd != nil {
				if m := parser.FirstStr(pd, "model", "requestModelId"); m != "" {
					curModel = m
				}
				parser.AddWorkBuddyProviderUsage(pd, seenMsgIDs, &curTokens)
			}
			if m := parser.FirstStr(src, "model", "modelName"); m != "" {
				curModel = m
			}
			if pd == nil {
				if um := parser.MapVal(src, "usage"); um != nil {
					u := parser.ExtractUsage(um)
					u.Normalize()
					curTokens.Add(u)
				} else if u := parser.ExtractUsage(src); parser.HasAnyToken(u) {
					u.Normalize()
					curTokens.Add(u)
				}
			}

			skipResp := false
			if pd != nil {
				if sr, ok := pd["skipRun"].(bool); ok && sr {
					skipResp = true
				}
			}
			text := parser.ExtractWorkBuddyText(entry["content"])
			if text == "" && msg != nil {
				text = parser.ExtractWorkBuddyText(msg["content"])
			}
			var tools, files []string
			if text == "" {
				text, tools, files = parser.ExtractAnthropicAssistantContent(src["content"])
			}
			if text == "" {
				text = parser.FirstStr(src, "text", "response")
			}
			if text == "" && msg != nil {
				text = parser.FirstStr(entry, "text", "response")
			}
			if text != "" && !skipResp {
				if cleaned := parser.CleanWorkBuddyPrompt(text); cleaned != "" {
					curResp = cleaned
				}
			}
			for _, t := range tools {
				parser.AddUnique(&curTools, t)
			}
			for _, f := range files {
				parser.AddUnique(&curFiles, f)
			}
			if t := parseTimestamp(entry, time.Time{}); !t.IsZero() {
				curTime = t
			}
			hasTurn = true
		}
	}
	flushTurn()

	if len(events) > 0 && wbMeta != nil {
		resolvedProj, sessMeta := wbMeta.ResolveProject(sessionID, workspace, aiTitle)
		for i := range events {
			events[i].Project = resolvedProj
			if sessMeta.Title != "" {
				events[i].RawMeta["conversation_title"] = sessMeta.Title
			}
			if events[i].Model == "" && sessMeta.Model != "" {
				events[i].Model = sessMeta.Model
			}
		}
	}

	return parsedSession{SessionID: sessionID, Events: events}
}

func parseCursorHistory(path string, entries []map[string]any, cfg config.Config, cutoff, fallback time.Time) parsedSession {
	return parseGenericConversationHistory(model.AgentCursor, path, entries, cfg, cutoff, fallback, func(s string) string {
		return strings.TrimSpace(s)
	})
}

func parseGenericConversationHistory(
	agent model.AgentType,
	path string,
	entries []map[string]any,
	cfg config.Config,
	cutoff, fallback time.Time,
	cleanPrompt func(string) string,
) parsedSession {
	sessionID := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	var workspace, curPrompt, curResp, curModel string
	var curTokens model.TokenUsage
	var curTools, curFiles []string
	var curTime time.Time
	var events []model.Event
	hasTurn := false
	turnIdx := 0

	flushTurn := func() {
		if !hasTurn {
			return
		}
		ts := curTime
		if ts.IsZero() {
			ts = fallback
		}
		if !ts.Before(cutoff) && (curPrompt != "" || curResp != "" || parser.HasAnyToken(curTokens)) {
			turnIdx++
			events = append(events, buildBackfillEvent(
				agent, sessionID, turnIdx, workspace, curModel,
				curPrompt, curResp, curTokens, curTools, curFiles, ts, path, cfg,
			))
		}
		curPrompt, curResp, curModel = "", "", ""
		curTokens = model.TokenUsage{}
		curTools, curFiles = nil, nil
		curTime = time.Time{}
		hasTurn = false
	}

	for _, entry := range entries {
		if s := parser.FirstStr(entry, "session_id", "sessionId", "conversation_id", "conversationId"); s != "" {
			sessionID = s
		}
		if c := parser.FirstStr(entry, "cwd", "workspace_path", "workspacePath"); c != "" {
			workspace = c
		}
		role := parser.FirstStr(entry, "type", "role")
		msg := parser.MapVal(entry, "message")
		src := msg
		if src == nil {
			src = entry
		}
		if role == "user" {
			raw := parser.FirstStr(src, "text", "prompt", "content")
			if raw == "" {
				raw = parser.ExtractAnthropicContentText(src["content"])
			}
			cleaned := cleanPrompt(raw)
			if cleaned == "" {
				continue
			}
			if hasTurn && (curResp != "" || parser.HasAnyToken(curTokens)) {
				flushTurn()
			}
			curPrompt = cleaned
			curTime = parseTimestamp(entry, fallback)
			hasTurn = true
			continue
		}
		if role == "assistant" || msg != nil || parser.MapVal(src, "usage") != nil || parser.HasAnyToken(parser.ExtractUsage(src)) {
			if m := parser.FirstStr(src, "model", "modelName"); m != "" {
				curModel = m
			}
			if um := parser.MapVal(src, "usage"); um != nil {
				u := parser.ExtractUsage(um)
				u.Normalize()
				curTokens.Add(u)
			} else if u := parser.ExtractUsage(src); parser.HasAnyToken(u) {
				u.Normalize()
				curTokens.Add(u)
			}
			text, tools, files := parser.ExtractAnthropicAssistantContent(src["content"])
			if text == "" {
				text = parser.FirstStr(src, "text", "response")
			}
			if text != "" {
				curResp = cleanPrompt(text)
			}
			for _, t := range tools {
				parser.AddUnique(&curTools, t)
			}
			for _, f := range files {
				parser.AddUnique(&curFiles, f)
			}
			if t := parseTimestamp(entry, time.Time{}); !t.IsZero() {
				curTime = t
			}
			hasTurn = true
		}
	}
	flushTurn()
	return parsedSession{SessionID: sessionID, Events: events}
}
