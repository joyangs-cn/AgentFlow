package project

import (
	"bufio"
	"encoding/json"
	"encoding/xml"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"modelreporter/agent-flow/internal/model"
)

const overrideFileName = ".model-reporter.json"

var (
	goModMajorSuffixRe = regexp.MustCompile(`^v[0-9]+$`)
	gradleRootNameRe   = regexp.MustCompile(`rootProject\.name\s*=\s*["']([^"']+)["']`)
)

type overrideConfig struct {
	Key         string `json:"key"`
	ProjectKey  string `json:"project_key"`
	Name        string `json:"name"`
	ProjectName string `json:"project_name"`
	GitRepo     string `json:"git_repo"`
	GitBranch   string `json:"git_branch"`
}

// Cache memoizes project detection results by normalized workspace path.
type Cache struct {
	mu      sync.RWMutex
	homeDir string
	entries map[string]model.Project
}

// NewCache creates a thread-safe project detection cache.
func NewCache() *Cache {
	home, _ := os.UserHomeDir()
	if home != "" {
		home = filepath.Clean(home)
	}
	return &Cache{
		homeDir: home,
		entries: make(map[string]model.Project),
	}
}

// Detect returns cached project metadata for workspacePath, computing it once per normalized path.
func (c *Cache) Detect(workspacePath string) model.Project {
	if c == nil {
		return Detect(workspacePath)
	}
	cleanPath := strings.TrimSpace(workspacePath)
	if cleanPath != "" {
		cleanPath = filepath.Clean(cleanPath)
	}

	c.mu.RLock()
	if proj, ok := c.entries[cleanPath]; ok {
		c.mu.RUnlock()
		return proj
	}
	c.mu.RUnlock()

	proj := detectWithHome(cleanPath, c.homeDir)
	c.mu.Lock()
	if existing, ok := c.entries[cleanPath]; ok {
		c.mu.Unlock()
		return existing
	}
	c.entries[cleanPath] = proj
	c.mu.Unlock()
	return proj
}

// Detect identifies project metadata from workspacePath using priority:
// 1. .model-reporter.json
// 2. git remote / .git/config & .git/HEAD
// 3. directory name
// 4. "general"
func Detect(workspacePath string) model.Project {
	return detectWithHome(workspacePath, "")
}

func detectWithHome(workspacePath, homeDir string) model.Project {
	cleanPath := strings.TrimSpace(workspacePath)
	if cleanPath != "" {
		cleanPath = filepath.Clean(cleanPath)
	}

	proj := model.Project{
		WorkspacePath: cleanPath,
	}

	if cleanPath == "" || cleanPath == "." || isRootPath(cleanPath) {
		proj.Key = "general"
		proj.Name = "general"
		return proj
	}

	// 2. Read git metadata first so .model-reporter.json can selectively override or complement it.
	if gitDir := findGitDir(cleanPath); gitDir != "" {
		proj.GitRepo = parseGitRemote(filepath.Join(gitDir, "config"))
		proj.GitBranch = parseGitBranch(filepath.Join(gitDir, "HEAD"))
	}

	manifestName := detectManifestProjectName(cleanPath, homeDir)

	// 1. Check .model-reporter.json walking up from cleanPath.
	if ov, found := loadOverride(cleanPath); found {
		key := firstNonEmpty(ov.Key, ov.ProjectKey)
		name := firstNonEmpty(ov.Name, ov.ProjectName)
		if ov.GitRepo != "" {
			proj.GitRepo = normalizeGitURL(ov.GitRepo)
		}
		if ov.GitBranch != "" {
			proj.GitBranch = ov.GitBranch
		}
		proj.Name = firstNonEmpty(name, repoBaseName(proj.GitRepo), manifestName, dirBaseName(cleanPath), "general")
		proj.Key = firstNonEmpty(key, proj.GitRepo, proj.Name, "general")
		return proj
	}

	if proj.GitRepo != "" {
		proj.Key = proj.GitRepo
		proj.Name = firstNonEmpty(repoBaseName(proj.GitRepo), manifestName, dirBaseName(cleanPath), "general")
		return proj
	}

	// 3. Project manifest fallback (package.json, go.mod, pyproject.toml, Cargo.toml, pom.xml, settings.gradle).
	if manifestName != "" {
		proj.Key = manifestName
		proj.Name = manifestName
		return proj
	}

	// 4. Directory name fallback.
	if base := dirBaseName(cleanPath); base != "" {
		proj.Key = base
		proj.Name = base
		return proj
	}

	// 5. General fallback.
	proj.Key = "general"
	proj.Name = "general"
	return proj
}

func loadOverride(startDir string) (overrideConfig, bool) {
	dir := startDir
	for {
		candidate := filepath.Join(dir, overrideFileName)
		if data, err := os.ReadFile(candidate); err == nil {
			var ov overrideConfig
			if json.Unmarshal(data, &ov) == nil {
				return ov, true
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return overrideConfig{}, false
}

func findGitDir(startDir string) string {
	dir := startDir
	for {
		dotGit := filepath.Join(dir, ".git")
		info, err := os.Stat(dotGit)
		if err == nil {
			if info.IsDir() {
				return dotGit
			}
			// Handle git worktree / submodule file: "gitdir: <path>"
			if data, readErr := os.ReadFile(dotGit); readErr == nil {
				line := strings.TrimSpace(string(data))
				if strings.HasPrefix(line, "gitdir:") {
					target := strings.TrimSpace(strings.TrimPrefix(line, "gitdir:"))
					if !filepath.IsAbs(target) {
						target = filepath.Join(dir, target)
					}
					return filepath.Clean(target)
				}
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return ""
}

func parseGitRemote(configPath string) string {
	f, err := os.Open(configPath)
	if err != nil {
		return ""
	}
	defer f.Close()

	scanner := bufio.NewScanner(f)
	var currentSection string
	var originURL string
	var fallbackURL string

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			currentSection = strings.TrimSpace(line[1 : len(line)-1])
			continue
		}
		if !strings.HasPrefix(currentSection, "remote ") {
			continue
		}
		parts := strings.SplitN(line, "=", 2)
		if len(parts) != 2 {
			continue
		}
		if strings.TrimSpace(parts[0]) != "url" {
			continue
		}
		rawURL := strings.TrimSpace(parts[1])
		if currentSection == `remote "origin"` {
			originURL = rawURL
			break
		}
		if fallbackURL == "" {
			fallbackURL = rawURL
		}
	}

	if originURL != "" {
		return normalizeGitURL(originURL)
	}
	if fallbackURL != "" {
		return normalizeGitURL(fallbackURL)
	}
	return ""
}

func parseGitBranch(headPath string) string {
	data, err := os.ReadFile(headPath)
	if err != nil {
		return ""
	}
	content := strings.TrimSpace(string(data))
	const refPrefix = "ref:"
	if strings.HasPrefix(content, refPrefix) {
		ref := strings.TrimSpace(strings.TrimPrefix(content, refPrefix))
		ref = strings.TrimPrefix(ref, "refs/heads/")
		return ref
	}
	if len(content) > 12 {
		return content[:12]
	}
	return content
}

func normalizeGitURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	// SCP-like syntax: git@github.com:org/repo.git
	if !strings.Contains(raw, "://") && strings.Contains(raw, ":") {
		atSplit := strings.SplitN(raw, "@", 2)
		hostPath := raw
		if len(atSplit) == 2 {
			hostPath = atSplit[1]
		}
		colonSplit := strings.SplitN(hostPath, ":", 2)
		if len(colonSplit) == 2 && colonSplit[0] != "" && !strings.Contains(colonSplit[0], "/") && !strings.Contains(colonSplit[0], `\`) {
			pathPart := strings.TrimSuffix(strings.TrimPrefix(colonSplit[1], "/"), ".git")
			return colonSplit[0] + "/" + pathPart
		}
	}

	if u, err := url.Parse(raw); err == nil && u.Host != "" {
		host := u.Host
		pathPart := strings.TrimSuffix(strings.TrimPrefix(u.Path, "/"), ".git")
		if pathPart != "" {
			return host + "/" + pathPart
		}
		return host
	}

	return strings.TrimSuffix(raw, ".git")
}

func repoBaseName(gitRepo string) string {
	if gitRepo == "" {
		return ""
	}
	idx := strings.LastIndex(gitRepo, "/")
	if idx >= 0 && idx+1 < len(gitRepo) {
		return gitRepo[idx+1:]
	}
	return gitRepo
}

func dirBaseName(cleanPath string) string {
	base := filepath.Base(cleanPath)
	if base == "" || base == "." || base == string(filepath.Separator) {
		return ""
	}
	return base
}

func isRootPath(p string) bool {
	return p == string(filepath.Separator) || (len(p) == 3 && p[1] == ':' && (p[2] == '\\' || p[2] == '/'))
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func detectManifestProjectName(startDir, homeOverride string) string {
	homeDir := strings.TrimSpace(homeOverride)
	if homeDir == "" {
		homeDir, _ = os.UserHomeDir()
	}
	if homeDir != "" {
		homeDir = filepath.Clean(homeDir)
	}
	dir := filepath.Clean(startDir)

	for depth := 0; depth < 4; depth++ {
		if dir == "" || dir == "." || isRootPath(dir) || (homeDir != "" && dir == homeDir) {
			break
		}
		if name := readManifestNameInDir(dir); name != "" {
			return name
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return ""
}

func readManifestNameInDir(dir string) string {
	if name := parsePackageJSONName(filepath.Join(dir, "package.json")); name != "" {
		return name
	}
	if name := parseGoModName(filepath.Join(dir, "go.mod")); name != "" {
		return name
	}
	if name := parseTomlSectionName(filepath.Join(dir, "pyproject.toml"), "project", "tool.poetry"); name != "" {
		return name
	}
	if name := parseTomlSectionName(filepath.Join(dir, "Cargo.toml"), "package"); name != "" {
		return name
	}
	if name := parsePomXMLName(filepath.Join(dir, "pom.xml")); name != "" {
		return name
	}
	if name := parseSettingsGradleName(filepath.Join(dir, "settings.gradle.kts")); name != "" {
		return name
	}
	if name := parseSettingsGradleName(filepath.Join(dir, "settings.gradle")); name != "" {
		return name
	}
	return ""
}

func parsePackageJSONName(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	var pkg struct {
		Name string `json:"name"`
	}
	if json.Unmarshal(data, &pkg) != nil {
		return ""
	}
	name := strings.TrimSpace(pkg.Name)
	if name == "" {
		return ""
	}
	if strings.HasPrefix(name, "@") {
		if idx := strings.Index(name, "/"); idx >= 0 && idx+1 < len(name) {
			name = strings.TrimSpace(name[idx+1:])
		}
	}
	return name
}

func parseGoModName(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	for _, rawLine := range strings.Split(string(data), "\n") {
		line := strings.TrimSpace(rawLine)
		if strings.HasPrefix(line, "//") {
			continue
		}
		if strings.HasPrefix(line, "module ") || strings.HasPrefix(line, "module\t") {
			mod := strings.TrimSpace(strings.TrimPrefix(line, "module"))
			if idx := strings.Index(mod, "//"); idx >= 0 {
				mod = strings.TrimSpace(mod[:idx])
			}
			mod = strings.Trim(mod, `"'`)
			if mod == "" {
				return ""
			}
			parts := strings.Split(mod, "/")
			last := strings.TrimSpace(parts[len(parts)-1])
			if goModMajorSuffixRe.MatchString(last) && len(parts) >= 2 {
				last = strings.TrimSpace(parts[len(parts)-2])
			}
			return last
		}
	}
	return ""
}

func parseTomlSectionName(path string, targetSections ...string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	allowed := make(map[string]bool, len(targetSections))
	for _, s := range targetSections {
		allowed[s] = true
	}

	var currentSection string
	for _, rawLine := range strings.Split(string(data), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			currentSection = strings.TrimSpace(line[1 : len(line)-1])
			continue
		}
		if !allowed[currentSection] {
			continue
		}
		parts := strings.SplitN(line, "=", 2)
		if len(parts) != 2 {
			continue
		}
		if strings.TrimSpace(parts[0]) != "name" {
			continue
		}
		val := strings.TrimSpace(parts[1])
		if idx := strings.Index(val, " #"); idx >= 0 {
			val = strings.TrimSpace(val[:idx])
		}
		val = strings.Trim(val, `"'`)
		if val != "" {
			return val
		}
	}
	return ""
}

func parsePomXMLName(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	var doc struct {
		Name       string `xml:"name"`
		ArtifactID string `xml:"artifactId"`
	}
	if xml.Unmarshal(data, &doc) != nil {
		return ""
	}
	name := strings.TrimSpace(doc.Name)
	if name != "" && !strings.Contains(name, "${") {
		return name
	}
	art := strings.TrimSpace(doc.ArtifactID)
	if art != "" && !strings.Contains(art, "${") {
		return art
	}
	return ""
}

func parseSettingsGradleName(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	m := gradleRootNameRe.FindStringSubmatch(string(data))
	if len(m) == 2 {
		return strings.TrimSpace(m[1])
	}
	return ""
}
