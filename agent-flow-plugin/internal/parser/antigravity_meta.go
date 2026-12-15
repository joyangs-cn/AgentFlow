package parser

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"
	"unicode"

	"modelreporter/agent-flow/internal/model"
	"modelreporter/agent-flow/internal/project"
)

// AntigravityProject describes a project defined under ~/.gemini/config/projects/*.json.
type AntigravityProject struct {
	ID             string
	Name           string
	WorkspacePaths []string
	IsSidecar      bool
}

// AntigravityConversationMeta describes conversation metadata from conversation_summaries.db.
type AntigravityConversationMeta struct {
	ConversationID       string
	Title                string
	ProjectID            string
	ProjectName          string
	WorkspacePath        string
	ParentConversationID string
	NestingDepth         int
	AgentName            string
}

// AntigravityMetadata holds loaded Antigravity project definitions and conversation mappings.
type AntigravityMetadata struct {
	ProjectsByID   map[string]AntigravityProject
	ProjectsByPath map[string]AntigravityProject
	Conversations  map[string]AntigravityConversationMeta
	ProjectCache   *project.Cache
}

func (m *AntigravityMetadata) detectProject(workspacePath string) model.Project {
	if m != nil && m.ProjectCache != nil {
		return m.ProjectCache.Detect(workspacePath)
	}
	return project.Detect(workspacePath)
}

func newAntigravityMetadata() *AntigravityMetadata {
	return &AntigravityMetadata{
		ProjectsByID:   make(map[string]AntigravityProject),
		ProjectsByPath: make(map[string]AntigravityProject),
		Conversations:  make(map[string]AntigravityConversationMeta),
	}
}

type antigravityProjectFile struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	ProjectResources struct {
		Resources []struct {
			FolderURI string `json:"folderUri"`
			GitFolder struct {
				FolderURI string `json:"folderUri"`
			} `json:"gitFolder"`
		} `json:"resources"`
	} `json:"projectResources"`
	Sidecar struct {
		SidecarID string `json:"sidecarId"`
	} `json:"sidecar"`
}

func isGenericAntigravityProject(projectID, projectName string) bool {
	id := strings.ToLower(strings.TrimSpace(projectID))
	name := strings.ToLower(strings.TrimSpace(projectName))
	return id == "default-cli-project" || id == "outside-of-project" || name == "cli project"
}

func antigravityGeminiRoots(userHome string, extraConfigDirs ...string) []string {
	var roots []string
	seen := make(map[string]bool)
	add := func(d string) {
		trimmed := strings.TrimSpace(d)
		if trimmed == "" {
			return
		}
		clean := filepath.Clean(trimmed)
		if strings.EqualFold(filepath.Base(clean), "config") {
			clean = filepath.Dir(clean)
		}
		k := strings.ToLower(clean)
		if !seen[k] {
			seen[k] = true
			roots = append(roots, clean)
		}
	}
	for _, extra := range extraConfigDirs {
		add(extra)
	}
	if home := strings.TrimSpace(userHome); home != "" {
		add(filepath.Join(home, ".gemini"))
	}
	return roots
}

// LoadAntigravityProjects reads config/projects/*.json using pure Go (fast for live hooks).
func LoadAntigravityProjects(userHome string, extraConfigDirs ...string) *AntigravityMetadata {
	meta := newAntigravityMetadata()
	geminiRoots := antigravityGeminiRoots(userHome, extraConfigDirs...)
	if len(geminiRoots) == 0 {
		return meta
	}

	projectsDir := filepath.Join(geminiRoots[0], "config", "projects")
	for _, gr := range geminiRoots {
		cand := filepath.Join(gr, "config", "projects")
		if _, err := os.Stat(cand); err == nil {
			projectsDir = cand
			break
		}
	}
	entries, err := os.ReadDir(projectsDir)
	if err != nil {
		return meta
	}

	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".json") {
			names = append(names, entry.Name())
		}
	}
	sort.Strings(names)

	for _, name := range names {
		rawBytes, err := os.ReadFile(filepath.Join(projectsDir, name))
		if err != nil {
			continue
		}
		var doc antigravityProjectFile
		if json.Unmarshal(StripBOM(rawBytes), &doc) != nil {
			continue
		}
		id := strings.TrimSpace(doc.ID)
		if id == "" {
			id = strings.TrimSuffix(name, ".json")
		}
		projName := strings.TrimSpace(doc.Name)
		isSidecar := strings.TrimSpace(doc.Sidecar.SidecarID) != ""

		var paths []string
		seenPaths := make(map[string]struct{})
		for _, res := range doc.ProjectResources.Resources {
			for _, rawURI := range []string{res.FolderURI, res.GitFolder.FolderURI} {
				if p := DecodeFileURI(rawURI); p != "" {
					if _, ok := seenPaths[p]; !ok {
						seenPaths[p] = struct{}{}
						paths = append(paths, p)
					}
				}
			}
		}

		proj := AntigravityProject{
			ID:             id,
			Name:           projName,
			WorkspacePaths: paths,
			IsSidecar:      isSidecar,
		}
		meta.ProjectsByID[id] = proj
		if !isSidecar && !isGenericAntigravityProject(id, projName) {
			for _, p := range paths {
				clean := filepath.Clean(p)
				if _, exists := meta.ProjectsByPath[clean]; !exists {
					meta.ProjectsByPath[clean] = proj
				}
			}
		}
	}
	return meta
}

// LoadAntigravityMetadata loads ~/.gemini/config/projects/*.json, filesystem subagent descriptors,
// and conversation_summaries.db across Antigravity roots, resolving parent-child inheritance and project bindings.
func LoadAntigravityMetadata(userHome string, extraConfigDirs ...string) *AntigravityMetadata {
	meta := LoadAntigravityProjects(userHome, extraConfigDirs...)
	geminiRoots := antigravityGeminiRoots(userHome, extraConfigDirs...)
	if len(geminiRoots) == 0 {
		return meta
	}

	var roots []string
	for _, gr := range geminiRoots {
		roots = append(roots,
			filepath.Join(gr, "antigravity"),
			filepath.Join(gr, "antigravity-cli"),
			filepath.Join(gr, "antigravity-ide"),
		)
	}

	loadAntigravitySubagentsFromFS(roots, meta)

	if sqliteBin, err := exec.LookPath("sqlite3"); err == nil {
		for _, root := range roots {
			dbPath := filepath.Join(root, "conversation_summaries.db")
			if _, statErr := os.Stat(dbPath); statErr != nil {
				continue
			}
			loadSummariesFromSQLiteFiltered(sqliteBin, dbPath, "", meta)
			loadParentsFromSQLiteFiltered(sqliteBin, dbPath, "", meta)
		}
	}

	resolveConversationInheritanceAndProjects(meta)
	return meta
}

// LoadAntigravityConversationByID loads ~/.gemini/config/projects/*.json plus metadata for a single
// conversation (and up to 8 parent hops) for fast live-hook enrichment.
func LoadAntigravityConversationByID(userHome, conversationID string, extraConfigDirs ...string) *AntigravityMetadata {
	meta := LoadAntigravityProjects(userHome, extraConfigDirs...)
	cid := strings.TrimSpace(conversationID)
	geminiRoots := antigravityGeminiRoots(userHome, extraConfigDirs...)
	if len(geminiRoots) == 0 || cid == "" {
		return meta
	}

	var roots []string
	for _, gr := range geminiRoots {
		roots = append(roots,
			filepath.Join(gr, "antigravity"),
			filepath.Join(gr, "antigravity-cli"),
			filepath.Join(gr, "antigravity-ide"),
		)
	}

	sqliteBin, sqlErr := exec.LookPath("sqlite3")
	var dbPaths []string
	if sqlErr == nil {
		for _, root := range roots {
			dbPath := filepath.Join(root, "conversation_summaries.db")
			if _, statErr := os.Stat(dbPath); statErr == nil {
				dbPaths = append(dbPaths, dbPath)
			}
		}
	}

	curID := cid
	visited := make(map[string]bool)
	for hop := 0; hop < 8 && curID != "" && !visited[curID]; hop++ {
		visited[curID] = true
		loadAntigravitySubagentByIDFromFS(roots, curID, meta)
		if sqliteBin != "" && len(dbPaths) > 0 {
			where := " WHERE conversation_id = '" + strings.ReplaceAll(curID, "'", "''") + "'"
			for _, dbPath := range dbPaths {
				loadSummariesFromSQLiteFiltered(sqliteBin, dbPath, where, meta)
				loadParentsFromSQLiteFiltered(sqliteBin, dbPath, where, meta)
			}
		}
		curID = meta.Conversations[curID].ParentConversationID
	}

	resolveConversationInheritanceAndProjects(meta)
	return meta
}

type subagentDescriptorFile struct {
	ConversationID     string `json:"conversationId"`
	SubagentDescriptor struct {
		TypeName string `json:"typeName"`
		Role     string `json:"role"`
	} `json:"subagentDescriptor"`
	WorkspaceURIs []string `json:"workspaceUris"`
}

func mergeSubagentJSONFile(path, parentID, fallbackChildID string, meta *AntigravityMetadata) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var doc subagentDescriptorFile
	if json.Unmarshal(StripBOM(raw), &doc) != nil {
		return
	}
	cid := strings.TrimSpace(doc.ConversationID)
	if cid == "" {
		cid = strings.TrimSpace(fallbackChildID)
	}
	pid := strings.TrimSpace(parentID)
	if cid == "" || pid == "" || cid == pid {
		return
	}

	existing := meta.Conversations[cid]
	existing.ConversationID = cid
	if existing.ParentConversationID == "" {
		existing.ParentConversationID = pid
	}
	if existing.NestingDepth == 0 {
		existing.NestingDepth = 1
	}
	if role := strings.TrimSpace(doc.SubagentDescriptor.Role); existing.AgentName == "" && role != "" {
		existing.AgentName = role
	}
	if existing.WorkspacePath == "" {
		for _, rawURI := range doc.WorkspaceURIs {
			if ws := DecodeFileURI(rawURI); ws != "" {
				existing.WorkspacePath = ws
				break
			}
		}
	}
	meta.Conversations[cid] = existing
}

func loadAntigravitySubagentsFromFS(roots []string, meta *AntigravityMetadata) {
	for _, root := range roots {
		brainDir := filepath.Join(root, "brain")
		convEntries, err := os.ReadDir(brainDir)
		if err != nil {
			continue
		}
		for _, convEntry := range convEntries {
			if !convEntry.IsDir() {
				continue
			}
			parentID := convEntry.Name()
			subDir := filepath.Join(brainDir, parentID, ".system_generated", "subagents")
			subEntries, err := os.ReadDir(subDir)
			if err != nil {
				continue
			}
			for _, subEntry := range subEntries {
				if subEntry.IsDir() || !strings.HasSuffix(subEntry.Name(), ".json") {
					continue
				}
				childID := strings.TrimSuffix(subEntry.Name(), ".json")
				mergeSubagentJSONFile(filepath.Join(subDir, subEntry.Name()), parentID, childID, meta)
			}
		}
	}
}

func loadAntigravitySubagentByIDFromFS(roots []string, childID string, meta *AntigravityMetadata) {
	for _, root := range roots {
		pattern := filepath.Join(root, "brain", "*", ".system_generated", "subagents", childID+".json")
		matches, err := filepath.Glob(pattern)
		if err != nil {
			continue
		}
		for _, match := range matches {
			// match is .../brain/<parentID>/.system_generated/subagents/<childID>.json
			parentID := filepath.Base(filepath.Dir(filepath.Dir(filepath.Dir(match))))
			mergeSubagentJSONFile(match, parentID, childID, meta)
		}
	}
}

// ResolveRootConversationID walks ParentConversationID up to 8 hops with cycle protection
// to find the root conversation ID.
func (m *AntigravityMetadata) ResolveRootConversationID(conversationID string) string {
	cur := strings.TrimSpace(conversationID)
	if cur == "" || m == nil {
		return cur
	}
	visited := map[string]bool{cur: true}
	for hop := 0; hop < 8; hop++ {
		parent := strings.TrimSpace(m.Conversations[cur].ParentConversationID)
		if parent == "" || visited[parent] {
			break
		}
		visited[parent] = true
		cur = parent
	}
	return cur
}

func resolveConversationInheritanceAndProjects(meta *AntigravityMetadata) {
	// Resolve parent chains (up to 8 hops) so subagents inherit project/workspace/title.
	for id, conv := range meta.Conversations {
		curParent := conv.ParentConversationID
		visited := map[string]bool{id: true}
		for hop := 0; hop < 8 && curParent != "" && !visited[curParent]; hop++ {
			visited[curParent] = true
			parent, ok := meta.Conversations[curParent]
			if !ok {
				break
			}
			if (conv.ProjectID == "" || isGenericAntigravityProject(conv.ProjectID, conv.ProjectName)) &&
				parent.ProjectID != "" && !isGenericAntigravityProject(parent.ProjectID, parent.ProjectName) {
				conv.ProjectID = parent.ProjectID
				if parent.ProjectName != "" && !isGenericAntigravityProject(parent.ProjectID, parent.ProjectName) {
					conv.ProjectName = parent.ProjectName
				}
			}
			if conv.WorkspacePath == "" && parent.WorkspacePath != "" {
				conv.WorkspacePath = parent.WorkspacePath
			}
			if conv.Title == "" && parent.Title != "" {
				conv.Title = parent.Title
			}
			curParent = parent.ParentConversationID
		}
		meta.Conversations[id] = conv
	}

	// Enrich conversations with project names and workspace paths from ProjectsByID / ProjectsByPath.
	for id, conv := range meta.Conversations {
		if conv.ProjectID != "" && !isGenericAntigravityProject(conv.ProjectID, "") {
			if proj, ok := meta.ProjectsByID[conv.ProjectID]; ok && !proj.IsSidecar {
				if proj.Name != "" && !isGenericAntigravityProject(proj.ID, proj.Name) {
					conv.ProjectName = proj.Name
				}
				if conv.WorkspacePath == "" && len(proj.WorkspacePaths) > 0 {
					conv.WorkspacePath = proj.WorkspacePaths[0]
				}
			}
		} else {
			if conv.WorkspacePath == "" && conv.ProjectID != "" && conv.ProjectID != "outside-of-project" {
				if proj, ok := meta.ProjectsByID[conv.ProjectID]; ok && !proj.IsSidecar && len(proj.WorkspacePaths) > 0 {
					conv.WorkspacePath = proj.WorkspacePaths[0]
				}
			}
			if conv.WorkspacePath != "" {
				if matched, ok := meta.MatchProjectByPath(conv.WorkspacePath); ok {
					conv.ProjectID = matched.ID
					conv.ProjectName = matched.Name
				} else if isGenericAntigravityProject(conv.ProjectID, conv.ProjectName) {
					conv.ProjectName = ""
				}
			} else if isGenericAntigravityProject(conv.ProjectID, conv.ProjectName) {
				conv.ProjectName = ""
			}
		}
		meta.Conversations[id] = conv
	}
}

type summaryJSONRow struct {
	ConversationID       string `json:"conversation_id"`
	Title                string `json:"title"`
	Preview              string `json:"preview"`
	ProjectID            string `json:"project_id"`
	WorkspaceURIs        string `json:"workspace_uris"`
	ParentConversationID string `json:"parent_conversation_id"`
	NestingDepth         int    `json:"nesting_depth"`
	AgentName            string `json:"agent_name"`
}

type parentJSONRow struct {
	ConversationID string `json:"conversation_id"`
	ParentID       string `json:"parent_id"`
}

func runSQLiteQuery(sqliteBin, dbPath, query string, jsonMode bool) ([]byte, error) {
	return runSQLiteQueryWithTimeout(sqliteBin, dbPath, query, jsonMode, 5*time.Second)
}

func runSQLiteQueryWithTimeout(sqliteBin, dbPath, query string, jsonMode bool, timeout time.Duration) ([]byte, error) {
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	initScript := "/dev/null"
	if runtime.GOOS == "windows" {
		initScript = "NUL"
	}
	args := []string{"-init", initScript, "-readonly"}
	if jsonMode {
		args = append(args, "-json")
	} else {
		args = append(args, "-list", "-noheader", "-separator", "\t")
	}
	args = append(args, dbPath, query)
	cmd := exec.CommandContext(ctx, sqliteBin, args...)
	configureNoWindowCmd(cmd)
	return cmd.Output()
}

func loadSummariesFromSQLiteFiltered(sqliteBin, dbPath, whereClause string, meta *AntigravityMetadata) {
	jsonQuery := `SELECT conversation_id, title, preview, project_id, workspace_uris, parent_conversation_id, nesting_depth, agent_name FROM conversation_summaries` + whereClause
	if out, err := runSQLiteQuery(sqliteBin, dbPath, jsonQuery, true); err == nil {
		trimmed := bytes.TrimSpace(out)
		if len(trimmed) == 0 {
			return
		}
		var rows []summaryJSONRow
		if json.Unmarshal(trimmed, &rows) == nil {
			for _, r := range rows {
				mergeSummaryRow(meta, r)
			}
			return
		}
	}

	tsvQuery := `SELECT replace(replace(replace(ifnull(conversation_id,''), char(9), ' '), char(10), ' '), char(13), ' '), replace(replace(replace(ifnull(title,''), char(9), ' '), char(10), ' '), char(13), ' '), replace(replace(replace(ifnull(preview,''), char(9), ' '), char(10), ' '), char(13), ' '), replace(replace(replace(ifnull(project_id,''), char(9), ' '), char(10), ' '), char(13), ' '), replace(replace(replace(ifnull(workspace_uris,''), char(9), ' '), char(10), ' '), char(13), ' '), replace(replace(replace(ifnull(parent_conversation_id,''), char(9), ' '), char(10), ' '), char(13), ' '), ifnull(nesting_depth,0), replace(replace(replace(ifnull(agent_name,''), char(9), ' '), char(10), ' '), char(13), ' ') FROM conversation_summaries` + whereClause
	out, err := runSQLiteQuery(sqliteBin, dbPath, tsvQuery, false)
	if err != nil {
		return
	}
	scanner := bufio.NewScanner(bytes.NewReader(out))
	for scanner.Scan() {
		parts := strings.SplitN(scanner.Text(), "\t", 8)
		if len(parts) < 8 {
			continue
		}
		depth := 0
		for _, ch := range strings.TrimSpace(parts[6]) {
			if ch >= '0' && ch <= '9' {
				depth = depth*10 + int(ch-'0')
			} else {
				break
			}
		}
		mergeSummaryRow(meta, summaryJSONRow{
			ConversationID:       parts[0],
			Title:                parts[1],
			Preview:              parts[2],
			ProjectID:            parts[3],
			WorkspaceURIs:        parts[4],
			ParentConversationID: parts[5],
			NestingDepth:         depth,
			AgentName:            parts[7],
		})
	}
}

func mergeSummaryRow(meta *AntigravityMetadata, r summaryJSONRow) {
	cid := strings.TrimSpace(r.ConversationID)
	if cid == "" {
		return
	}
	existing := meta.Conversations[cid]
	existing.ConversationID = cid

	title := collapseWhitespace(r.Title)
	if title == "" {
		title = collapseWhitespace(r.Preview)
	}
	if existing.Title == "" && title != "" {
		existing.Title = title
	}
	if pid := strings.TrimSpace(r.ProjectID); existing.ProjectID == "" && pid != "" {
		existing.ProjectID = pid
	}
	if ws := DecodeFileURIList(r.WorkspaceURIs); existing.WorkspacePath == "" && ws != "" {
		existing.WorkspacePath = ws
	}
	if par := strings.TrimSpace(r.ParentConversationID); existing.ParentConversationID == "" && par != "" {
		existing.ParentConversationID = par
	}
	if r.NestingDepth > existing.NestingDepth {
		existing.NestingDepth = r.NestingDepth
	}
	if aname := strings.TrimSpace(r.AgentName); existing.AgentName == "" && aname != "" {
		existing.AgentName = aname
	}
	meta.Conversations[cid] = existing
}

func loadParentsFromSQLiteFiltered(sqliteBin, dbPath, whereClause string, meta *AntigravityMetadata) {
	jsonQuery := `SELECT conversation_id, parent_id FROM conversation_parents` + whereClause
	if out, err := runSQLiteQuery(sqliteBin, dbPath, jsonQuery, true); err == nil {
		trimmed := bytes.TrimSpace(out)
		if len(trimmed) == 0 {
			return
		}
		var rows []parentJSONRow
		if json.Unmarshal(trimmed, &rows) == nil {
			for _, r := range rows {
				mergeParentRow(meta, r.ConversationID, r.ParentID)
			}
			return
		}
	}

	tsvQuery := `SELECT ifnull(conversation_id,''), ifnull(parent_id,'') FROM conversation_parents` + whereClause
	out, err := runSQLiteQuery(sqliteBin, dbPath, tsvQuery, false)
	if err != nil {
		return
	}
	scanner := bufio.NewScanner(bytes.NewReader(out))
	for scanner.Scan() {
		parts := strings.SplitN(scanner.Text(), "\t", 2)
		if len(parts) != 2 {
			continue
		}
		mergeParentRow(meta, parts[0], parts[1])
	}
}

func mergeParentRow(meta *AntigravityMetadata, convID, parentID string) {
	cid := strings.TrimSpace(convID)
	pid := strings.TrimSpace(parentID)
	if cid == "" || pid == "" {
		return
	}
	existing := meta.Conversations[cid]
	existing.ConversationID = cid
	if existing.ParentConversationID == "" {
		existing.ParentConversationID = pid
	}
	if existing.NestingDepth == 0 {
		existing.NestingDepth = 1
	}
	meta.Conversations[cid] = existing
}

// MatchProjectByPath matches a workspace path against loaded Antigravity projects (exact or parent dir).
func (m *AntigravityMetadata) MatchProjectByPath(workspacePath string) (AntigravityProject, bool) {
	if m == nil || len(m.ProjectsByPath) == 0 {
		return AntigravityProject{}, false
	}
	clean := strings.TrimSpace(workspacePath)
	if clean == "" {
		return AntigravityProject{}, false
	}
	dir := filepath.Clean(clean)
	for {
		if proj, ok := m.ProjectsByPath[dir]; ok && !proj.IsSidecar {
			return proj, true
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return AntigravityProject{}, false
}

// ResolveProject resolves unified project metadata for an Antigravity session.
func (m *AntigravityMetadata) ResolveProject(sessionID, workspacePath string) (model.Project, AntigravityConversationMeta) {
	var conv AntigravityConversationMeta
	if m != nil && sessionID != "" {
		conv = m.Conversations[sessionID]
	}

	workspace := strings.TrimSpace(workspacePath)
	if workspace == "" {
		workspace = conv.WorkspacePath
	}

	if workspace != "" && m != nil {
		if matched, ok := m.MatchProjectByPath(workspace); ok {
			if conv.ProjectName == "" || isGenericAntigravityProject(conv.ProjectID, conv.ProjectName) {
				if conv.ProjectID == "" || isGenericAntigravityProject(conv.ProjectID, conv.ProjectName) {
					conv.ProjectID = matched.ID
				}
				conv.ProjectName = matched.Name
			}
			if !matched.IsSidecar {
				cleanWs := filepath.Clean(workspace)
				for _, p := range matched.WorkspacePaths {
					cleanP := filepath.Clean(p)
					if cleanP != "" && cleanWs != cleanP && isPathWithinDir(cleanWs, cleanP) {
						workspace = cleanP
						break
					}
				}
			}
		}
	}

	proj := m.detectProject(workspace)

	if conv.ProjectID != "" && !isGenericAntigravityProject(conv.ProjectID, conv.ProjectName) && conv.ProjectName != "" {
		proj.Name = conv.ProjectName
		var agProj AntigravityProject
		if m != nil {
			agProj = m.ProjectsByID[conv.ProjectID]
		}
		if len(agProj.WorkspacePaths) > 1 || proj.Key == "" || proj.Key == "general" {
			proj.Key = "antigravity:" + conv.ProjectID
		}
	} else {
		if isGenericAntigravityProject(conv.ProjectID, conv.ProjectName) {
			conv.ProjectName = ""
		}
		if proj.Key == "general" && conv.Title != "" {
			proj.Name = "临时会话 · " + conv.Title
		}
	}

	return proj, conv
}

// DecodeFileURIList decodes a JSON array/string or plain URI into a clean filesystem path.
func DecodeFileURIList(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	candidate := trimmed
	if strings.HasPrefix(trimmed, "[") {
		var list []string
		if err := json.Unmarshal([]byte(trimmed), &list); err != nil {
			return ""
		}
		candidate = ""
		for _, item := range list {
			if p := DecodeFileURI(item); p != "" {
				return p
			}
		}
		return ""
	}
	if strings.HasPrefix(trimmed, `"`) {
		var single string
		if json.Unmarshal([]byte(trimmed), &single) == nil {
			candidate = single
		}
	}
	return DecodeFileURI(candidate)
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

// DecodeFileURI converts a file:// URI (including percent-encoded segments) or plain path into a clean path.
func DecodeFileURI(raw string) string {
	candidate := strings.TrimSpace(raw)
	if candidate == "" {
		return ""
	}
	if strings.HasPrefix(strings.ToLower(candidate), "file://") {
		u, err := url.Parse(candidate)
		if err != nil {
			return ""
		}
		p := u.Path
		if unescaped, uErr := url.PathUnescape(p); uErr == nil && unescaped != "" {
			p = unescaped
		}
		if u.Host != "" && !strings.EqualFold(u.Host, "localhost") {
			p = "//" + u.Host + p
		}
		if p == "" {
			return ""
		}
		candidate = p
	}
	if len(candidate) >= 3 && candidate[0] == '/' && isASCIIAlpha(candidate[1]) && candidate[2] == ':' {
		candidate = candidate[1:]
	} else if runtime.GOOS == "windows" && len(candidate) >= 3 && candidate[0] == '/' && isASCIIAlpha(candidate[1]) && candidate[2] == '/' {
		candidate = string(unicode.ToUpper(rune(candidate[1]))) + ":" + candidate[2:]
	}
	return filepath.Clean(candidate)
}

func collapseWhitespace(s string) string {
	fields := strings.Fields(strings.TrimSpace(s))
	return strings.Join(fields, " ")
}

func isPathWithinDir(target, base string) bool {
	rel, err := filepath.Rel(base, target)
	if err != nil {
		return false
	}
	return rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}
