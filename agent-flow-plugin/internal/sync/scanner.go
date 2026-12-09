package sync

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/installer"
	"modelreporter/agent-flow/internal/model"
	"modelreporter/agent-flow/internal/parser"
	"modelreporter/agent-flow/internal/policy"
	"modelreporter/agent-flow/internal/state"
)

// ScanOptions configures scanning local agent transcripts across agents and date windows.
type ScanOptions struct {
	HomeDir       string
	UserHome      string
	Config        config.Config
	Days          int
	StartDate     string
	EndDate       string
	TzOffsetMin   int
	Targets       []installer.Target
	SkipLocalScan bool
	Query         string
	Project       string
	Now           func() time.Time
}

// LocalSessionItem summarizes one discovered local agent session with sync and policy state.
type LocalSessionItem struct {
	SessionKey      string           `json:"session_key"`
	AgentType       model.AgentType  `json:"agent_type"`
	SessionID       string           `json:"session_id"`
	Title           string           `json:"title"`
	FirstPrompt     string           `json:"first_prompt"`
	LatestSummary   string           `json:"latest_summary"`
	ProjectKey      string           `json:"project_key"`
	ProjectName     string           `json:"project_name"`
	WorkspacePath   string           `json:"workspace_path"`
	GitRepo         string           `json:"git_repo"`
	GitBranch       string           `json:"git_branch"`
	Model           string           `json:"model"`
	TurnCount       int              `json:"turn_count"`
	SyncedTurns     int              `json:"synced_turns"`
	SubagentCount   int              `json:"subagent_count,omitempty"`
	SyncStatus      string           `json:"sync_status"`
	PolicyDecision  string           `json:"policy_decision"`
	Tokens          model.TokenUsage `json:"tokens"`
	ToolsUsed       []string         `json:"tools_used"`
	FilesTouched    []string         `json:"files_touched"`
	FirstActivityAt string           `json:"first_activity_at"`
	LastActivityAt  string           `json:"last_activity_at"`
	TranscriptPath  string           `json:"transcript_path"`
}

// ScanResult holds aggregated local session scan output.
type ScanResult struct {
	StartDate string             `json:"start_date"`
	EndDate   string             `json:"end_date"`
	Days      int                `json:"days"`
	Total     int                `json:"total"`
	ByAgent   map[string]int     `json:"by_agent"`
	Projects  []string           `json:"projects"`
	Sessions  []LocalSessionItem `json:"sessions"`
}

type scanWindow struct {
	days         int
	startDate    string
	endDate      string
	cutoff       time.Time
	endExclusive time.Time
}

type sessionSource struct {
	RawSessionID   string
	TranscriptPath string
	FileSize       int64
	TurnCount      int
	SyncedTurns    int
	LastCodexTotal *model.TokenUsage
}

type scannedSession struct {
	Item           LocalSessionItem
	Events         []model.Event
	Sources        []sessionSource
	LastCodexTotal *model.TokenUsage
	FileSize       int64
}

type rawParsedSource struct {
	Agent          model.AgentType
	RawSessionID   string
	TranscriptPath string
	FileSize       int64
	Events         []model.Event
	LastCodexTotal *model.TokenUsage
}

func resolveScanWindow(opts ScanOptions) (scanWindow, error) {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn()
	loc := now.Location()
	if opts.TzOffsetMin != 0 {
		loc = time.FixedZone("local", -opts.TzOffsetMin*60)
	}
	if loc == nil {
		loc = time.Local
	}

	startStr := strings.TrimSpace(opts.StartDate)
	endStr := strings.TrimSpace(opts.EndDate)
	days := opts.Days
	if days <= 0 {
		days = DefaultDays
	}

	if startStr == "" && endStr == "" {
		nowLocal := now.In(loc)
		endDay := time.Date(nowLocal.Year(), nowLocal.Month(), nowLocal.Day(), 0, 0, 0, 0, loc)
		startDay := endDay.AddDate(0, 0, -(days - 1))
		return scanWindow{
			days:         days,
			startDate:    startDay.Format("2006-01-02"),
			endDate:      endDay.Format("2006-01-02"),
			cutoff:       startDay.UTC(),
			endExclusive: endDay.AddDate(0, 0, 1).UTC(),
		}, nil
	}

	var endDay time.Time
	if endStr != "" {
		parsed, err := time.ParseInLocation("2006-01-02", endStr, loc)
		if err != nil {
			return scanWindow{}, fmt.Errorf("invalid end_date %q: %w", endStr, err)
		}
		endDay = parsed
	} else {
		endDay = time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, loc)
	}

	var startDay time.Time
	if startStr != "" {
		parsed, err := time.ParseInLocation("2006-01-02", startStr, loc)
		if err != nil {
			return scanWindow{}, fmt.Errorf("invalid start_date %q: %w", startStr, err)
		}
		startDay = parsed
	} else {
		startDay = endDay.AddDate(0, 0, -(days - 1))
	}

	if startDay.After(endDay) {
		return scanWindow{}, fmt.Errorf("start_date %s must not be after end_date %s", startDay.Format("2006-01-02"), endDay.Format("2006-01-02"))
	}

	spanDays := int(endDay.Sub(startDay).Hours()/24) + 1
	if spanDays < 1 {
		spanDays = 1
	}

	return scanWindow{
		days:         spanDays,
		startDate:    startDay.Format("2006-01-02"),
		endDate:      endDay.Format("2006-01-02"),
		cutoff:       startDay.UTC(),
		endExclusive: endDay.AddDate(0, 0, 1).UTC(),
	}, nil
}

func resolveUserHome(override string) (string, error) {
	if h := strings.TrimSpace(override); h != "" {
		return h, nil
	}
	return os.UserHomeDir()
}

func filterEventsByWindow(events []model.Event, cutoff, endExclusive time.Time) []model.Event {
	if len(events) == 0 {
		return nil
	}
	out := make([]model.Event, 0, len(events))
	for _, ev := range events {
		ts, err := time.Parse(time.RFC3339Nano, ev.Timestamp)
		if err != nil {
			ts, err = time.Parse(time.RFC3339, ev.Timestamp)
		}
		if err == nil {
			u := ts.UTC()
			if u.Before(cutoff) {
				continue
			}
			if !endExclusive.IsZero() && !u.Before(endExclusive) {
				continue
			}
		}
		out = append(out, ev)
	}
	return out
}

func extractParentSessionIDFromEvents(events []model.Event) string {
	for _, ev := range events {
		if ev.RawMeta == nil {
			continue
		}
		for _, k := range []string{"parent_conversation_id", "parent_thread_id"} {
			if p, ok := ev.RawMeta[k].(string); ok && strings.TrimSpace(p) != "" {
				return strings.TrimSpace(p)
			}
		}
	}
	return ""
}

func resolveRootSessionID(
	agent model.AgentType,
	rawSessionID string,
	agMeta *parser.AntigravityMetadata,
	codexMeta *parser.CodexMetadata,
	extraParentByChild map[string]string,
) string {
	cur := strings.TrimSpace(rawSessionID)
	if cur == "" {
		return ""
	}
	visited := map[string]bool{cur: true}
	for hop := 0; hop < 8; hop++ {
		var parent string
		switch agent {
		case model.AgentAntigravity:
			if agMeta != nil {
				parent = strings.TrimSpace(agMeta.Conversations[cur].ParentConversationID)
			}
		case model.AgentCodex:
			if codexMeta != nil {
				parent = strings.TrimSpace(codexMeta.Threads[cur].ParentThreadID)
				if parent == "" {
					parent = strings.TrimSpace(codexMeta.ParentByChild[cur])
				}
			}
		}
		if parent == "" && extraParentByChild != nil {
			parent = strings.TrimSpace(extraParentByChild[cur])
		}
		if parent == "" || visited[parent] {
			break
		}
		visited[parent] = true
		cur = parent
	}
	return cur
}

func deduplicateRawSources(sources []rawParsedSource) []rawParsedSource {
	if len(sources) <= 1 {
		return sources
	}
	byRawID := make(map[string][]rawParsedSource)
	var order []string
	for _, src := range sources {
		if _, exists := byRawID[src.RawSessionID]; !exists {
			order = append(order, src.RawSessionID)
		}
		curList := byRawID[src.RawSessionID]
		merged := false
		for i, existing := range curList {
			// Replace SQLite fallback if a JSONL file (FileSize > 0) exists for the same RawSessionID,
			// or ignore SQLite if JSONL already exists.
			if existing.FileSize == 0 && src.FileSize > 0 {
				curList[i] = src
				merged = true
				break
			}
			if existing.FileSize > 0 && src.FileSize == 0 {
				merged = true
				break
			}
			// Deduplicate identical TranscriptPath (or both SQLite).
			if (existing.FileSize == 0 && src.FileSize == 0) ||
				(existing.TranscriptPath != "" && existing.TranscriptPath == src.TranscriptPath) {
				if len(src.Events) > len(existing.Events) {
					curList[i] = src
				}
				merged = true
				break
			}
		}
		if !merged {
			curList = append(curList, src)
		}
		byRawID[src.RawSessionID] = curList
	}

	out := make([]rawParsedSource, 0, len(sources))
	for _, rid := range order {
		out = append(out, byRawID[rid]...)
	}
	return out
}

func scanAllLocalSessions(opts ScanOptions) (scanWindow, []scannedSession, error) {
	win, err := resolveScanWindow(opts)
	if err != nil {
		return scanWindow{}, nil, err
	}

	userHome, err := resolveUserHome(opts.UserHome)
	if err != nil {
		return scanWindow{}, nil, err
	}

	targets := opts.Targets
	if opts.SkipLocalScan {
		return win, nil, nil
	}
	if len(targets) == 0 {
		targets = installer.AllTargets()
	}

	var stStore *state.Store
	if strings.TrimSpace(opts.HomeDir) != "" {
		stStore, _ = state.NewStore(opts.HomeDir)
	} else {
		stStore, _ = state.NewStore("")
	}
	pol, _ := policy.LoadFrom(opts.HomeDir)

	var sessions []scannedSession

	for _, target := range targets {
		agent := targetToAgent(target)
		if agent == "" {
			continue
		}

		var agMeta *parser.AntigravityMetadata
		var wbMeta *parser.WorkBuddyMetadata
		var codexMeta *parser.CodexMetadata
		processedCodexSessions := make(map[string]bool)

		customDir := customAgentConfigDir(pol.AgentOverrides, agent)
		switch agent {
		case model.AgentAntigravity:
			agMeta = parser.LoadAntigravityMetadata(userHome, customDir)
		case model.AgentWorkBuddy:
			wbMeta = parser.LoadWorkBuddyMetadata(userHome, customDir)
		case model.AgentCodex:
			codexMeta = parser.LoadCodexMetadata(userHome, customDir)
		}

		var rawSources []rawParsedSource
		extraParentByChild := make(map[string]string)

		collectRaw := func(sess parsedSession, transcriptPath string, fileSize int64) {
			events := filterEventsByWindow(sess.Events, win.cutoff, win.endExclusive)
			rawID := strings.TrimSpace(sess.SessionID)
			if len(events) == 0 || rawID == "" {
				return
			}
			if transcriptPath == "" {
				if tp, ok := events[0].RawMeta["transcript_path"].(string); ok {
					transcriptPath = tp
				}
			}
			if parentID := extractParentSessionIDFromEvents(events); parentID != "" && parentID != rawID {
				if extraParentByChild[rawID] == "" {
					extraParentByChild[rawID] = parentID
				}
			}
			rawSources = append(rawSources, rawParsedSource{
				Agent:          agent,
				RawSessionID:   rawID,
				TranscriptPath: transcriptPath,
				FileSize:       fileSize,
				Events:         events,
				LastCodexTotal: sess.LastCodexTotal,
			})
		}

		files := discoverTranscriptFilesWithOverrides(userHome, agent, win.cutoff, pol.AgentOverrides)
		for _, file := range files {
			info, statErr := os.Stat(file)
			if statErr != nil || info.IsDir() || info.Size() == 0 || info.Size() > maxFileSizeByte {
				continue
			}
			modTime := info.ModTime().UTC()
			sess, parseErr := parseTranscriptFile(agent, file, opts.Config, win.cutoff, modTime, agMeta, wbMeta, codexMeta)
			if parseErr != nil {
				continue
			}
			if agent == model.AgentCodex && sess.SessionID != "" && len(sess.Events) > 0 {
				processedCodexSessions[sess.SessionID] = true
			}
			collectRaw(sess, file, info.Size())
		}

		if agent == model.AgentCodex && codexMeta != nil {
			sqliteSessions := backfillCodexFromSQLite(codexMeta, processedCodexSessions, opts.Config, win.cutoff)
			for _, sess := range sqliteSessions {
				var tp string
				if len(sess.Events) > 0 {
					if rawTP, ok := sess.Events[0].RawMeta["transcript_path"].(string); ok {
						tp = rawTP
					}
				}
				collectRaw(sess, tp, 0)
			}
		}

		rawSources = deduplicateRawSources(rawSources)

		grouped := make(map[string][]rawParsedSource)
		var groupOrder []string
		for _, src := range rawSources {
			rootID := resolveRootSessionID(agent, src.RawSessionID, agMeta, codexMeta, extraParentByChild)
			if rootID == "" {
				rootID = src.RawSessionID
			}
			if _, exists := grouped[rootID]; !exists {
				groupOrder = append(groupOrder, rootID)
			}
			grouped[rootID] = append(grouped[rootID], src)
		}

		for _, rootID := range groupOrder {
			rootTitle := lookupRootTitle(agent, rootID, agMeta, codexMeta)
			merged := mergeSessionGroup(agent, rootID, rootTitle, grouped[rootID], stStore, pol)
			sessions = append(sessions, merged)
		}
	}

	return win, sessions, nil
}

func lookupRootTitle(
	agent model.AgentType,
	rootID string,
	agMeta *parser.AntigravityMetadata,
	codexMeta *parser.CodexMetadata,
) string {
	switch agent {
	case model.AgentAntigravity:
		if agMeta != nil {
			return strings.TrimSpace(agMeta.Conversations[rootID].Title)
		}
	case model.AgentCodex:
		if codexMeta != nil {
			if t := strings.TrimSpace(codexMeta.Threads[rootID].Name); t != "" {
				return t
			}
			if t := strings.TrimSpace(codexMeta.SessionIndexNames[rootID]); t != "" {
				return t
			}
			return strings.TrimSpace(codexMeta.Threads[rootID].Title)
		}
	}
	return ""
}

func computeSourceSyncedTurns(
	stStore *state.Store,
	agent model.AgentType,
	rawSessionID string,
	transcriptPath string,
	fileSize int64,
	turnCount int,
) (int, bool) {
	if stStore == nil || turnCount <= 0 {
		return 0, false
	}
	sk := parser.StateKey(rawSessionID, transcriptPath)
	if sk == "" {
		return 0, false
	}
	st, _ := stStore.Load(agent, sk)
	if st.SyncedTurns != nil {
		synced := *st.SyncedTurns
		if synced < 0 {
			synced = 0
		}
		if synced > turnCount {
			synced = turnCount
		}
		return synced, true
	}
	synced := 0
	if st.TurnCount > 0 {
		synced = st.TurnCount
	} else if st.TranscriptOffset > 0 && fileSize > 0 && st.TranscriptOffset >= fileSize {
		synced = turnCount
	}
	if synced > turnCount {
		synced = turnCount
	}
	return synced, false
}

func parseEventTimestamp(ev model.Event) time.Time {
	if t, err := time.Parse(time.RFC3339Nano, ev.Timestamp); err == nil {
		return t.UTC()
	}
	if t, err := time.Parse(time.RFC3339, ev.Timestamp); err == nil {
		return t.UTC()
	}
	return time.Time{}
}

func mergeSessionGroup(
	agent model.AgentType,
	rootSessionID string,
	rootMetaTitle string,
	rawSources []rawParsedSource,
	stStore *state.Store,
	pol policy.Policy,
) scannedSession {
	sources := make([]sessionSource, 0, len(rawSources))
	seenChildIDs := make(map[string]bool)
	seenEventUIDs := make(map[string]bool)
	var mergedEvents []model.Event
	var totalSyncedTurns int
	var anyExplicitSynced bool
	var primaryTranscriptPath string
	var primaryFileSize int64
	var lastCodexTotal *model.TokenUsage

	for _, raw := range rawSources {
		if raw.RawSessionID != "" && raw.RawSessionID != rootSessionID {
			seenChildIDs[raw.RawSessionID] = true
		}
		if raw.LastCodexTotal != nil && (raw.RawSessionID == rootSessionID || lastCodexTotal == nil) {
			lastCodexTotal = raw.LastCodexTotal
		}
		if raw.TranscriptPath != "" && (primaryTranscriptPath == "" || raw.RawSessionID == rootSessionID) {
			primaryTranscriptPath = raw.TranscriptPath
			primaryFileSize = raw.FileSize
		}

		synced, explicit := computeSourceSyncedTurns(stStore, agent, raw.RawSessionID, raw.TranscriptPath, raw.FileSize, len(raw.Events))
		totalSyncedTurns += synced
		if explicit {
			anyExplicitSynced = true
		}

		sources = append(sources, sessionSource{
			RawSessionID:   raw.RawSessionID,
			TranscriptPath: raw.TranscriptPath,
			FileSize:       raw.FileSize,
			TurnCount:      len(raw.Events),
			SyncedTurns:    synced,
			LastCodexTotal: raw.LastCodexTotal,
		})

		for _, ev := range raw.Events {
			if ev.EventUID != "" {
				if seenEventUIDs[ev.EventUID] {
					continue
				}
				seenEventUIDs[ev.EventUID] = true
			}
			mergedEvents = append(mergedEvents, ev)
		}
	}

	sort.SliceStable(mergedEvents, func(i, j int) bool {
		ti, tj := parseEventTimestamp(mergedEvents[i]), parseEventTimestamp(mergedEvents[j])
		if !ti.Equal(tj) {
			if ti.IsZero() {
				return false
			}
			if tj.IsZero() {
				return true
			}
			return ti.Before(tj)
		}
		if mergedEvents[i].Timestamp != mergedEvents[j].Timestamp {
			return mergedEvents[i].Timestamp < mergedEvents[j].Timestamp
		}
		childI := mergedEvents[i].SessionID != rootSessionID
		childJ := mergedEvents[j].SessionID != rootSessionID
		if childI != childJ {
			return !childI
		}
		return mergedEvents[i].EventUID < mergedEvents[j].EventUID
	})

	item := buildLocalSessionItem(
		agent,
		rootSessionID,
		rootMetaTitle,
		mergedEvents,
		primaryTranscriptPath,
		totalSyncedTurns,
		anyExplicitSynced,
		len(seenChildIDs),
		pol,
	)

	return scannedSession{
		Item:           item,
		Events:         mergedEvents,
		Sources:        sources,
		LastCodexTotal: lastCodexTotal,
		FileSize:       primaryFileSize,
	}
}

func buildLocalSessionItem(
	agent model.AgentType,
	sessionID string,
	rootMetaTitle string,
	events []model.Event,
	transcriptPath string,
	syncedTurns int,
	explicitSynced bool,
	subagentCount int,
	pol policy.Policy,
) LocalSessionItem {
	key := policy.SessionKey(agent, sessionID)

	var (
		rootEventTitle  string
		childEventTitle string
		rootFirstPrompt string
		anyFirstPrompt  string
		rootSummary     string
		anySummary      string
		proj            model.Project
		hasRootRealProj bool
		hasAnyRealProj  bool
		modelName       string
		tokens          model.TokenUsage
		toolsUsed       []string
		filesTouched    []string
		firstActivityAt string
		lastActivityAt  string
	)

	for _, ev := range events {
		isRoot := ev.SessionID == sessionID
		if ev.RawMeta != nil {
			if ct, ok := ev.RawMeta["conversation_title"].(string); ok && strings.TrimSpace(ct) != "" {
				trimmed := strings.TrimSpace(ct)
				if isRoot && rootEventTitle == "" {
					rootEventTitle = trimmed
				} else if childEventTitle == "" {
					childEventTitle = trimmed
				}
			}
		}
		if p := strings.TrimSpace(ev.Prompt); p != "" {
			if isRoot && rootFirstPrompt == "" {
				rootFirstPrompt = p
			}
			if anyFirstPrompt == "" {
				anyFirstPrompt = p
			}
		}
		summary := strings.TrimSpace(ev.WorkSummary)
		if summary == "" {
			summary = strings.TrimSpace(ev.ResponseSummary)
		}
		if summary != "" {
			if isRoot {
				rootSummary = summary
			}
			anySummary = summary
		}

		isRealProj := ev.Project.Key != "" && ev.Project.Key != "general"
		if isRoot && isRealProj && !hasRootRealProj {
			proj = ev.Project
			hasRootRealProj = true
		} else if !hasRootRealProj && isRealProj && !hasAnyRealProj {
			proj = ev.Project
			hasAnyRealProj = true
		} else if proj.Key == "" && ev.Project.Key != "" {
			proj = ev.Project
		}

		if strings.TrimSpace(ev.Model) != "" && (isRoot || modelName == "") {
			modelName = strings.TrimSpace(ev.Model)
		}
		tokens.Add(ev.Tokens)
		for _, t := range ev.ToolsUsed {
			parser.AddUnique(&toolsUsed, t)
		}
		for _, f := range ev.FilesTouched {
			parser.AddUnique(&filesTouched, f)
		}
		if ev.Timestamp != "" {
			if firstActivityAt == "" || ev.Timestamp < firstActivityAt {
				firstActivityAt = ev.Timestamp
			}
			if lastActivityAt == "" || ev.Timestamp > lastActivityAt {
				lastActivityAt = ev.Timestamp
			}
		}
	}

	firstPrompt := rootFirstPrompt
	if firstPrompt == "" {
		firstPrompt = anyFirstPrompt
	}
	latestSummary := rootSummary
	if latestSummary == "" {
		latestSummary = anySummary
	}

	title := strings.TrimSpace(rootMetaTitle)
	if title == "" {
		title = rootEventTitle
	}
	if title == "" && rootFirstPrompt != "" {
		title = model.TruncateRunes(strings.Join(strings.Fields(rootFirstPrompt), " "), 100)
	}
	if title == "" {
		title = childEventTitle
	}
	if title == "" && firstPrompt != "" {
		title = model.TruncateRunes(strings.Join(strings.Fields(firstPrompt), " "), 100)
	}
	if title == "" && latestSummary != "" {
		title = model.TruncateRunes(latestSummary, 100)
	}
	if title == "" {
		title = sessionID
	}

	if toolsUsed == nil {
		toolsUsed = []string{}
	}
	if filesTouched == nil {
		filesTouched = []string{}
	}

	turnCount := len(events)
	policyDecision := resolvePolicyDecision(pol, key, proj)
	var (
		sd    policy.SessionDecision
		hasSD bool
	)
	if pol.SessionDecisions != nil {
		sd, hasSD = pol.SessionDecisions[key]
	}
	if hasSD && sd.DeletedRemote {
		syncedTurns = 0
	} else if !explicitSynced && ((hasSD && sd.Decision == policy.DecisionDeny) || policyDecision == string(policy.DecisionDeny)) {
		// Guard legacy state files where hook parser recorded TurnCount before policy deny took effect.
		syncedTurns = 0
	}

	if syncedTurns > turnCount {
		syncedTurns = turnCount
	}
	if syncedTurns < 0 {
		syncedTurns = 0
	}

	syncStatus := "unsynced"
	if syncedTurns > 0 && syncedTurns < turnCount {
		syncStatus = "partial"
	} else if turnCount > 0 && syncedTurns >= turnCount {
		syncStatus = "synced"
	}

	return LocalSessionItem{
		SessionKey:      key,
		AgentType:       agent,
		SessionID:       sessionID,
		Title:           title,
		FirstPrompt:     firstPrompt,
		LatestSummary:   latestSummary,
		ProjectKey:      proj.Key,
		ProjectName:     proj.Name,
		WorkspacePath:   proj.WorkspacePath,
		GitRepo:         proj.GitRepo,
		GitBranch:       proj.GitBranch,
		Model:           modelName,
		TurnCount:       turnCount,
		SyncedTurns:     syncedTurns,
		SubagentCount:   subagentCount,
		SyncStatus:      syncStatus,
		PolicyDecision:  policyDecision,
		Tokens:          tokens,
		ToolsUsed:       toolsUsed,
		FilesTouched:    filesTouched,
		FirstActivityAt: firstActivityAt,
		LastActivityAt:  lastActivityAt,
		TranscriptPath:  transcriptPath,
	}
}

func resolvePolicyDecision(pol policy.Policy, sessionKey string, proj model.Project) string {
	if pol.SessionDecisions != nil {
		if sd, ok := pol.SessionDecisions[sessionKey]; ok {
			if sd.DeletedRemote {
				return string(policy.DecisionDeny)
			}
			if sd.Decision != "" {
				return string(sd.Decision)
			}
		}
	}
	if rule, ok := policy.MatchProjectRule(pol, proj.WorkspacePath, proj.Key); ok && rule.Decision != "" {
		return string(rule.Decision)
	}
	if !pol.FrontendEnabled {
		return string(policy.DecisionAllow)
	}
	switch pol.UploadMode {
	case policy.ModeAuto:
		return string(policy.DecisionAllow)
	case policy.ModeManual:
		return string(policy.DecisionDeny)
	default:
		return string(policy.DecisionAsk)
	}
}

func matchesProjectFilter(item LocalSessionItem, filter string) bool {
	needle := strings.ToLower(strings.TrimSpace(filter))
	if needle == "" {
		return true
	}
	return strings.Contains(strings.ToLower(item.ProjectKey), needle) ||
		strings.Contains(strings.ToLower(item.ProjectName), needle) ||
		strings.Contains(strings.ToLower(filepath.ToSlash(item.WorkspacePath)), needle)
}

func matchesQueryFilter(item LocalSessionItem, query string) bool {
	needle := strings.ToLower(strings.TrimSpace(query))
	if needle == "" {
		return true
	}
	fields := []string{
		item.Title,
		item.FirstPrompt,
		item.LatestSummary,
		item.ProjectName,
		item.ProjectKey,
		item.WorkspacePath,
		item.SessionID,
		item.Model,
	}
	for _, f := range fields {
		if strings.Contains(strings.ToLower(f), needle) {
			return true
		}
	}
	return false
}

// ScanLocalSessions discovers local sessions across supported agents inside the requested date window,
// merges subagent/multi-file turns into their root sessions, computes sync status from state.Store
// and policy decisions from policy.LoadFrom, and applies filters.
func ScanLocalSessions(opts ScanOptions) (ScanResult, error) {
	win, scanned, err := scanAllLocalSessions(opts)
	if err != nil {
		return ScanResult{}, err
	}

	byAgent := make(map[string]int)
	projSet := make(map[string]struct{})
	items := make([]LocalSessionItem, 0, len(scanned))

	for _, s := range scanned {
		if !matchesProjectFilter(s.Item, opts.Project) {
			continue
		}
		if !matchesQueryFilter(s.Item, opts.Query) {
			continue
		}
		items = append(items, s.Item)
		byAgent[string(s.Item.AgentType)]++
		projLabel := strings.TrimSpace(s.Item.ProjectName)
		if projLabel == "" {
			projLabel = strings.TrimSpace(s.Item.ProjectKey)
		}
		if projLabel != "" {
			projSet[projLabel] = struct{}{}
		}
	}

	sort.Slice(items, func(i, j int) bool {
		if items[i].LastActivityAt != items[j].LastActivityAt {
			return items[i].LastActivityAt > items[j].LastActivityAt
		}
		return items[i].SessionKey < items[j].SessionKey
	})

	projects := make([]string, 0, len(projSet))
	for p := range projSet {
		projects = append(projects, p)
	}
	sort.Strings(projects)

	return ScanResult{
		StartDate: win.startDate,
		EndDate:   win.endDate,
		Days:      win.days,
		Total:     len(items),
		ByAgent:   byAgent,
		Projects:  projects,
		Sessions:  items,
	}, nil
}
