package parser

import (
	"bufio"
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"

	"modelreporter/agent-reporter/internal/model"
	"modelreporter/agent-reporter/internal/project"
)

var workbuddyPlaygroundDirRe = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$`)

// WorkBuddySpace describes a named workspace/space in ~/.workbuddy/workbuddy.db.
type WorkBuddySpace struct {
	ID         string
	Name       string
	FolderPath string
}

// WorkBuddySessionMeta describes session metadata from ~/.workbuddy/workbuddy.db.
type WorkBuddySessionMeta struct {
	SessionID    string
	CWD          string
	Title        string
	Model        string
	IsPlayground bool
	SpaceID      string
}

// WorkBuddyMetadata holds loaded WorkBuddy display names, spaces, and session metadata.
type WorkBuddyMetadata struct {
	DisplayNamesByPath map[string]string
	SpacesByID         map[string]WorkBuddySpace
	SpacesByPath       map[string]WorkBuddySpace
	Sessions           map[string]WorkBuddySessionMeta
}

func newWorkBuddyMetadata() *WorkBuddyMetadata {
	return &WorkBuddyMetadata{
		DisplayNamesByPath: make(map[string]string),
		SpacesByID:         make(map[string]WorkBuddySpace),
		SpacesByPath:       make(map[string]WorkBuddySpace),
		Sessions:           make(map[string]WorkBuddySessionMeta),
	}
}

type workbuddyDisplayNamesFile struct {
	Workspaces map[string]struct {
		ID          string `json:"id"`
		Path        string `json:"path"`
		DisplayName string `json:"displayName"`
	} `json:"workspaces"`
}

// LoadWorkBuddyDisplayNames reads ~/.workbuddy/workspace-display-names.json using pure Go (fast for live hooks).
func LoadWorkBuddyDisplayNames(userHome string) *WorkBuddyMetadata {
	meta := newWorkBuddyMetadata()
	home := strings.TrimSpace(userHome)
	if home == "" {
		return meta
	}

	raw, err := os.ReadFile(filepath.Join(home, ".workbuddy", "workspace-display-names.json"))
	if err != nil {
		return meta
	}

	var doc workbuddyDisplayNamesFile
	if json.Unmarshal(StripBOM(raw), &doc) != nil {
		return meta
	}

	for key, entry := range doc.Workspaces {
		p := strings.TrimSpace(entry.Path)
		if p == "" {
			p = strings.TrimSpace(key)
		}
		name := strings.TrimSpace(entry.DisplayName)
		if p == "" || name == "" {
			continue
		}
		meta.DisplayNamesByPath[filepath.Clean(p)] = name
	}
	return meta
}

// LoadWorkBuddyMetadata loads ~/.workbuddy/workspace-display-names.json and ~/.workbuddy/workbuddy.db.
func LoadWorkBuddyMetadata(userHome string) *WorkBuddyMetadata {
	meta := LoadWorkBuddyDisplayNames(userHome)
	home := strings.TrimSpace(userHome)
	if home == "" {
		return meta
	}

	dbPath := filepath.Join(home, ".workbuddy", "workbuddy.db")
	if _, err := os.Stat(dbPath); err != nil {
		return meta
	}

	sqliteBin, err := exec.LookPath("sqlite3")
	if err != nil {
		return meta
	}

	loadWorkBuddySpaces(sqliteBin, dbPath, meta)
	loadWorkBuddySessions(sqliteBin, dbPath, meta)
	return meta
}

type wbSpaceJSONRow struct {
	ID                string `json:"id"`
	Name              string `json:"name"`
	PrimaryFolderPath string `json:"primary_folder_path"`
	CreateFolderPath  string `json:"create_folder_path"`
}

type wbSessionJSONRow struct {
	ID           string `json:"id"`
	CWD          string `json:"cwd"`
	Title        string `json:"title"`
	CustomTitle  string `json:"custom_title"`
	Model        string `json:"model"`
	IsPlayground int    `json:"is_playground"`
	SpaceID      string `json:"space_id"`
}

func loadWorkBuddySpaces(sqliteBin, dbPath string, meta *WorkBuddyMetadata) {
	jsonQuery := `SELECT ifnull(id,'') AS id, ifnull(name,'') AS name, ifnull(primary_folder_path,'') AS primary_folder_path, ifnull(create_folder_path,'') AS create_folder_path FROM spaces`
	if out, err := runSQLiteQuery(sqliteBin, dbPath, jsonQuery, true); err == nil {
		trimmed := bytes.TrimSpace(out)
		if len(trimmed) == 0 {
			return
		}
		var rows []wbSpaceJSONRow
		if json.Unmarshal(trimmed, &rows) == nil {
			for _, r := range rows {
				mergeWorkBuddySpace(meta, r)
			}
			return
		}
	}

	tsvQuery := `SELECT replace(replace(replace(ifnull(id,''), char(9), ' '), char(10), ' '), char(13), ' '), replace(replace(replace(ifnull(name,''), char(9), ' '), char(10), ' '), char(13), ' '), replace(replace(replace(ifnull(primary_folder_path,''), char(9), ' '), char(10), ' '), char(13), ' '), replace(replace(replace(ifnull(create_folder_path,''), char(9), ' '), char(10), ' '), char(13), ' ') FROM spaces`
	out, err := runSQLiteQuery(sqliteBin, dbPath, tsvQuery, false)
	if err != nil {
		return
	}
	scanner := bufio.NewScanner(bytes.NewReader(out))
	for scanner.Scan() {
		parts := strings.SplitN(scanner.Text(), "\t", 4)
		if len(parts) < 4 {
			continue
		}
		mergeWorkBuddySpace(meta, wbSpaceJSONRow{
			ID:                parts[0],
			Name:              parts[1],
			PrimaryFolderPath: parts[2],
			CreateFolderPath:  parts[3],
		})
	}
}

func mergeWorkBuddySpace(meta *WorkBuddyMetadata, r wbSpaceJSONRow) {
	id := strings.TrimSpace(r.ID)
	name := strings.TrimSpace(r.Name)
	folder := strings.TrimSpace(r.PrimaryFolderPath)
	if folder == "" {
		folder = strings.TrimSpace(r.CreateFolderPath)
	}
	if folder != "" {
		folder = filepath.Clean(folder)
	}
	if id == "" && folder == "" {
		return
	}
	sp := WorkBuddySpace{
		ID:         id,
		Name:       name,
		FolderPath: folder,
	}
	if id != "" {
		meta.SpacesByID[id] = sp
	}
	if folder != "" {
		meta.SpacesByPath[folder] = sp
	}
}

func loadWorkBuddySessions(sqliteBin, dbPath string, meta *WorkBuddyMetadata) {
	jsonQuery := `SELECT ifnull(id,'') AS id, ifnull(cwd,'') AS cwd, ifnull(title,'') AS title, ifnull(custom_title,'') AS custom_title, ifnull(model,'') AS model, ifnull(is_playground,0) AS is_playground, ifnull(space_id,'') AS space_id FROM sessions`
	if out, err := runSQLiteQuery(sqliteBin, dbPath, jsonQuery, true); err == nil {
		trimmed := bytes.TrimSpace(out)
		if len(trimmed) == 0 {
			return
		}
		var rows []wbSessionJSONRow
		if json.Unmarshal(trimmed, &rows) == nil {
			for _, r := range rows {
				mergeWorkBuddySession(meta, r)
			}
			return
		}
	}

	tsvQuery := `SELECT replace(replace(replace(ifnull(id,''), char(9), ' '), char(10), ' '), char(13), ' '), replace(replace(replace(ifnull(cwd,''), char(9), ' '), char(10), ' '), char(13), ' '), replace(replace(replace(ifnull(title,''), char(9), ' '), char(10), ' '), char(13), ' '), replace(replace(replace(ifnull(custom_title,''), char(9), ' '), char(10), ' '), char(13), ' '), replace(replace(replace(ifnull(model,''), char(9), ' '), char(10), ' '), char(13), ' '), ifnull(is_playground,0), replace(replace(replace(ifnull(space_id,''), char(9), ' '), char(10), ' '), char(13), ' ') FROM sessions`
	out, err := runSQLiteQuery(sqliteBin, dbPath, tsvQuery, false)
	if err != nil {
		return
	}
	scanner := bufio.NewScanner(bytes.NewReader(out))
	for scanner.Scan() {
		parts := strings.SplitN(scanner.Text(), "\t", 7)
		if len(parts) < 7 {
			continue
		}
		isPlay := 0
		if strings.TrimSpace(parts[5]) == "1" {
			isPlay = 1
		}
		mergeWorkBuddySession(meta, wbSessionJSONRow{
			ID:           parts[0],
			CWD:          parts[1],
			Title:        parts[2],
			CustomTitle:  parts[3],
			Model:        parts[4],
			IsPlayground: isPlay,
			SpaceID:      parts[6],
		})
	}
}

func mergeWorkBuddySession(meta *WorkBuddyMetadata, r wbSessionJSONRow) {
	sid := strings.TrimSpace(r.ID)
	if sid == "" {
		return
	}
	title := collapseWhitespace(r.CustomTitle)
	if title == "" {
		title = collapseWhitespace(r.Title)
	}
	cwd := strings.TrimSpace(r.CWD)
	if cwd != "" {
		cwd = filepath.Clean(cwd)
	}
	meta.Sessions[sid] = WorkBuddySessionMeta{
		SessionID:    sid,
		CWD:          cwd,
		Title:        title,
		Model:        strings.TrimSpace(r.Model),
		IsPlayground: r.IsPlayground != 0,
		SpaceID:      strings.TrimSpace(r.SpaceID),
	}
}

// ResolveProject resolves unified project metadata for a WorkBuddy session, distinguishing
// temporary playground directories from named spaces and git repositories.
func (m *WorkBuddyMetadata) ResolveProject(sessionID, cwd, aiTitle string) (model.Project, WorkBuddySessionMeta) {
	var sessMeta WorkBuddySessionMeta
	if m != nil && sessionID != "" {
		sessMeta = m.Sessions[sessionID]
	}

	workspace := strings.TrimSpace(cwd)
	if workspace == "" {
		workspace = sessMeta.CWD
	}
	if workspace != "" {
		workspace = filepath.Clean(workspace)
	}

	title := strings.TrimSpace(sessMeta.Title)
	if title == "" {
		title = collapseWhitespace(aiTitle)
	}
	sessMeta.Title = title

	if sessMeta.IsPlayground || isWorkBuddyPlaygroundDir(workspace) {
		tempName := "general"
		if title != "" {
			tempName = "临时会话 · " + title
		}
		return model.Project{
			Key:           "general",
			Name:          tempName,
			WorkspacePath: workspace,
		}, sessMeta
	}

	proj := project.Detect(workspace)
	if m != nil && proj.Key != "general" {
		if sessMeta.SpaceID != "" {
			if sp, ok := m.SpacesByID[sessMeta.SpaceID]; ok && strings.TrimSpace(sp.Name) != "" {
				proj.Name = strings.TrimSpace(sp.Name)
			}
		}
		if workspace != "" {
			if sp, ok := m.SpacesByPath[workspace]; ok && strings.TrimSpace(sp.Name) != "" {
				proj.Name = strings.TrimSpace(sp.Name)
			} else if dn, ok := m.DisplayNamesByPath[workspace]; ok && strings.TrimSpace(dn) != "" {
				proj.Name = strings.TrimSpace(dn)
			}
		}
	} else if proj.Key == "general" && title != "" {
		proj.Name = "临时会话 · " + title
	}

	return proj, sessMeta
}

func isWorkBuddyPlaygroundDir(workspacePath string) bool {
	clean := strings.TrimSpace(workspacePath)
	if clean == "" {
		return false
	}
	clean = filepath.Clean(clean)
	base := filepath.Base(clean)
	if !workbuddyPlaygroundDirRe.MatchString(base) {
		return false
	}
	parentBase := filepath.Base(filepath.Dir(clean))
	return strings.EqualFold(parentBase, "WorkBuddy")
}
