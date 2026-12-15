package gui

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/assistant"
	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/installer"
	"modelreporter/agent-flow/internal/model"
	"modelreporter/agent-flow/internal/parser"
	"modelreporter/agent-flow/internal/policy"
	"modelreporter/agent-flow/internal/queue"
	"modelreporter/agent-flow/internal/redact"
	"modelreporter/agent-flow/internal/state"
	"modelreporter/agent-flow/internal/uploader"
)

const codexWatchPollInterval = 3 * time.Second

type trackedCodexFile struct {
	path           string
	offset         int64
	sessionID      string
	cwd            string
	model          string
	parentThreadID string
	title          string
	lastPrompt     string
	lastResp       string
	toolsUsed      []string
	filesTouched   []string
	prevTotal      *model.TokenUsage
	latestTotal    *model.TokenUsage
	prevSeenTotal  *model.TokenUsage
	curLastSum     model.TokenUsage
	hasCurLast     bool
	turnCount      int
	promptEmitted  bool
	turnDirty      bool
	sawTaskDone    bool
	turnStartedAt  time.Time
}

type codexWatcher struct {
	srv         *Server
	initialized bool
	files       map[string]*trackedCodexFile
}

func newCodexWatcher(srv *Server) *codexWatcher {
	return &codexWatcher{
		srv:   srv,
		files: make(map[string]*trackedCodexFile),
	}
}

func (s *Server) startCodexWatcher(ctx context.Context) {
	w := newCodexWatcher(s)
	go w.run(ctx)
}

func (w *codexWatcher) run(ctx context.Context) {
	w.pollOnce(ctx)
	ticker := time.NewTicker(codexWatchPollInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			w.pollOnce(ctx)
		}
	}
}

func (w *codexWatcher) pollOnce(ctx context.Context) {
	if ctx != nil && ctx.Err() != nil {
		return
	}
	s := w.srv
	if s == nil {
		return
	}

	now := s.now().UTC()
	pol, _ := policy.LoadFrom(s.homeDir)
	if w.initialized && (policy.IsPaused(pol, now) || (pol.FrontendEnabled && pol.UploadMode == policy.ModeManual)) {
		return
	}

	opts := s.installerOptions([]installer.Target{installer.TargetCodex})
	opts.SkipAppDiscovery = true
	items, err := installer.Doctor(opts)
	if err != nil || len(items) == 0 || !items[0].Installed {
		return
	}

	codexDirs := w.codexConfigDirs(pol)
	rolloutFiles := findRecentCodexRollouts(codexDirs, now)

	cfg, _ := config.LoadFrom(s.homeDir)
	stStore, _ := state.NewStore(s.homeDir)
	q, _ := queue.New(s.homeDir)
	codexMeta := w.loadCodexProjects(codexDirs)

	if !w.initialized {
		for _, path := range rolloutFiles {
			info, statErr := os.Stat(path)
			if statErr != nil || info.IsDir() {
				continue
			}
			tf := w.getOrCreateTracked(path)
			_, newOffset, lines := readCompleteJSONLLinesFromOffset(path, 0)
			if newOffset > tf.offset {
				for _, raw := range lines {
					tf.applyLineMetaAndState(raw)
				}
				tf.offset = newOffset
				tf.resetTurnBuffers()
			}
		}
		w.initialized = true
		return
	}

	needFlush := false
	for _, path := range rolloutFiles {
		info, statErr := os.Stat(path)
		if statErr != nil || info.IsDir() {
			continue
		}
		tf := w.getOrCreateTracked(path)

		// If native Codex Stop hook already advanced TranscriptOffset to or past file size, skip.
		if tf.sessionID != "" && stStore != nil {
			if st, stErr := stStore.Load(model.AgentCodex, parser.StateKey(tf.sessionID, path)); stErr == nil {
				if st.TranscriptOffset >= info.Size() && !tf.turnDirty {
					if st.TranscriptOffset > tf.offset {
						tf.offset = st.TranscriptOffset
					}
					if st.LastCodexTotal != nil {
						copied := *st.LastCodexTotal
						tf.prevTotal = &copied
						tf.latestTotal = &copied
						tf.prevSeenTotal = &copied
					}
					continue
				}
			}
		}

		if info.Size() > tf.offset {
			_, newOffset, lines := readCompleteJSONLLinesFromOffset(path, tf.offset)
			if newOffset > tf.offset {
				prevTurnDirty := tf.turnDirty
				sawTurnActivity := false
				sawPromptInDelta := false

				for _, raw := range lines {
					ev := tf.consumeLine(raw, now)
					switch ev {
					case codexDeltaPrompt:
						sawPromptInDelta = true
						if w.emitPromptEvent(tf, cfg, pol, codexMeta, now) {
							needFlush = true
						}
					case codexDeltaActivity:
						sawTurnActivity = true
					case codexDeltaTaskDone:
						if w.emitTurnComplete(tf, cfg, pol, q, stStore, codexMeta, now) {
							needFlush = true
						}
					}
				}
				tf.offset = newOffset

				if tf.turnDirty && (tf.sawTaskDone || (tf.lastResp != "" && (sawPromptInDelta || prevTurnDirty || sawTurnActivity))) {
					// If both assistant message and token_count (or task_complete) are present, or another poll cycle passed,
					// flush the completed turn. Otherwise wait one tick so response + token_count land together.
					if tf.sawTaskDone || tf.hasCompleteTokenSnapshot() || !sawPromptInDelta {
						if w.emitTurnComplete(tf, cfg, pol, q, stStore, codexMeta, now) {
							needFlush = true
						}
					}
				}
			}
		} else if tf.turnDirty && (tf.lastResp != "" || tf.hasCompleteTokenSnapshot()) {
			// File stayed quiet for one poll interval after partial assistant/token output -> flush now.
			if w.emitTurnComplete(tf, cfg, pol, q, stStore, codexMeta, now) {
				needFlush = true
			}
		}
	}

	if needFlush && strings.TrimSpace(cfg.ServerURL) != "" && q != nil {
		go func(cfgCopy config.Config, qRef *queue.Queue) {
			flushCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			_, _ = uploader.FlushQueue(flushCtx, qRef, uploader.NewClient(cfgCopy))
		}(cfg, q)
	}
}

func (w *codexWatcher) codexConfigDirs(pol policy.Policy) []string {
	var dirs []string
	seen := make(map[string]bool)
	add := func(d string) {
		trimmed := strings.TrimSpace(d)
		if trimmed == "" {
			return
		}
		clean := filepath.Clean(trimmed)
		k := strings.ToLower(clean)
		if !seen[k] {
			seen[k] = true
			dirs = append(dirs, clean)
		}
	}
	if custom := customAgentConfigDirFromPolicy(pol, model.AgentCodex); custom != "" {
		add(custom)
	}
	if shouldEnableSystemDiscovery(w.srv.userHome) {
		if envHome := strings.TrimSpace(os.Getenv("CODEX_HOME")); envHome != "" {
			add(envHome)
		}
	}
	if strings.TrimSpace(w.srv.userHome) != "" {
		add(filepath.Join(w.srv.userHome, ".codex"))
	}
	return dirs
}

func (w *codexWatcher) loadCodexProjects(codexDirs []string) *parser.CodexMetadata {
	var extra []string
	for _, d := range codexDirs {
		if filepath.Base(d) != ".codex" {
			extra = append(extra, d)
		}
	}
	return parser.LoadCodexProjects(w.srv.userHome, extra...)
}

func (w *codexWatcher) getOrCreateTracked(path string) *trackedCodexFile {
	if tf, ok := w.files[path]; ok {
		return tf
	}
	base := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	tf := &trackedCodexFile{
		path:      path,
		sessionID: base,
	}
	w.files[path] = tf
	return tf
}

func findRecentCodexRollouts(codexDirs []string, now time.Time) []string {
	dayDirs := make(map[string]bool)
	for _, t := range []time.Time{now.UTC(), now.UTC().Add(-24 * time.Hour), now.Local(), now.Local().Add(-24 * time.Hour)} {
		dayDirs[filepath.Join(fmt.Sprintf("%04d", t.Year()), fmt.Sprintf("%02d", int(t.Month())), fmt.Sprintf("%02d", t.Day()))] = true
	}

	var out []string
	seen := make(map[string]bool)
	for _, baseDir := range codexDirs {
		sessionsRoot := filepath.Join(baseDir, "sessions")
		for relDay := range dayDirs {
			dayPath := filepath.Join(sessionsRoot, relDay)
			entries, err := os.ReadDir(dayPath)
			if err != nil {
				continue
			}
			for _, entry := range entries {
				if entry.IsDir() || !strings.HasSuffix(strings.ToLower(entry.Name()), ".jsonl") {
					continue
				}
				full := filepath.Join(dayPath, entry.Name())
				if !seen[full] {
					seen[full] = true
					out = append(out, full)
				}
			}
		}
		// Fallback for flat sessions/*.jsonl layouts in tests or older Codex builds.
		if entries, err := os.ReadDir(sessionsRoot); err == nil {
			for _, entry := range entries {
				if !entry.IsDir() && strings.HasSuffix(strings.ToLower(entry.Name()), ".jsonl") {
					full := filepath.Join(sessionsRoot, entry.Name())
					if !seen[full] {
						seen[full] = true
						out = append(out, full)
					}
				}
			}
		}
	}
	sort.Strings(out)
	return out
}

func readCompleteJSONLLinesFromOffset(path string, offset int64) (int64, int64, [][]byte) {
	f, err := os.Open(path)
	if err != nil {
		return offset, offset, nil
	}
	defer f.Close()

	if offset > 0 {
		if _, err := f.Seek(offset, io.SeekStart); err != nil {
			return offset, offset, nil
		}
	}
	raw, err := io.ReadAll(io.LimitReader(f, 8<<20))
	if err != nil || len(raw) == 0 {
		return offset, offset, nil
	}
	lastNL := bytes.LastIndexByte(raw, '\n')
	if lastNL < 0 {
		return offset, offset, nil
	}
	complete := raw[:lastNL+1]
	newOffset := offset + int64(len(complete))
	rawLines := bytes.Split(complete, []byte{'\n'})
	var lines [][]byte
	for _, l := range rawLines {
		trimmed := bytes.TrimSpace(bytes.TrimPrefix(l, []byte{0xEF, 0xBB, 0xBF}))
		if len(trimmed) > 0 {
			lines = append(lines, trimmed)
		}
	}
	return offset, newOffset, lines
}

type codexDeltaKind int

const (
	codexDeltaNone codexDeltaKind = iota
	codexDeltaPrompt
	codexDeltaActivity
	codexDeltaTaskDone
)

func (tf *trackedCodexFile) resetTurnBuffers() {
	tf.lastResp = ""
	tf.toolsUsed = nil
	tf.filesTouched = nil
	tf.curLastSum = model.TokenUsage{}
	tf.hasCurLast = false
	tf.promptEmitted = false
	tf.turnDirty = false
	tf.sawTaskDone = false
	if tf.latestTotal != nil {
		copied := *tf.latestTotal
		tf.prevTotal = &copied
		tf.prevSeenTotal = &copied
	}
}

func (tf *trackedCodexFile) hasCompleteTokenSnapshot() bool {
	if tf.latestTotal != nil && (tf.prevTotal == nil || !parser.TokensEqual(*tf.latestTotal, *tf.prevTotal)) {
		return true
	}
	return tf.hasCurLast && parser.HasAnyToken(tf.curLastSum)
}

func (tf *trackedCodexFile) applyLineMetaAndState(raw []byte) {
	var entry map[string]any
	if json.Unmarshal(raw, &entry) != nil || entry == nil {
		return
	}
	entryType := parser.FirstStr(entry, "type")
	p := parser.MapVal(entry, "payload")
	if p == nil {
		p = entry
	}
	switch entryType {
	case "session_meta":
		if id := parser.FirstStr(p, "id", "session_id"); id != "" {
			tf.sessionID = id
		}
		if tf.parentThreadID == "" {
			if pid := parser.ExtractCodexParentThreadID(p["source"]); pid != "" {
				tf.parentThreadID = pid
			} else if pid := parser.FirstStr(p, "parent_thread_id", "parentThreadId"); pid != "" {
				tf.parentThreadID = pid
			}
		}
		if c := parser.FirstStr(p, "cwd"); c != "" {
			tf.cwd = c
		}
		if m := parser.FirstStr(p, "model"); m != "" {
			tf.model = m
		}
	case "turn_context":
		if c := parser.FirstStr(p, "cwd"); c != "" {
			tf.cwd = c
		}
		if m := parser.FirstStr(p, "model"); m != "" {
			tf.model = m
		}
	case "event_msg":
		if parser.FirstStr(p, "type") == "token_count" {
			info := parser.MapVal(p, "info")
			if info == nil {
				info = p
			}
			if m := parser.FirstStr(info, "model"); m != "" {
				tf.model = m
			}
			if tm := parser.MapVal(info, "total_token_usage"); tm != nil {
				u := parser.ExtractUsage(tm)
				u.Normalize()
				tf.latestTotal = &u
				tf.prevTotal = &u
				tf.prevSeenTotal = &u
			}
		}
	}
}

func (tf *trackedCodexFile) consumeLine(raw []byte, now time.Time) codexDeltaKind {
	var entry map[string]any
	if json.Unmarshal(raw, &entry) != nil || entry == nil {
		return codexDeltaNone
	}
	entryType := parser.FirstStr(entry, "type")
	p := parser.MapVal(entry, "payload")
	if p == nil {
		p = entry
	}

	switch entryType {
	case "session_meta":
		if id := parser.FirstStr(p, "id", "session_id"); id != "" {
			tf.sessionID = id
		}
		if tf.parentThreadID == "" {
			if pid := parser.ExtractCodexParentThreadID(p["source"]); pid != "" {
				tf.parentThreadID = pid
			} else if pid := parser.FirstStr(p, "parent_thread_id", "parentThreadId"); pid != "" {
				tf.parentThreadID = pid
			}
		}
		if c := parser.FirstStr(p, "cwd"); c != "" {
			tf.cwd = c
		}
		if m := parser.FirstStr(p, "model"); m != "" {
			tf.model = m
		}
	case "turn_context":
		if c := parser.FirstStr(p, "cwd"); c != "" {
			tf.cwd = c
		}
		if m := parser.FirstStr(p, "model"); m != "" {
			tf.model = m
		}
	case "response_item":
		switch parser.FirstStr(p, "type") {
		case "message":
			role := parser.FirstStr(p, "role")
			text := parser.ExtractCodexMessageText(p["content"])
			if role == "user" && text != "" && !parser.IsCodexInjectedBoilerplate(text) {
				if tf.promptEmitted && text == tf.lastPrompt && !tf.turnDirty {
					return codexDeltaNone
				}
				tf.turnCount++
				tf.lastPrompt = text
				tf.lastResp = ""
				tf.toolsUsed = nil
				tf.filesTouched = nil
				tf.curLastSum = model.TokenUsage{}
				tf.hasCurLast = false
				tf.promptEmitted = true
				tf.turnDirty = false
				tf.sawTaskDone = false
				tf.turnStartedAt = now
				return codexDeltaPrompt
			}
			if role == "assistant" && text != "" {
				tf.lastResp = text
				tf.turnDirty = true
				return codexDeltaActivity
			}
		case "function_call", "custom_tool_call", "tool_call":
			if name := parser.FirstStr(p, "name", "tool_name"); name != "" {
				parser.AddUnique(&tf.toolsUsed, name)
			}
			if args, ok := p["arguments"]; ok {
				parser.ExtractFilesFromValue(args, &tf.filesTouched)
			}
			if input, ok := p["input"]; ok {
				parser.ExtractFilesFromValue(input, &tf.filesTouched)
			}
			tf.turnDirty = true
			return codexDeltaActivity
		}
	case "event_msg":
		switch parser.FirstStr(p, "type") {
		case "user_message":
			msg := parser.FirstStr(p, "message", "text")
			if msg != "" && !parser.IsCodexInjectedBoilerplate(msg) {
				if tf.promptEmitted && msg == tf.lastPrompt {
					return codexDeltaNone
				}
				tf.turnCount++
				tf.lastPrompt = msg
				tf.lastResp = ""
				tf.toolsUsed = nil
				tf.filesTouched = nil
				tf.curLastSum = model.TokenUsage{}
				tf.hasCurLast = false
				tf.promptEmitted = true
				tf.turnDirty = false
				tf.sawTaskDone = false
				tf.turnStartedAt = now
				return codexDeltaPrompt
			}
		case "agent_message":
			if msg := parser.FirstStr(p, "message", "text"); msg != "" {
				tf.lastResp = msg
				tf.turnDirty = true
				return codexDeltaActivity
			}
		case "token_count":
			info := parser.MapVal(p, "info")
			if info == nil {
				info = p
			}
			if m := parser.FirstStr(info, "model"); m != "" {
				tf.model = m
			}
			var curTot *model.TokenUsage
			if tm := parser.MapVal(info, "total_token_usage"); tm != nil {
				u := parser.ExtractUsage(tm)
				u.Normalize()
				curTot = &u
			}
			if lm := parser.MapVal(info, "last_token_usage"); lm != nil {
				if curTot == nil || tf.prevSeenTotal == nil || !parser.TokensEqual(*curTot, *tf.prevSeenTotal) {
					u := parser.ExtractUsage(lm)
					u.Normalize()
					tf.curLastSum.Add(u)
					tf.hasCurLast = true
				}
			}
			if curTot != nil {
				tf.latestTotal = curTot
				tf.prevSeenTotal = curTot
			}
			tf.turnDirty = true
			return codexDeltaActivity
		case "task_complete", "turn_complete":
			tf.sawTaskDone = true
			if tf.turnDirty || tf.lastPrompt != "" {
				return codexDeltaTaskDone
			}
		}
	}
	return codexDeltaNone
}

func (w *codexWatcher) buildEvent(
	tf *trackedCodexFile,
	hookEvent model.HookEvent,
	tokens model.TokenUsage,
	cfg config.Config,
	pol policy.Policy,
	codexMeta *parser.CodexMetadata,
	now time.Time,
) model.Event {
	if tf.turnCount <= 0 {
		tf.turnCount = 1
	}
	turnID := fmt.Sprintf("watch-turn-%d", tf.turnCount)
	var durationMs int64
	if hookEvent == model.EventTurnComplete && !tf.turnStartedAt.IsZero() {
		durationMs = max(0, now.Sub(tf.turnStartedAt).Milliseconds())
	}
	rawMeta := map[string]any{
		"source":          "codex_watcher",
		"transcript_path": tf.path,
	}
	if tf.parentThreadID != "" && tf.parentThreadID != tf.sessionID {
		rawMeta["parent_thread_id"] = tf.parentThreadID
	}

	resp := tf.lastResp
	if hookEvent == model.EventPromptSubmit {
		resp = ""
	}
	ev := parser.FinalizeEvent(
		model.AgentCodex,
		hookEvent,
		tf.sessionID,
		turnID,
		tf.cwd,
		tf.model,
		tf.lastPrompt,
		resp,
		tokens,
		tf.toolsUsed,
		tf.filesTouched,
		durationMs,
		"completed",
		rawMeta,
		cfg,
		now,
	)
	if codexMeta != nil {
		proj, tm := codexMeta.ResolveProject(tf.sessionID, tf.cwd)
		ev.Project = proj
		if tm.Name != "" {
			ev.RawMeta["conversation_title"] = tm.Name
		}
		if ev.Model == "" && tm.Model != "" {
			ev.Model = tm.Model
		}
	}
	if cfg.Org != "" {
		ev.OrgSlug = cfg.Org
		ev.Employee.Org = cfg.Org
	}
	if len(pol.CustomRedactTerms) > 0 {
		ev.Prompt = redact.TextWithTerms(ev.Prompt, pol.CustomRedactTerms)
		ev.ResponseSummary = redact.TextWithTerms(ev.ResponseSummary, pol.CustomRedactTerms)
		ev.WorkSummary = model.BuildWorkSummary(ev.HookEvent, ev.Prompt, ev.ResponseSummary, ev.ToolsUsed)
	}
	rawUID := fmt.Sprintf("codex-watch|%s|%s|%d|%s", tf.sessionID, hookEvent, tf.turnCount, ev.Prompt)
	sum := sha256.Sum256([]byte(rawUID))
	ev.EventUID = "cw_" + hex.EncodeToString(sum[:])[:24]
	return *ev
}

func isAssistantWorkspacePath(homeDir, cwd string) bool {
	ws := assistant.AssistantWorkspaceDir(homeDir)
	cleanCwd := strings.TrimSpace(cwd)
	if ws == "" || cleanCwd == "" {
		return false
	}
	absWs := filepath.Clean(ws)
	absCwd := filepath.Clean(cleanCwd)
	if equalFilePath(absWs, absCwd) {
		return true
	}
	rel, err := filepath.Rel(absWs, absCwd)
	return err == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func (w *codexWatcher) emitPromptEvent(tf *trackedCodexFile, cfg config.Config, pol policy.Policy, codexMeta *parser.CodexMetadata, now time.Time) bool {
	if strings.TrimSpace(tf.lastPrompt) == "" || strings.TrimSpace(tf.sessionID) == "" {
		return false
	}
	if w.srv != nil && isAssistantWorkspacePath(w.srv.homeDir, tf.cwd) {
		return false
	}
	ev := w.buildEvent(tf, model.EventPromptSubmit, model.TokenUsage{}, cfg, pol, codexMeta, now)
	action := policy.EvaluateHookWithParent(pol, ev.AgentType, ev.SessionID, tf.parentThreadID, ev.Project.WorkspacePath, ev.Project.Key, now)
	switch action {
	case policy.ActionHoldPending:
		if ps, shouldPrompt, err := policy.StagePendingEvent(w.srv.homeDir, ev, now); err == nil && shouldPrompt {
			_ = policy.MarkPendingPrompted(w.srv.homeDir, ps.SessionKey, now)
			w.srv.triggerLocalConsent(ps.SessionKey, ps.Title, ps.WorkspacePath)
		}
		return false
	case policy.ActionAllow:
		if q, err := queue.New(w.srv.homeDir); err == nil {
			_, _ = q.Enqueue(ev)
			return true
		}
	}
	return false
}

func (w *codexWatcher) emitTurnComplete(
	tf *trackedCodexFile,
	cfg config.Config,
	pol policy.Policy,
	q *queue.Queue,
	stStore *state.Store,
	codexMeta *parser.CodexMetadata,
	now time.Time,
) bool {
	defer func() {
		if tf.latestTotal != nil {
			copied := *tf.latestTotal
			tf.prevTotal = &copied
		}
		tf.lastResp = ""
		tf.toolsUsed = nil
		tf.filesTouched = nil
		tf.curLastSum = model.TokenUsage{}
		tf.hasCurLast = false
		tf.promptEmitted = false
		tf.turnDirty = false
		tf.sawTaskDone = false
	}()

	var turnTokens model.TokenUsage
	if tf.latestTotal != nil {
		if tf.prevTotal != nil {
			turnTokens = parser.DiffTokenUsage(*tf.latestTotal, *tf.prevTotal)
		} else if tf.hasCurLast {
			turnTokens = tf.curLastSum
		} else {
			turnTokens = *tf.latestTotal
		}
	} else if tf.hasCurLast {
		turnTokens = tf.curLastSum
	}

	if tf.lastPrompt == "" && tf.lastResp == "" && !parser.HasAnyToken(turnTokens) {
		return false
	}
	if strings.TrimSpace(tf.sessionID) == "" {
		return false
	}
	if w.srv != nil && isAssistantWorkspacePath(w.srv.homeDir, tf.cwd) {
		return false
	}

	ev := w.buildEvent(tf, model.EventTurnComplete, turnTokens, cfg, pol, codexMeta, now)
	action := policy.EvaluateHookWithParent(pol, ev.AgentType, ev.SessionID, tf.parentThreadID, ev.Project.WorkspacePath, ev.Project.Key, now)

	enqueued := false
	switch action {
	case policy.ActionHoldPending:
		if ps, shouldPrompt, err := policy.StagePendingEvent(w.srv.homeDir, ev, now); err == nil && shouldPrompt {
			_ = policy.MarkPendingPrompted(w.srv.homeDir, ps.SessionKey, now)
			w.srv.triggerLocalConsent(ps.SessionKey, ps.Title, ps.WorkspacePath)
		}
	case policy.ActionAllow:
		if q != nil {
			if _, err := q.Enqueue(ev); err == nil {
				enqueued = true
			}
		}
	}

	// Keep incremental parser state and synced turns aligned with policy action.
	if stStore != nil {
		stateKey := parser.StateKey(tf.sessionID, tf.path)
		st, _ := stStore.Load(model.AgentCodex, stateKey)
		if tf.offset > st.TranscriptOffset {
			st.TranscriptOffset = tf.offset
		}
		st.TranscriptPath = tf.path
		if tf.turnCount > st.TurnCount {
			st.TurnCount = tf.turnCount
		}
		if tf.latestTotal != nil {
			copied := *tf.latestTotal
			st.LastCodexTotal = &copied
		}
		if enqueued {
			synced := st.TurnCount
			if synced < 1 {
				synced = 1
			}
			st.SetSyncedTurns(synced)
		} else if st.SyncedTurns == nil {
			st.SetSyncedTurns(0)
		}
		_ = stStore.Save(model.AgentCodex, stateKey, st)
	}
	return enqueued
}
