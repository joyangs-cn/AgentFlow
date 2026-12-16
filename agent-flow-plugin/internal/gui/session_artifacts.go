package gui

import (
	"context"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/i18n"
	"modelreporter/agent-flow/internal/policy"
	"modelreporter/agent-flow/internal/remote"
	syncer "modelreporter/agent-flow/internal/sync"
)

// LocalArtifactCandidate describes a locally discovered deliverable or touched file
// that can be uploaded alongside a shared session.
type LocalArtifactCandidate struct {
	Path        string `json:"path"`
	Name        string `json:"name"`
	RelPath     string `json:"rel_path"`
	Size        int64  `json:"size"`
	MimeType    string `json:"mime_type"`
	Source      string `json:"source"`       // "session_artifact" | "touched_file"
	SourceLabel string `json:"source_label"` // "会话产物" | "变更文件"
	ModTime     string `json:"mod_time"`
	TooLarge    bool   `json:"too_large"`
	modTimeUnix int64
}

type discoverSessionArtifactsOptions struct {
	HomeDir       string
	UserHome      string
	Config        config.Config
	Now           func() time.Time
	SessionIDs    []string
	WorkspacePath string
	FilesTouched  []string
	RemoteClient  *remote.Client
}

type discoveredArtifactsResult struct {
	WorkspacePath string                   `json:"workspace_path"`
	Items         []LocalArtifactCandidate `json:"items"`
}

var artifactExtMimeMap = map[string]string{
	".md":         "text/markdown",
	".markdown":   "text/markdown",
	".mdx":        "text/markdown",
	".txt":        "text/plain",
	".log":        "text/plain",
	".rst":        "text/plain",
	".tex":        "text/plain",
	".sql":        "text/plain",
	".sh":         "text/plain",
	".zsh":        "text/plain",
	".bash":       "text/plain",
	".ps1":        "text/plain",
	".bat":        "text/plain",
	".go":         "text/plain",
	".py":         "text/plain",
	".rs":         "text/plain",
	".java":       "text/plain",
	".kt":         "text/plain",
	".swift":      "text/plain",
	".c":          "text/plain",
	".cpp":        "text/plain",
	".cc":         "text/plain",
	".h":          "text/plain",
	".hpp":        "text/plain",
	".cs":         "text/plain",
	".php":        "text/plain",
	".rb":         "text/plain",
	".scala":      "text/plain",
	".ts":         "text/plain",
	".tsx":        "text/plain",
	".jsx":        "text/plain",
	".vue":        "text/plain",
	".svelte":     "text/plain",
	".proto":      "text/plain",
	".graphql":    "text/plain",
	".gql":        "text/plain",
	".diff":       "text/plain",
	".patch":      "text/plain",
	".toml":       "text/plain",
	".ini":        "text/plain",
	".conf":       "text/plain",
	".env":        "text/plain",
	".csv":        "text/csv",
	".tsv":        "text/tab-separated-values",
	".json":       "application/json",
	".jsonc":      "application/json",
	".yaml":       "application/yaml",
	".yml":        "application/yaml",
	".xml":        "application/xml",
	".html":       "text/html",
	".htm":        "text/html",
	".css":        "text/css",
	".scss":       "text/css",
	".less":       "text/css",
	".js":         "text/javascript",
	".mjs":        "text/javascript",
	".cjs":        "text/javascript",
	".svg":        "image/svg+xml",
	".png":        "image/png",
	".jpg":        "image/jpeg",
	".jpeg":       "image/jpeg",
	".webp":       "image/webp",
	".gif":        "image/gif",
	".pdf":        "application/pdf",
	".zip":        "application/zip",
	".gz":         "application/gzip",
	".tar":        "application/x-tar",
	".docx":       "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".xlsx":       "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".pptx":       "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	".dockerfile": "text/plain",
}

func detectArtifactMimeType(filePath string) string {
	ext := strings.ToLower(filepath.Ext(filePath))
	if m, ok := artifactExtMimeMap[ext]; ok {
		return m
	}
	if ext != "" {
		if m := mime.TypeByExtension(ext); m != "" {
			if semi := strings.IndexByte(m, ';'); semi >= 0 {
				m = strings.TrimSpace(m[:semi])
			}
			if m != "" {
				return m
			}
		}
	}
	f, err := os.Open(filePath)
	if err == nil {
		defer f.Close()
		var buf [512]byte
		n, readErr := f.Read(buf[:])
		if n > 0 && (readErr == nil || readErr.Error() == "EOF") {
			detected := http.DetectContentType(buf[:n])
			if semi := strings.IndexByte(detected, ';'); semi >= 0 {
				detected = strings.TrimSpace(detected[:semi])
			}
			if detected != "" {
				return detected
			}
		}
	}
	return "application/octet-stream"
}

func isValidSessionDirID(sid string) bool {
	s := strings.TrimSpace(sid)
	if s == "" || s == "." || s == ".." {
		return false
	}
	return !strings.ContainsAny(s, "/\\") && !strings.Contains(s, "..")
}

func shouldSkipBrainArtifactName(name string) bool {
	if name == "" || strings.HasPrefix(name, ".") {
		return true
	}
	lower := strings.ToLower(name)
	if strings.HasSuffix(lower, ".metadata.json") || strings.HasSuffix(lower, ".resolved") || strings.Contains(lower, ".resolved.") {
		return true
	}
	return false
}

func hasNoisePathSegment(raw string) bool {
	norm := strings.ToLower(filepath.ToSlash(strings.TrimSpace(raw)))
	if norm == "" {
		return true
	}
	for _, seg := range strings.Split(norm, "/") {
		switch seg {
		case ".git", "node_modules", ".system_generated":
			return true
		}
	}
	return false
}

func appendUniqueOrdered(dst []string, seen map[string]bool, val string) []string {
	clean := strings.TrimSpace(val)
	if clean == "" {
		return dst
	}
	if !seen[clean] {
		seen[clean] = true
		dst = append(dst, clean)
	}
	return dst
}

func resolveAntigravityBrainRoots(homeDir, userHome string) []string {
	seen := make(map[string]bool)
	var roots []string
	addRoot := func(dir string) {
		c := filepath.Clean(strings.TrimSpace(dir))
		if c == "" || c == "." {
			return
		}
		if info, err := os.Stat(c); err == nil && info.IsDir() {
			roots = appendUniqueOrdered(roots, seen, c)
		}
	}

	if pol, err := policy.LoadFrom(homeDir); err == nil {
		if ov, ok := pol.AgentOverrides["antigravity"]; ok {
			if custom := strings.TrimSpace(ov.ConfigPath); custom != "" {
				cleanCustom := filepath.Clean(custom)
				if strings.HasSuffix(strings.ToLower(cleanCustom), ".json") {
					cleanCustom = filepath.Dir(cleanCustom)
				}
				if strings.EqualFold(filepath.Base(cleanCustom), "config") {
					cleanCustom = filepath.Dir(cleanCustom)
				}
				if strings.EqualFold(filepath.Base(cleanCustom), "brain") {
					addRoot(cleanCustom)
				} else {
					addRoot(filepath.Join(cleanCustom, "brain"))
					addRoot(filepath.Join(cleanCustom, "antigravity", "brain"))
					addRoot(filepath.Join(cleanCustom, "antigravity-cli", "brain"))
					addRoot(filepath.Join(cleanCustom, "antigravity-ide", "brain"))
					addRoot(cleanCustom)
				}
			}
		}
	}
	if strings.TrimSpace(userHome) != "" {
		addRoot(filepath.Join(userHome, ".gemini", "antigravity", "brain"))
		addRoot(filepath.Join(userHome, ".gemini", "antigravity-cli", "brain"))
		addRoot(filepath.Join(userHome, ".gemini", "antigravity-ide", "brain"))
	}
	return roots
}

func discoverSessionLocalArtifacts(ctx context.Context, opts discoverSessionArtifactsOptions) discoveredArtifactsResult {
	sessionSet := make(map[string]bool)
	var sessionIDs []string
	sessionSeen := make(map[string]bool)
	for _, sid := range opts.SessionIDs {
		clean := strings.TrimSpace(sid)
		if clean == "" {
			continue
		}
		sessionSet[clean] = true
		sessionIDs = appendUniqueOrdered(sessionIDs, sessionSeen, clean)
	}

	wsSeen := make(map[string]bool)
	var workspacePaths []string
	if ws := strings.TrimSpace(opts.WorkspacePath); ws != "" {
		workspacePaths = appendUniqueOrdered(workspacePaths, wsSeen, filepath.Clean(ws))
	}

	touchedSeen := make(map[string]bool)
	var touchedPaths []string
	for _, f := range opts.FilesTouched {
		touchedPaths = appendUniqueOrdered(touchedPaths, touchedSeen, f)
	}

	var transcriptDirs []string
	transcriptDirSeen := make(map[string]bool)

	if len(sessionSet) > 0 {
		scanRes, err := syncer.ScanLocalSessions(syncer.ScanOptions{
			HomeDir:  opts.HomeDir,
			UserHome: opts.UserHome,
			Config:   opts.Config,
			Days:     3650,
			Now:      opts.Now,
		})
		if err == nil {
			for _, item := range scanRes.Sessions {
				if !sessionSet[item.SessionID] {
					continue
				}
				if ws := strings.TrimSpace(item.WorkspacePath); ws != "" {
					workspacePaths = appendUniqueOrdered(workspacePaths, wsSeen, filepath.Clean(ws))
				}
				for _, f := range item.FilesTouched {
					touchedPaths = appendUniqueOrdered(touchedPaths, touchedSeen, f)
				}
				tp := strings.TrimSpace(item.TranscriptPath)
				if tp != "" {
					slashTP := filepath.ToSlash(tp)
					if strings.HasSuffix(slashTP, "/.system_generated/logs/transcript.jsonl") {
						convDir := filepath.Dir(filepath.Dir(filepath.Dir(tp)))
						transcriptDirs = appendUniqueOrdered(transcriptDirs, transcriptDirSeen, convDir)
					}
				}
			}
		}
	}

	if len(touchedPaths) == 0 && len(workspacePaths) == 0 && opts.RemoteClient != nil && len(sessionIDs) > 0 {
		shortCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		det, err := opts.RemoteClient.GetSessionDetail(shortCtx, sessionIDs[0], 1)
		cancel()
		if err == nil && det != nil {
			if ws := strings.TrimSpace(det.Session.WorkspacePath); ws != "" {
				workspacePaths = appendUniqueOrdered(workspacePaths, wsSeen, filepath.Clean(ws))
			}
			for _, ft := range det.FilesTouched {
				touchedPaths = appendUniqueOrdered(touchedPaths, touchedSeen, ft.Path)
			}
		}
	}

	byPath := make(map[string]LocalArtifactCandidate)
	addCandidate := func(cand LocalArtifactCandidate) {
		if existing, exists := byPath[cand.Path]; exists {
			if existing.Source == "session_artifact" || cand.Source != "session_artifact" {
				return
			}
		}
		byPath[cand.Path] = cand
	}

	// Source 1: Antigravity brain artifacts for each session ID and matched transcript dir.
	brainRoots := resolveAntigravityBrainRoots(opts.HomeDir, opts.UserHome)
	convDirSeen := make(map[string]bool)
	var convDirs []string
	for _, d := range transcriptDirs {
		if info, err := os.Stat(d); err == nil && info.IsDir() {
			convDirs = appendUniqueOrdered(convDirs, convDirSeen, filepath.Clean(d))
		}
	}
	for _, sid := range sessionIDs {
		if !isValidSessionDirID(sid) {
			continue
		}
		for _, root := range brainRoots {
			candDir := filepath.Join(root, sid)
			if info, err := os.Stat(candDir); err == nil && info.IsDir() {
				convDirs = appendUniqueOrdered(convDirs, convDirSeen, filepath.Clean(candDir))
			}
		}
	}

	const maxWalkDepth = 3
	for _, convDir := range convDirs {
		_ = filepath.WalkDir(convDir, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return nil
			}
			if p == convDir {
				return nil
			}
			rel, err := filepath.Rel(convDir, p)
			if err != nil {
				return nil
			}
			relSlash := filepath.ToSlash(rel)
			depth := strings.Count(relSlash, "/") + 1
			name := d.Name()

			if d.IsDir() {
				if name == ".system_generated" || strings.HasPrefix(name, ".") || depth >= maxWalkDepth {
					return filepath.SkipDir
				}
				return nil
			}
			if depth > maxWalkDepth || !d.Type().IsRegular() || shouldSkipBrainArtifactName(name) {
				return nil
			}
			info, err := d.Info()
			if err != nil || info.Size() <= 0 {
				return nil
			}
			cleanPath := filepath.Clean(p)
			addCandidate(LocalArtifactCandidate{
				Path:        cleanPath,
				Name:        name,
				RelPath:     relSlash,
				Size:        info.Size(),
				MimeType:    detectArtifactMimeType(cleanPath),
				Source:      "session_artifact",
				SourceLabel: i18n.Pick("会话产物", "Session Artifact"),
				ModTime:     info.ModTime().UTC().Format(time.RFC3339),
				TooLarge:    info.Size() > maxLocalArtifactBytes,
				modTimeUnix: info.ModTime().UnixNano(),
			})
			return nil
		})
	}

	// Source 2: Session files_touched resolved against workspace_path.
	for _, rawTouched := range touchedPaths {
		trimmed := strings.TrimSpace(rawTouched)
		if trimmed == "" || hasNoisePathSegment(trimmed) {
			continue
		}
		var resolved string
		var matchedWS string
		var info os.FileInfo
		if filepath.IsAbs(trimmed) {
			clean := filepath.Clean(trimmed)
			if st, err := os.Stat(clean); err == nil && st.Mode().IsRegular() && st.Size() > 0 {
				resolved = clean
				info = st
			}
		} else {
			for _, ws := range workspacePaths {
				cand := filepath.Clean(filepath.Join(ws, trimmed))
				if st, err := os.Stat(cand); err == nil && st.Mode().IsRegular() && st.Size() > 0 {
					resolved = cand
					matchedWS = ws
					info = st
					break
				}
			}
		}
		if resolved == "" || info == nil {
			continue
		}
		relPath := filepath.Base(resolved)
		if matchedWS != "" {
			if r, err := filepath.Rel(matchedWS, resolved); err == nil && !strings.HasPrefix(r, "..") {
				relPath = filepath.ToSlash(r)
			}
		} else {
			for _, ws := range workspacePaths {
				if r, err := filepath.Rel(ws, resolved); err == nil && !strings.HasPrefix(r, "..") {
					relPath = filepath.ToSlash(r)
					break
				}
			}
		}
		addCandidate(LocalArtifactCandidate{
			Path:        resolved,
			Name:        filepath.Base(resolved),
			RelPath:     relPath,
			Size:        info.Size(),
			MimeType:    detectArtifactMimeType(resolved),
			Source:      "touched_file",
			SourceLabel: i18n.Pick("变更文件", "Modified File"),
			ModTime:     info.ModTime().UTC().Format(time.RFC3339),
			TooLarge:    info.Size() > maxLocalArtifactBytes,
			modTimeUnix: info.ModTime().UnixNano(),
		})
	}

	items := make([]LocalArtifactCandidate, 0, len(byPath))
	for _, item := range byPath {
		items = append(items, item)
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].Source != items[j].Source {
			return items[i].Source == "session_artifact"
		}
		if items[i].modTimeUnix != items[j].modTimeUnix {
			return items[i].modTimeUnix > items[j].modTimeUnix
		}
		return items[i].Path < items[j].Path
	})
	if len(items) > 100 {
		items = items[:100]
	}

	primaryWS := ""
	if len(workspacePaths) > 0 {
		primaryWS = workspacePaths[0]
	}
	return discoveredArtifactsResult{
		WorkspacePath: primaryWS,
		Items:         items,
	}
}
