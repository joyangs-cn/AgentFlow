package parser

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/model"
	"modelreporter/agent-flow/internal/project"
)

var codexScratchPathRe = regexp.MustCompile(`(?i)/documents/codex/\d{4}-\d{2}-\d{2}(?:/|$)`)

// CodexProject describes a named project defined in Codex Desktop global state or state_*.sqlite.
type CodexProject struct {
	ID        string
	Name      string
	RootPaths []string
}

// CodexThreadMeta describes thread metadata from ~/.codex/state_*.sqlite and global state.
type CodexThreadMeta struct {
	ID               string
	RolloutPath      string
	CWD              string
	Name             string
	Title            string
	FirstUserMessage string
	Model            string
	GitOriginURL     string
	GitBranch        string
	Source           string
	ThreadSource     string
	ProjectID        string
	ParentThreadID   string
	CreatedAt        int64
	UpdatedAt        int64
	TokensUsed       int64
	Archived         bool
	IsProjectless    bool
}

// CodexSQLiteTurn represents a reconstructed turn from ~/.codex/thread_history_*.sqlite.
type CodexSQLiteTurn struct {
	TurnID       string
	Ordinal      int64
	Status       string
	Timestamp    time.Time
	DurationMs   int64
	Prompt       string
	Response     string
	ToolsUsed    []string
	FilesTouched []string
}

// CodexMetadata holds loaded Codex project mappings, thread metadata, and DB paths.
type CodexMetadata struct {
	UserHome          string
	StateDBPath       string
	HistoryDBPath     string
	ProjectsByID      map[string]CodexProject
	ProjectsByPath    map[string]CodexProject
	ThreadProjectIDs  map[string]string
	ProjectlessIDs    map[string]bool
	SessionIndexNames map[string]string
	Threads           map[string]CodexThreadMeta
	ParentByChild     map[string]string
	ProjectCache      *project.Cache
}

func (m *CodexMetadata) detectProject(workspacePath string) model.Project {
	if m != nil && m.ProjectCache != nil {
		return m.ProjectCache.Detect(workspacePath)
	}
	return project.Detect(workspacePath)
}

func newCodexMetadata(userHome string) *CodexMetadata {
	return &CodexMetadata{
		UserHome:          strings.TrimSpace(userHome),
		ProjectsByID:      make(map[string]CodexProject),
		ProjectsByPath:    make(map[string]CodexProject),
		ThreadProjectIDs:  make(map[string]string),
		ProjectlessIDs:    make(map[string]bool),
		SessionIndexNames: make(map[string]string),
		Threads:           make(map[string]CodexThreadMeta),
		ParentByChild:     make(map[string]string),
	}
}

func resolveUserHome(override string) string {
	if h := strings.TrimSpace(override); h != "" {
		return h
	}
	if h, err := os.UserHomeDir(); err == nil {
		return strings.TrimSpace(h)
	}
	return ""
}

func findLatestVersionedSQLite(dir, prefix string) string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	bestNum := -1
	bestPath := ""
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if !strings.HasPrefix(name, prefix) || !strings.HasSuffix(name, ".sqlite") {
			continue
		}
		numStr := strings.TrimSuffix(strings.TrimPrefix(name, prefix), ".sqlite")
		if numStr == "" {
			continue
		}
		n, err := strconv.Atoi(numStr)
		if err != nil {
			continue
		}
		if n > bestNum {
			bestNum = n
			bestPath = filepath.Join(dir, name)
		}
	}
	return bestPath
}

type codexGlobalStateFile struct {
	LocalProjects map[string]struct {
		ID        string   `json:"id"`
		Name      string   `json:"name"`
		RootPaths []string `json:"rootPaths"`
	} `json:"local-projects"`
	ThreadProjectAssignments map[string]struct {
		ProjectKind string `json:"projectKind"`
		ProjectID   string `json:"projectId"`
	} `json:"thread-project-assignments"`
	ProjectlessThreadIDs []string `json:"projectless-thread-ids"`
}

// LoadCodexProjects reads .codex-global-state.json and session_index.jsonl using pure Go (fast for live hooks).
func LoadCodexProjects(userHome string, extraConfigDirs ...string) *CodexMetadata {
	home := resolveUserHome(userHome)
	meta := newCodexMetadata(home)

	var codexDirs []string
	seen := make(map[string]bool)
	addDir := func(d string) {
		trimmed := strings.TrimSpace(d)
		if trimmed == "" {
			return
		}
		clean := filepath.Clean(trimmed)
		k := strings.ToLower(clean)
		if !seen[k] {
			seen[k] = true
			codexDirs = append(codexDirs, clean)
		}
	}
	for _, extra := range extraConfigDirs {
		addDir(extra)
	}
	if home != "" {
		addDir(filepath.Join(home, ".codex"))
	}
	if len(codexDirs) == 0 {
		return meta
	}

	codexDir := codexDirs[0]
	for _, d := range codexDirs {
		if meta.StateDBPath == "" {
			meta.StateDBPath = findLatestVersionedSQLite(d, "state_")
		}
		if meta.HistoryDBPath == "" {
			meta.HistoryDBPath = findLatestVersionedSQLite(d, "thread_history_")
		}
		if _, err := os.Stat(filepath.Join(d, ".codex-global-state.json")); err == nil && codexDir == codexDirs[0] {
			codexDir = d
		}
	}

	if raw, err := os.ReadFile(filepath.Join(codexDir, ".codex-global-state.json")); err == nil {
		var gs codexGlobalStateFile
		if json.Unmarshal(StripBOM(raw), &gs) == nil {
			for key, lp := range gs.LocalProjects {
				id := strings.TrimSpace(lp.ID)
				if id == "" {
					id = strings.TrimSpace(key)
				}
				name := strings.TrimSpace(lp.Name)
				if id == "" || name == "" {
					continue
				}
				var roots []string
				for _, rp := range lp.RootPaths {
					rp = strings.TrimSpace(rp)
					if rp != "" {
						roots = append(roots, filepath.Clean(rp))
					}
				}
				cp := CodexProject{ID: id, Name: name, RootPaths: roots}
				meta.ProjectsByID[id] = cp
				for _, rp := range roots {
					if _, exists := meta.ProjectsByPath[rp]; !exists {
						meta.ProjectsByPath[rp] = cp
					}
				}
			}
			for tid, assign := range gs.ThreadProjectAssignments {
				tid = strings.TrimSpace(tid)
				pid := strings.TrimSpace(assign.ProjectID)
				if tid != "" && pid != "" {
					meta.ThreadProjectIDs[tid] = pid
				}
			}
			for _, tid := range gs.ProjectlessThreadIDs {
				tid = strings.TrimSpace(tid)
				if tid != "" {
					meta.ProjectlessIDs[tid] = true
				}
			}
		}
	}

	loadCodexSessionIndex(filepath.Join(codexDir, "session_index.jsonl"), meta)
	return meta
}

func loadCodexSessionIndex(indexPath string, meta *CodexMetadata) {
	f, err := os.Open(indexPath)
	if err != nil {
		return
	}
	defer f.Close()

	reader := bufio.NewReaderSize(f, 32*1024)
	for {
		line, err := reader.ReadBytes('\n')
		trimmed := bytes.TrimSpace(StripBOM(line))
		if len(trimmed) > 0 {
			var row struct {
				ID         string `json:"id"`
				ThreadName string `json:"thread_name"`
			}
			if json.Unmarshal(trimmed, &row) == nil {
				id := strings.TrimSpace(row.ID)
				name := collapseWhitespace(row.ThreadName)
				if id != "" && name != "" {
					meta.SessionIndexNames[id] = name
				}
			}
		}
		if err != nil {
			if err == io.EOF {
				break
			}
			return
		}
	}
}

// LoadCodexMetadata loads Codex global state plus projects, threads, and spawn edges from state_*.sqlite.
func LoadCodexMetadata(userHome string, extraConfigDirs ...string) *CodexMetadata {
	meta := LoadCodexProjects(userHome, extraConfigDirs...)
	if meta.StateDBPath == "" {
		return meta
	}

	sqliteBin, err := exec.LookPath("sqlite3")
	if err != nil {
		return meta
	}

	loadCodexProjectsFromSQLite(sqliteBin, meta.StateDBPath, meta)
	loadCodexSpawnEdgesFromSQLite(sqliteBin, meta.StateDBPath, meta)
	loadCodexThreadsFromSQLite(sqliteBin, meta.StateDBPath, meta)

	// Propagate parent relationships (up to 8 hops) for subagent threads.
	for id, tm := range meta.Threads {
		if tm.ParentThreadID == "" {
			if p := meta.ParentByChild[id]; p != "" {
				tm.ParentThreadID = p
			}
		}
		if meta.ProjectlessIDs[id] {
			tm.IsProjectless = true
		}
		curParent := tm.ParentThreadID
		for hop := 0; hop < 8 && curParent != ""; hop++ {
			if meta.ProjectlessIDs[curParent] {
				tm.IsProjectless = true
			}
			if tm.ProjectID == "" {
				if pid := meta.ThreadProjectIDs[curParent]; pid != "" {
					tm.ProjectID = pid
				}
			}
			parent, ok := meta.Threads[curParent]
			if !ok {
				curParent = meta.ParentByChild[curParent]
				continue
			}
			if tm.ProjectID == "" && parent.ProjectID != "" {
				tm.ProjectID = parent.ProjectID
			}
			if tm.CWD == "" && parent.CWD != "" {
				tm.CWD = parent.CWD
			}
			if parent.IsProjectless {
				tm.IsProjectless = true
			}
			curParent = parent.ParentThreadID
			if curParent == "" {
				curParent = meta.ParentByChild[parent.ID]
			}
		}
		meta.Threads[id] = tm
	}

	return meta
}

func loadCodexProjectsFromSQLite(sqliteBin, dbPath string, meta *CodexMetadata) {
	q := `SELECT p.id AS id, p.name AS name, ifnull(pr.path,'') AS path
	      FROM projects p
	      LEFT JOIN project_roots pr ON pr.project_id = p.id
	      ORDER BY p.position ASC, pr.position ASC`
	out, err := runSQLiteQueryWithTimeout(sqliteBin, dbPath, q, true, 5*time.Second)
	if err != nil {
		return
	}
	trimmed := bytes.TrimSpace(out)
	if len(trimmed) == 0 {
		return
	}
	var rows []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
		Path string `json:"path"`
	}
	if json.Unmarshal(trimmed, &rows) != nil {
		return
	}
	rootsByID := make(map[string][]string)
	namesByID := make(map[string]string)
	for _, r := range rows {
		id := strings.TrimSpace(r.ID)
		name := strings.TrimSpace(r.Name)
		if id == "" || name == "" {
			continue
		}
		namesByID[id] = name
		if rp := strings.TrimSpace(r.Path); rp != "" {
			clean := filepath.Clean(rp)
			list := rootsByID[id]
			addUnique(&list, clean)
			rootsByID[id] = list
		}
	}
	for id, name := range namesByID {
		cp := meta.ProjectsByID[id]
		cp.ID = id
		cp.Name = name
		for _, rp := range rootsByID[id] {
			addUnique(&cp.RootPaths, rp)
		}
		meta.ProjectsByID[id] = cp
		for _, rp := range cp.RootPaths {
			meta.ProjectsByPath[rp] = cp
		}
	}
}

func loadCodexSpawnEdgesFromSQLite(sqliteBin, dbPath string, meta *CodexMetadata) {
	q := `SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges`
	out, err := runSQLiteQueryWithTimeout(sqliteBin, dbPath, q, true, 5*time.Second)
	if err != nil {
		return
	}
	trimmed := bytes.TrimSpace(out)
	if len(trimmed) == 0 {
		return
	}
	var rows []struct {
		ParentID string `json:"parent_thread_id"`
		ChildID  string `json:"child_thread_id"`
	}
	if json.Unmarshal(trimmed, &rows) != nil {
		return
	}
	for _, r := range rows {
		c := strings.TrimSpace(r.ChildID)
		p := strings.TrimSpace(r.ParentID)
		if c != "" && p != "" && meta.ParentByChild[c] == "" {
			meta.ParentByChild[c] = p
		}
	}
}

func hasSQLiteColumn(sqliteBin, dbPath, tableName, columnName string) bool {
	out, err := runSQLiteQueryWithTimeout(sqliteBin, dbPath, fmt.Sprintf("PRAGMA table_info(%s)", tableName), true, 5*time.Second)
	if err != nil {
		return false
	}
	var cols []struct {
		Name string `json:"name"`
	}
	if json.Unmarshal(bytes.TrimSpace(out), &cols) != nil {
		return false
	}
	for _, c := range cols {
		if strings.EqualFold(strings.TrimSpace(c.Name), columnName) {
			return true
		}
	}
	return false
}

func loadCodexThreadsFromSQLite(sqliteBin, dbPath string, meta *CodexMetadata) {
	attachedCol := ""
	if hasSQLiteColumn(sqliteBin, dbPath, "threads", "attached_thread_parent_id") {
		attachedCol = ", ifnull(attached_thread_parent_id,'') AS attached_thread_parent_id"
	}
	q := `SELECT id, ifnull(rollout_path,'') AS rollout_path, ifnull(created_at,0) AS created_at,
	             ifnull(updated_at,0) AS updated_at, ifnull(cwd,'') AS cwd, ifnull(name,'') AS name,
	             ifnull(title,'') AS title, ifnull(first_user_message,'') AS first_user_message,
	             ifnull(tokens_used,0) AS tokens_used, ifnull(model,'') AS model,
	             ifnull(git_origin_url,'') AS git_origin_url, ifnull(git_branch,'') AS git_branch,
	             ifnull(archived,0) AS archived, ifnull(project_id,'') AS project_id,
	             ifnull(source,'') AS source, ifnull(thread_source,'') AS thread_source` + attachedCol + `
	      FROM threads`
	out, err := runSQLiteQueryWithTimeout(sqliteBin, dbPath, q, true, 5*time.Second)
	if err != nil {
		return
	}
	trimmed := bytes.TrimSpace(out)
	if len(trimmed) == 0 {
		return
	}
	var rows []struct {
		ID                     string `json:"id"`
		RolloutPath            string `json:"rollout_path"`
		CreatedAt              int64  `json:"created_at"`
		UpdatedAt              int64  `json:"updated_at"`
		CWD                    string `json:"cwd"`
		Name                   string `json:"name"`
		Title                  string `json:"title"`
		FirstUserMessage       string `json:"first_user_message"`
		TokensUsed             int64  `json:"tokens_used"`
		Model                  string `json:"model"`
		GitOriginURL           string `json:"git_origin_url"`
		GitBranch              string `json:"git_branch"`
		Archived               int    `json:"archived"`
		ProjectID              string `json:"project_id"`
		Source                 string `json:"source"`
		ThreadSource           string `json:"thread_source"`
		AttachedThreadParentID string `json:"attached_thread_parent_id"`
	}
	if json.Unmarshal(trimmed, &rows) != nil {
		return
	}
	for _, r := range rows {
		id := strings.TrimSpace(r.ID)
		if id == "" {
			continue
		}
		cwd := strings.TrimSpace(r.CWD)
		if cwd != "" {
			cwd = filepath.Clean(cwd)
		}
		parentID := meta.ParentByChild[id]
		if parentID == "" {
			parentID = strings.TrimSpace(r.AttachedThreadParentID)
		}
		if parentID == "" {
			parentID = extractCodexParentFromSource(r.Source)
		}
		if parentID != "" && parentID != id && meta.ParentByChild[id] == "" {
			meta.ParentByChild[id] = parentID
		}
		pid := strings.TrimSpace(r.ProjectID)
		if pid == "" {
			pid = meta.ThreadProjectIDs[id]
		}
		meta.Threads[id] = CodexThreadMeta{
			ID:               id,
			RolloutPath:      strings.TrimSpace(r.RolloutPath),
			CWD:              cwd,
			Name:             collapseWhitespace(r.Name),
			Title:            collapseWhitespace(r.Title),
			FirstUserMessage: strings.TrimSpace(r.FirstUserMessage),
			Model:            strings.TrimSpace(r.Model),
			GitOriginURL:     strings.TrimSpace(r.GitOriginURL),
			GitBranch:        strings.TrimSpace(r.GitBranch),
			Source:           strings.TrimSpace(r.Source),
			ThreadSource:     strings.TrimSpace(r.ThreadSource),
			ProjectID:        pid,
			ParentThreadID:   parentID,
			CreatedAt:        r.CreatedAt,
			UpdatedAt:        r.UpdatedAt,
			TokensUsed:       r.TokensUsed,
			Archived:         r.Archived != 0,
			IsProjectless:    meta.ProjectlessIDs[id],
		}
	}
}

// ExtractCodexParentThreadID extracts parent_thread_id from a Codex session_meta source field
// (either JSON string or map) or direct parent_thread_id field.
func ExtractCodexParentThreadID(v any) string {
	switch val := v.(type) {
	case string:
		return extractCodexParentFromSource(val)
	case map[string]any:
		if sub := mapVal(val, "subagent"); sub != nil {
			if ts := mapVal(sub, "thread_spawn"); ts != nil {
				if pid := firstStr(ts, "parent_thread_id", "parentThreadId"); pid != "" {
					return pid
				}
			}
		}
		return firstStr(val, "parent_thread_id", "parentThreadId")
	default:
		return ""
	}
}

// ResolveRootThreadID walks ParentThreadID / ParentByChild up to 8 hops with cycle protection.
func (m *CodexMetadata) ResolveRootThreadID(threadID string) string {
	cur := strings.TrimSpace(threadID)
	if cur == "" || m == nil {
		return cur
	}
	visited := map[string]bool{cur: true}
	for hop := 0; hop < 8; hop++ {
		parent := strings.TrimSpace(m.Threads[cur].ParentThreadID)
		if parent == "" {
			parent = strings.TrimSpace(m.ParentByChild[cur])
		}
		if parent == "" || visited[parent] {
			break
		}
		visited[parent] = true
		cur = parent
	}
	return cur
}

func extractCodexParentFromSource(source string) string {
	trimmed := strings.TrimSpace(source)
	if !strings.HasPrefix(trimmed, "{") {
		return ""
	}
	var doc struct {
		Subagent struct {
			ThreadSpawn struct {
				ParentThreadID string `json:"parent_thread_id"`
			} `json:"thread_spawn"`
		} `json:"subagent"`
	}
	if json.Unmarshal([]byte(trimmed), &doc) != nil {
		return ""
	}
	return strings.TrimSpace(doc.Subagent.ThreadSpawn.ParentThreadID)
}

func isCodexScratchDir(path, userHome string) bool {
	clean := strings.TrimSpace(path)
	if clean == "" {
		return false
	}
	clean = filepath.Clean(clean)
	if home := strings.TrimSpace(userHome); home != "" && clean == filepath.Clean(home) {
		return true
	}
	return codexScratchPathRe.MatchString(filepath.ToSlash(clean))
}

// MatchProjectByPath matches workspacePath against Codex project roots (exact or ancestor dir).
func (m *CodexMetadata) MatchProjectByPath(workspacePath string) (CodexProject, bool) {
	if m == nil || len(m.ProjectsByPath) == 0 {
		return CodexProject{}, false
	}
	clean := strings.TrimSpace(workspacePath)
	if clean == "" {
		return CodexProject{}, false
	}
	dir := filepath.Clean(clean)
	for {
		if cp, ok := m.ProjectsByPath[dir]; ok {
			return cp, true
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return CodexProject{}, false
}

// ResolveProject resolves unified project metadata for a Codex session/thread.
func (m *CodexMetadata) ResolveProject(sessionID, workspacePath string) (model.Project, CodexThreadMeta) {
	var tm CodexThreadMeta
	if m != nil && sessionID != "" {
		tm = m.Threads[sessionID]
	}

	title := ""
	if m != nil && sessionID != "" {
		title = firstNonEmptyStr(tm.Name, m.SessionIndexNames[sessionID], tm.Title)
	}
	title = model.TruncateRunes(collapseWhitespace(title), 80)
	if tm.Name == "" {
		tm.Name = title
	}

	workspace := strings.TrimSpace(workspacePath)
	if workspace == "" {
		workspace = tm.CWD
	}
	if workspace != "" {
		workspace = filepath.Clean(workspace)
	}

	isProjectless := tm.IsProjectless
	explicitProjectID := tm.ProjectID
	if m != nil && sessionID != "" {
		if m.ProjectlessIDs[sessionID] {
			isProjectless = true
		}
		if explicitProjectID == "" {
			explicitProjectID = m.ThreadProjectIDs[sessionID]
		}
		cur := sessionID
		for hop := 0; hop < 8 && cur != ""; hop++ {
			parent := m.Threads[cur].ParentThreadID
			if parent == "" {
				parent = m.ParentByChild[cur]
			}
			if parent == "" {
				break
			}
			if m.ProjectlessIDs[parent] {
				isProjectless = true
			}
			if explicitProjectID == "" {
				if pid := m.ThreadProjectIDs[parent]; pid != "" {
					explicitProjectID = pid
				} else if pid := m.Threads[parent].ProjectID; pid != "" {
					explicitProjectID = pid
				}
			}
			if workspace == "" {
				workspace = m.Threads[parent].CWD
			}
			cur = parent
		}
	}

	var matched CodexProject
	hasMatched := false
	if m != nil && explicitProjectID != "" {
		if cp, ok := m.ProjectsByID[explicitProjectID]; ok && cp.Name != "" {
			matched = cp
			hasMatched = true
		}
	}
	if !hasMatched && m != nil && workspace != "" && !isProjectless {
		if cp, ok := m.MatchProjectByPath(workspace); ok {
			matched = cp
			hasMatched = true
		}
	}

	if hasMatched {
		detectPath := workspace
		if detectPath == "" && len(matched.RootPaths) > 0 {
			detectPath = matched.RootPaths[0]
		}
		proj := m.detectProject(detectPath)
		proj.Name = matched.Name
		if len(matched.RootPaths) > 1 || proj.Key == "" || proj.Key == "general" {
			proj.Key = "codex:" + matched.ID
		}
		if proj.GitRepo == "" && tm.GitOriginURL != "" {
			proj.GitRepo = tm.GitOriginURL
		}
		if proj.GitBranch == "" && tm.GitBranch != "" {
			proj.GitBranch = tm.GitBranch
		}
		return proj, tm
	}

	home := ""
	if m != nil {
		home = m.UserHome
	}
	if isProjectless || isCodexScratchDir(workspace, home) {
		tempName := "general"
		if title != "" {
			tempName = "临时会话 · " + title
		}
		return model.Project{
			Key:           "general",
			Name:          tempName,
			WorkspacePath: workspace,
		}, tm
	}

	proj := m.detectProject(workspace)
	if proj.Key == "general" && title != "" {
		proj.Name = "临时会话 · " + title
	}
	return proj, tm
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

// LoadCodexHistoryTurns batch-loads turn & item records from ~/.codex/thread_history_*.sqlite.
func LoadCodexHistoryTurns(historyDBPath string, threadIDs []string, cutoffUnixSec int64) map[string][]CodexSQLiteTurn {
	result := make(map[string][]CodexSQLiteTurn)
	dbPath := strings.TrimSpace(historyDBPath)
	if dbPath == "" || len(threadIDs) == 0 {
		return result
	}
	if _, err := os.Stat(dbPath); err != nil {
		return result
	}
	sqliteBin, err := exec.LookPath("sqlite3")
	if err != nil {
		return result
	}

	const batchSize = 100
	for i := 0; i < len(threadIDs); i += batchSize {
		end := i + batchSize
		if end > len(threadIDs) {
			end = len(threadIDs)
		}
		inClause := buildSQLInClause(threadIDs[i:end])
		if inClause == "" {
			continue
		}
		loadCodexHistoryBatch(sqliteBin, dbPath, inClause, cutoffUnixSec, result)
	}
	return result
}

func buildSQLInClause(ids []string) string {
	var quoted []string
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		escaped := strings.ReplaceAll(id, "'", "''")
		quoted = append(quoted, "'"+escaped+"'")
	}
	return strings.Join(quoted, ",")
}

func loadCodexHistoryBatch(sqliteBin, dbPath, inClause string, cutoffUnixSec int64, dst map[string][]CodexSQLiteTurn) {
	cutoffStr := strconv.FormatInt(cutoffUnixSec, 10)
	turnsQuery := `SELECT thread_id, turn_id, ifnull(rollout_ordinal,0) AS rollout_ordinal,
	                      ifnull(status,'') AS status, ifnull(started_at,0) AS started_at,
	                      ifnull(completed_at,0) AS completed_at, ifnull(duration_ms,0) AS duration_ms
	               FROM thread_turns
	               WHERE thread_id IN (` + inClause + `)
	                 AND COALESCE(completed_at, started_at, 0) >= ` + cutoffStr + `
	               ORDER BY thread_id, rollout_ordinal ASC`
	out, err := runSQLiteQueryWithTimeout(sqliteBin, dbPath, turnsQuery, true, 15*time.Second)
	if err != nil {
		return
	}
	trimmed := bytes.TrimSpace(out)
	if len(trimmed) == 0 {
		return
	}
	var turnRows []struct {
		ThreadID       string `json:"thread_id"`
		TurnID         string `json:"turn_id"`
		RolloutOrdinal int64  `json:"rollout_ordinal"`
		Status         string `json:"status"`
		StartedAt      int64  `json:"started_at"`
		CompletedAt    int64  `json:"completed_at"`
		DurationMs     int64  `json:"duration_ms"`
	}
	if json.Unmarshal(trimmed, &turnRows) != nil || len(turnRows) == 0 {
		return
	}

	turnMap := make(map[string]*codexTurnAgg, len(turnRows))
	orderedKeys := make([]string, 0, len(turnRows))
	for _, r := range turnRows {
		if r.ThreadID == "" || r.TurnID == "" {
			continue
		}
		tsSec := r.CompletedAt
		if tsSec <= 0 {
			tsSec = r.StartedAt
		}
		var ts time.Time
		if tsSec > 0 {
			ts = time.Unix(tsSec, 0).UTC()
		}
		st := strings.TrimSpace(r.Status)
		if st == "" || st == "completed" {
			st = "completed"
		}
		k := r.ThreadID + "\x00" + r.TurnID
		turnMap[k] = &codexTurnAgg{
			threadID: r.ThreadID,
			turn: CodexSQLiteTurn{
				TurnID:     r.TurnID,
				Ordinal:    r.RolloutOrdinal,
				Status:     st,
				Timestamp:  ts,
				DurationMs: max(0, r.DurationMs),
			},
		}
		orderedKeys = append(orderedKeys, k)
	}

	itemsQuery := `SELECT thread_id, turn_id, item_type,
	                 CASE
	                   WHEN item_type IN ('userMessage','agentMessage') THEN item_json
	                   WHEN item_type = 'mcpToolCall' THEN CASE
	                     WHEN json_valid(item_json) THEN json_object(
	                       'server', json_extract(item_json, '$.server'),
	                       'tool', json_extract(item_json, '$.tool'),
	                       'name', json_extract(item_json, '$.name'),
	                       'arguments', CASE
	                         WHEN json_type(item_json, '$.arguments') IN ('object', 'array') AND length(json(json_extract(item_json, '$.arguments'))) <= 8192 THEN json(json_extract(item_json, '$.arguments'))
	                         WHEN json_type(item_json, '$.arguments') = 'text' AND length(json_extract(item_json, '$.arguments')) <= 8192 THEN json_extract(item_json, '$.arguments')
	                         ELSE json_object(
	                           'file_path', json_extract(item_json, '$.arguments.file_path'),
	                           'filePath', json_extract(item_json, '$.arguments.filePath'),
	                           'path', json_extract(item_json, '$.arguments.path'),
	                           'TargetFile', json_extract(item_json, '$.arguments.TargetFile'),
	                           'target_file', json_extract(item_json, '$.arguments.target_file'),
	                           'AbsolutePath', json_extract(item_json, '$.arguments.AbsolutePath'),
	                           'notebook_path', json_extract(item_json, '$.arguments.notebook_path'),
	                           'file', json_extract(item_json, '$.arguments.file')
	                         )
	                       END
	                     )
	                     ELSE ''
	                   END
	                   WHEN item_type = 'fileChange' THEN CASE
	                     WHEN json_valid(item_json) AND json_type(item_json, '$.changes') = 'array' THEN (
	                       SELECT json_object('changes', coalesce(json_group_array(json_object(
	                         'path', json_extract(value, '$.path'),
	                         'file_path', json_extract(value, '$.file_path')
	                       )), json('[]')))
	                       FROM json_each(item_json, '$.changes')
	                     )
	                     ELSE ''
	                   END
	                   ELSE ''
	                 END AS item_json
	               FROM thread_items
	               WHERE thread_id IN (` + inClause + `)
	                 AND item_type IN ('userMessage','agentMessage','commandExecution','fileChange','mcpToolCall','webSearch','collabAgentToolCall','dynamicToolCall','imageGeneration','imageView')
	                 AND EXISTS (
	                   SELECT 1 FROM thread_turns tt
	                   WHERE tt.thread_id = thread_items.thread_id
	                     AND tt.turn_id = thread_items.turn_id
	                     AND COALESCE(tt.completed_at, tt.started_at, 0) >= ` + cutoffStr + `
	                 )
	               ORDER BY thread_id, rollout_ordinal ASC`
	itemsOut, err := runSQLiteQueryWithTimeout(sqliteBin, dbPath, itemsQuery, true, 15*time.Second)
	if err != nil {
		// Fallback for legacy sqlite3 builds without JSON1 functions.
		fallbackQuery := `SELECT thread_id, turn_id, item_type,
		                    CASE WHEN item_type IN ('userMessage','agentMessage','fileChange','mcpToolCall') THEN item_json ELSE '' END AS item_json
		                  FROM thread_items
		                  WHERE thread_id IN (` + inClause + `)
		                    AND item_type IN ('userMessage','agentMessage','commandExecution','fileChange','mcpToolCall','webSearch','collabAgentToolCall','dynamicToolCall','imageGeneration','imageView')
		                    AND EXISTS (
		                      SELECT 1 FROM thread_turns tt
		                      WHERE tt.thread_id = thread_items.thread_id
		                        AND tt.turn_id = thread_items.turn_id
		                        AND COALESCE(tt.completed_at, tt.started_at, 0) >= ` + cutoffStr + `
		                    )
		                  ORDER BY thread_id, rollout_ordinal ASC`
		itemsOut, err = runSQLiteQueryWithTimeout(sqliteBin, dbPath, fallbackQuery, true, 15*time.Second)
	}
	if err == nil {
		itemsTrimmed := bytes.TrimSpace(itemsOut)
		if len(itemsTrimmed) > 0 {
			var itemRows []struct {
				ThreadID string `json:"thread_id"`
				TurnID   string `json:"turn_id"`
				ItemType string `json:"item_type"`
				ItemJSON string `json:"item_json"`
			}
			if json.Unmarshal(itemsTrimmed, &itemRows) == nil {
				for _, ir := range itemRows {
					agg := turnMap[ir.ThreadID+"\x00"+ir.TurnID]
					if agg == nil {
						continue
					}
					consumeCodexSQLiteItem(agg, ir.ItemType, ir.ItemJSON)
				}
			}
		}
	}

	for _, k := range orderedKeys {
		agg := turnMap[k]
		if agg == nil {
			continue
		}
		if agg.finalAnswer != "" {
			agg.turn.Response = agg.finalAnswer
		} else if agg.lastCommentary != "" {
			agg.turn.Response = agg.lastCommentary
		}
		dst[agg.threadID] = append(dst[agg.threadID], agg.turn)
	}
}

type codexTurnAgg struct {
	threadID       string
	turn           CodexSQLiteTurn
	finalAnswer    string
	lastCommentary string
}

func consumeCodexSQLiteItem(agg *codexTurnAgg, itemType, itemJSON string) {
	switch itemType {
	case "commandExecution":
		addUnique(&agg.turn.ToolsUsed, "shell")
		return
	case "webSearch":
		addUnique(&agg.turn.ToolsUsed, "web_search")
		return
	case "userMessage", "agentMessage", "fileChange", "mcpToolCall":
	default:
		if itemType != "" {
			addUnique(&agg.turn.ToolsUsed, itemType)
		}
		return
	}

	if strings.TrimSpace(itemJSON) == "" {
		return
	}
	var payload map[string]any
	if json.Unmarshal([]byte(itemJSON), &payload) != nil || payload == nil {
		return
	}
	switch itemType {
	case "userMessage":
		text := extractCodexMessageText(payload["content"])
		if text == "" {
			text = firstStr(payload, "text", "message")
		}
		if text == "" || isCodexInjectedBoilerplate(text) {
			return
		}
		if agg.turn.Prompt == "" {
			agg.turn.Prompt = text
		}
	case "agentMessage":
		text := firstStr(payload, "text", "message")
		if text == "" {
			text = extractCodexMessageText(payload["content"])
		}
		if text == "" {
			return
		}
		phase := strings.ToLower(firstStr(payload, "phase"))
		if phase == "commentary" {
			agg.lastCommentary = text
		} else {
			agg.finalAnswer = text
		}
	case "fileChange":
		addUnique(&agg.turn.ToolsUsed, "fileChange")
		if arr, ok := payload["changes"].([]any); ok {
			for _, item := range arr {
				if ch, ok := item.(map[string]any); ok {
					if p := firstStr(ch, "path", "file_path"); p != "" {
						addUnique(&agg.turn.FilesTouched, p)
					}
				}
			}
		}
	case "mcpToolCall":
		srv := firstStr(payload, "server")
		tool := firstStr(payload, "tool", "name")
		label := tool
		if srv != "" && tool != "" {
			label = srv + ":" + tool
		} else if label == "" {
			label = srv
		}
		if label != "" {
			addUnique(&agg.turn.ToolsUsed, label)
		}
		if args, ok := payload["arguments"]; ok {
			extractFilesFromValue(args, &agg.turn.FilesTouched)
		}
	}
}
