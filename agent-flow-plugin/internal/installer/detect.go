package installer

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"modelreporter/agent-flow/internal/i18n"
)

// TargetOverride configures discovered or user-specified paths for a single agent target.
type TargetOverride struct {
	AppPath    string `json:"app_path,omitempty"`
	ConfigPath string `json:"config_path,omitempty"`
	IsCustom   bool   `json:"is_custom,omitempty"`
}

type targetResolution struct {
	AppPath          string
	ConfigPath       string
	ConfigPaths      []string
	EnvConfigured    bool
	Variant          string
	Detected         bool
	IsCustom         bool
	CustomAppPath    string
	CustomConfigPath string
}

type deepScanMatch struct {
	AppPath    string
	ConfigPath string
}

var deepScanSkipDirs = map[string]bool{
	"windows":                   true,
	"$recycle.bin":              true,
	"system volume information": true,
	"winsxs":                    true,
	"node_modules":              true,
	".git":                      true,
	".cache":                    true,
	"__pycache__":               true,
	"pkg":                       true,
	"tmp":                       true,
	"temp":                      true,
	"cache":                     true,
	"caches":                    true,
	"crashpad":                  true,
	"logs":                      true,
	"library":                   true,
	"system":                    true,
	"proc":                      true,
	"sys":                       true,
	"dev":                       true,
	"run":                       true,
	"snap":                      true,
}

func lookupEnv(opts Options, keys ...string) string {
	for _, key := range keys {
		if opts.Env != nil {
			if v := strings.TrimSpace(opts.Env[key]); v != "" {
				return v
			}
			continue
		}
		if opts.EnableDiscovery {
			if v := strings.TrimSpace(os.Getenv(key)); v != "" {
				return v
			}
		}
	}
	return ""
}

func cleanUserInputPath(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'')) {
		s = strings.TrimSpace(s[1 : len(s)-1])
	}
	if s == "" {
		return ""
	}
	if s == "~" || strings.HasPrefix(s, "~/") || strings.HasPrefix(s, `~\`) {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if s == "~" {
				s = home
			} else {
				s = filepath.Join(home, s[2:])
			}
		}
	}
	return filepath.Clean(s)
}

func isExecutableOrAppBundle(p string) bool {
	lower := strings.ToLower(strings.TrimSpace(p))
	if lower == "" {
		return false
	}
	if strings.HasSuffix(lower, ".app") || strings.HasSuffix(lower, ".exe") || strings.HasSuffix(lower, ".cmd") || strings.HasSuffix(lower, ".bat") || strings.HasSuffix(lower, ".appimage") {
		return true
	}
	if info, err := os.Stat(p); err == nil && !info.IsDir() {
		if strings.HasSuffix(lower, ".json") {
			return false
		}
		return true
	}
	if info, err := os.Stat(filepath.Join(p, "Contents", "MacOS")); err == nil && info.IsDir() {
		return true
	}
	return false
}

func isInstallRootDir(dir string) bool {
	for _, rel := range []string{
		"Contents",
		"resources",
		"WorkBuddy AI.exe",
		"WorkBuddy.exe",
		"CodeBuddy.exe",
		"Cursor.exe",
		"Antigravity.exe",
		"Codex.exe",
		"claude.exe",
	} {
		if _, err := os.Stat(filepath.Join(dir, rel)); err == nil {
			return true
		}
	}
	return false
}

// ResolveTargetOverride validates and normalizes manually specified application and config paths
// for a single agent target. Users may pass either the config JSON file, its config directory,
// or an application bundle/executable/installation directory.
func ResolveTargetOverride(target Target, homeDir, rawAppPath, rawConfigPath string) (TargetOverride, error) {
	spec, ok := findSpec(target)
	if !ok {
		return TargetOverride{}, fmt.Errorf(i18n.Pick("未知工具 %q", "unknown target %q"), target)
	}

	appInput := cleanUserInputPath(rawAppPath)
	cfgInput := cleanUserInputPath(rawConfigPath)

	// Smart auto-classification if user put a config file/folder into AppPath or an app into ConfigPath.
	if appInput != "" && cfgInput == "" {
		lower := strings.ToLower(appInput)
		base := strings.ToLower(filepath.Base(appInput))
		if strings.HasSuffix(lower, ".json") || isKnownConfigDirBase(base) || pathExists(filepath.Join(appInput, spec.relConfigPath[len(spec.relConfigPath)-1])) {
			cfgInput = appInput
			appInput = ""
		}
	} else if cfgInput != "" && appInput == "" {
		if isExecutableOrAppBundle(cfgInput) || (isDir(cfgInput) && isInstallRootDir(cfgInput)) {
			appInput = cfgInput
			cfgInput = ""
		}
	} else if appInput != "" && cfgInput != "" {
		appLooksLikeApp := isExecutableOrAppBundle(appInput) || (isDir(appInput) && isInstallRootDir(appInput))
		cfgLooksLikeApp := isExecutableOrAppBundle(cfgInput) || (isDir(cfgInput) && isInstallRootDir(cfgInput))
		if !appLooksLikeApp && cfgLooksLikeApp {
			appInput, cfgInput = cfgInput, appInput
		}
	}

	var out TargetOverride
	out.IsCustom = true

	if appInput != "" {
		info, err := os.Stat(appInput)
		if err != nil {
			return TargetOverride{}, fmt.Errorf(i18n.Pick("应用位置不存在: %s", "application path does not exist: %s"), appInput)
		}
		if info.IsDir() && !strings.HasSuffix(strings.ToLower(appInput), ".app") {
			if exe := findMatchingBinaryInDir(target, appInput); exe != "" {
				out.AppPath = exe
			} else {
				out.AppPath = appInput
			}
		} else {
			out.AppPath = appInput
		}
	}

	if cfgInput != "" {
		resolvedCfg, err := normalizeCustomConfigPath(spec, cfgInput)
		if err != nil {
			return TargetOverride{}, err
		}
		out.ConfigPath = resolvedCfg
	}

	if out.AppPath == "" && out.ConfigPath == "" {
		return TargetOverride{}, fmt.Errorf("%s", i18n.Pick("请至少指定应用位置或配置位置", "please specify at least an application path or a config path"))
	}
	return out, nil
}

func isKnownConfigDirBase(base string) bool {
	switch base {
	case ".claude", ".codex", ".gemini", ".workbuddy", ".workbuddy-ai", ".codebuddy", ".cursor", "config":
		return true
	default:
		return false
	}
}

func normalizeCustomConfigPath(spec targetSpec, input string) (string, error) {
	info, err := os.Stat(input)
	if err == nil {
		if !info.IsDir() {
			if strings.ToLower(filepath.Ext(input)) != ".json" {
				return "", fmt.Errorf(i18n.Pick("配置文件需为 JSON 文件: %s", "config file must be a JSON file: %s"), input)
			}
			return input, nil
		}
		return resolveConfigFileInsideDir(spec, input), nil
	}

	// Non-existent path: allow if it looks like a target config JSON inside an existing parent directory.
	if strings.EqualFold(filepath.Ext(input), ".json") {
		parent := filepath.Dir(input)
		if isDir(parent) {
			return input, nil
		}
		if spec.target == TargetAntigravity && strings.EqualFold(filepath.Base(parent), "config") && isDir(filepath.Dir(parent)) {
			return input, nil
		}
		return "", fmt.Errorf(i18n.Pick("配置目录不存在: %s", "config directory does not exist: %s"), parent)
	}
	return "", fmt.Errorf(i18n.Pick("配置路径不存在: %s", "config path does not exist: %s"), input)
}

func resolveConfigFileInsideDir(spec targetSpec, dir string) string {
	fileName := spec.relConfigPath[len(spec.relConfigPath)-1]
	if spec.target == TargetAntigravity {
		if _, err := os.Stat(filepath.Join(dir, "hooks.json")); err == nil {
			return filepath.Join(dir, "hooks.json")
		}
		if strings.EqualFold(filepath.Base(dir), "config") || isDir(filepath.Join(dir, "antigravity")) == false && isDir(filepath.Join(dir, "config")) {
			if isDir(filepath.Join(dir, "config")) {
				return filepath.Join(dir, "config", "hooks.json")
			}
		}
		if strings.EqualFold(filepath.Base(dir), ".gemini") {
			return filepath.Join(dir, "config", "hooks.json")
		}
		return filepath.Join(dir, "hooks.json")
	}
	if spec.target == TargetWorkBuddy {
		// If user selected home-like root containing .workbuddy-ai / .workbuddy / .codebuddy, drill down cleanly.
		for _, sub := range []string{".workbuddy-ai", ".workbuddy", ".codebuddy"} {
			if isDir(filepath.Join(dir, sub)) {
				return filepath.Join(dir, sub, "settings.json")
			}
		}
	}
	return filepath.Join(dir, fileName)
}

func resolveTargetDetection(spec targetSpec, homeDir string, opts Options) targetResolution {
	ov := opts.Overrides[spec.target]
	customApp := strings.TrimSpace(ov.AppPath)
	customCfg := strings.TrimSpace(ov.ConfigPath)

	res := targetResolution{
		IsCustom:         ov.IsCustom && (customApp != "" || customCfg != ""),
		CustomAppPath:    customApp,
		CustomConfigPath: customCfg,
	}

	if customApp != "" && pathExists(customApp) {
		res.AppPath = customApp
	} else {
		res.AppPath = detectAppPath(spec, homeDir, opts)
	}

	res.ConfigPaths, res.Variant, res.EnvConfigured = resolveCandidateConfigPaths(spec, homeDir, opts, customCfg, res.AppPath)
	if len(res.ConfigPaths) > 0 {
		res.ConfigPath = res.ConfigPaths[0]
	}

	res.Detected = determineTargetDetected(spec, res, ov)
	return res
}

func determineTargetDetected(spec targetSpec, res targetResolution, ov TargetOverride) bool {
	if res.AppPath != "" || res.EnvConfigured {
		return true
	}
	if strings.TrimSpace(ov.AppPath) != "" && pathExists(ov.AppPath) {
		return true
	}
	if strings.TrimSpace(ov.ConfigPath) != "" && (pathExists(ov.ConfigPath) || isDir(filepath.Dir(ov.ConfigPath))) {
		return true
	}
	for _, cfgPath := range res.ConfigPaths {
		if pathExists(cfgPath) {
			return true
		}
		if hasAgentConfigDirFootprint(spec, filepath.Dir(cfgPath), cfgPath) {
			return true
		}
	}
	return false
}

func resolveCandidateConfigPaths(spec targetSpec, homeDir string, opts Options, customCfg, appPath string) ([]string, string, bool) {
	if spec.target == TargetWorkBuddy {
		paths, variant, envUsed := resolveWorkBuddyConfigPaths(homeDir, opts, customCfg, appPath)
		return paths, variant, envUsed
	}

	var candidates []string
	envUsed := false
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		clean := filepath.Clean(p)
		for _, existing := range candidates {
			if sameLocalPath(existing, clean) {
				return
			}
		}
		candidates = append(candidates, clean)
	}

	if customCfg != "" {
		add(customCfg)
	}

	switch spec.target {
	case TargetClaude:
		if envDir := lookupEnv(opts, "CLAUDE_CONFIG_DIR"); envDir != "" {
			p := filepath.Join(envDir, "settings.json")
			add(p)
			if pathExists(p) || isDir(envDir) {
				envUsed = true
			}
		}
	case TargetCodex:
		if envDir := lookupEnv(opts, "CODEX_HOME"); envDir != "" {
			p := filepath.Join(envDir, "hooks.json")
			add(p)
			if pathExists(p) || isDir(envDir) {
				envUsed = true
			}
		}
	case TargetAntigravity:
		if envDir := lookupEnv(opts, "ANTIGRAVITY_CONFIG_DIR", "GEMINI_CONFIG_DIR"); envDir != "" {
			p := resolveConfigFileInsideDir(spec, envDir)
			add(p)
			if pathExists(p) || isDir(envDir) {
				envUsed = true
			}
		}
	case TargetCursor:
		if envDir := lookupEnv(opts, "CURSOR_CONFIG_DIR"); envDir != "" {
			p := filepath.Join(envDir, "hooks.json")
			add(p)
			if pathExists(p) || isDir(envDir) {
				envUsed = true
			}
		}
	}

	if homeDir != "" {
		defCfg := configPathFor(homeDir, spec)
		if (customCfg == "" && !envUsed) || pathExists(defCfg) || hasAgentConfigDirFootprint(spec, filepath.Dir(defCfg), defCfg) {
			add(defCfg)
		}
	}

	return candidates, "", envUsed
}

func resolveWorkBuddyConfigPaths(homeDir string, opts Options, customCfg, appPath string) ([]string, string, bool) {
	intlCfg := ""
	domCfg := ""
	cbCfg := ""
	if homeDir != "" {
		intlCfg = filepath.Join(homeDir, ".workbuddy-ai", "settings.json")
		domCfg = filepath.Join(homeDir, ".workbuddy", "settings.json")
		cbCfg = filepath.Join(homeDir, ".codebuddy", "settings.json")
	}

	envCfg := ""
	envUsed := false
	if envDir := lookupEnv(opts, "WORKBUDDY_CONFIG_DIR", "CODEBUDDY_CONFIG_DIR"); envDir != "" {
		if strings.HasSuffix(strings.ToLower(envDir), ".json") {
			envCfg = filepath.Clean(envDir)
			if pathExists(envCfg) || isDir(filepath.Dir(envCfg)) {
				envUsed = true
			}
		} else {
			envCfg = filepath.Join(envDir, "settings.json")
			if pathExists(envCfg) || isDir(envDir) {
				envUsed = true
			}
		}
	}

	intlActive := intlCfg != "" && (pathExists(intlCfg) || isDir(filepath.Dir(intlCfg)))
	domActive := domCfg != "" && (pathExists(domCfg) || isDir(filepath.Dir(domCfg)))
	cbActive := cbCfg != "" && (pathExists(cbCfg) || isDir(filepath.Dir(cbCfg)))
	appIsIntl := isWorkBuddyIntlAppPath(appPath)
	appIsCodeBuddy := isCodeBuddyAppPath(appPath)

	var out []string
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		clean := filepath.Clean(p)
		for _, existing := range out {
			if sameLocalPath(existing, clean) {
				return
			}
		}
		out = append(out, clean)
	}

	if customCfg != "" {
		add(customCfg)
	}
	if envCfg != "" {
		add(envCfg)
	}

	// WorkBuddy AI International uses ~/.workbuddy-ai/settings.json.
	// When no explicit override/env is primary, prioritize .workbuddy-ai if present or app is WorkBuddy AI.
	if appIsIntl || intlActive {
		add(intlCfg)
		if domActive {
			add(domCfg)
		}
		if cbActive {
			add(cbCfg)
		}
	} else {
		// Domestic WorkBuddy (~/.workbuddy/settings.json) remains primary when .workbuddy exists
		// or neither .workbuddy-ai nor WorkBuddy AI app is present (preserves existing TestWindowsHookCommandFormattingAndCodeBuddySync).
		if domActive || !appIsCodeBuddy {
			add(domCfg)
		}
		if cbActive {
			add(cbCfg)
		}
		if !domActive && appIsCodeBuddy {
			add(cbCfg)
			add(domCfg)
		}
		if intlActive {
			add(intlCfg)
		}
	}

	var variant string
	switch {
	case customCfg != "" && isWorkBuddyIntlConfigPath(customCfg):
		variant = i18n.Pick("国际版 (自定义)", "International (Custom)")
	case intlActive && domActive:
		variant = i18n.Pick("国际版 + 国内版", "International + Domestic")
	case intlActive || appIsIntl:
		variant = i18n.Pick("国际版", "International")
	case domActive && cbActive:
		variant = i18n.Pick("国内版 + CodeBuddy", "Domestic + CodeBuddy")
	case !domActive && cbActive:
		variant = "CodeBuddy"
	case domActive:
		variant = i18n.Pick("国内版", "Domestic")
	}

	return out, variant, envUsed
}

func isWorkBuddyIntlAppPath(appPath string) bool {
	lower := strings.ToLower(appPath)
	return strings.Contains(lower, "workbuddy ai") ||
		strings.Contains(lower, "workbuddy-ai") ||
		strings.Contains(lower, "workbuddyai")
}

func isCodeBuddyAppPath(appPath string) bool {
	lower := strings.ToLower(appPath)
	return strings.Contains(lower, "codebuddy") && !strings.Contains(lower, "workbuddy")
}

func isWorkBuddyIntlConfigPath(cfgPath string) bool {
	lower := strings.ToLower(filepath.ToSlash(cfgPath))
	return strings.Contains(lower, "/.workbuddy-ai/")
}

func hasAgentConfigDirFootprint(spec targetSpec, dir, cfgPath string) bool {
	if dir == "" || !isDir(dir) {
		return false
	}
	if pathExists(cfgPath) {
		return true
	}
	switch spec.target {
	case TargetClaude:
		return isDir(filepath.Join(dir, "projects")) ||
			isDir(filepath.Join(dir, "todos")) ||
			pathExists(filepath.Join(dir, ".claude.json")) ||
			pathExists(filepath.Join(dir, ".credentials.json")) ||
			pathExists(filepath.Join(dir, "history.jsonl"))
	case TargetCodex:
		return isDir(filepath.Join(dir, "sessions")) ||
			pathExists(filepath.Join(dir, "auth.json")) ||
			pathExists(filepath.Join(dir, "config.toml")) ||
			pathExists(filepath.Join(dir, "history.jsonl"))
	case TargetAntigravity:
		geminiDir := dir
		if strings.EqualFold(filepath.Base(dir), "config") {
			geminiDir = filepath.Dir(dir)
		}
		return isDir(filepath.Join(geminiDir, "antigravity")) ||
			isDir(filepath.Join(geminiDir, "antigravity-cli")) ||
			isDir(filepath.Join(geminiDir, "antigravity-ide")) ||
			isDir(filepath.Join(dir, "projects"))
	case TargetWorkBuddy:
		return true
	case TargetCursor:
		return isDir(filepath.Join(dir, "projects")) ||
			isDir(filepath.Join(dir, "extensions")) ||
			pathExists(filepath.Join(dir, "argv.json")) ||
			pathExists(filepath.Join(dir, "mcp.json"))
	default:
		return true
	}
}

func detectAppPath(spec targetSpec, homeDir string, opts Options) string {
	// Always scan explicit AppSearchDirs (used by tests & custom locations).
	for _, searchDir := range opts.AppSearchDirs {
		if found := findAppInDirectory(spec.target, searchDir); found != "" {
			return found
		}
	}

	if !opts.EnableDiscovery || opts.SkipAppDiscovery {
		return ""
	}

	// 1. OS-specific Applications / Program Files / Windows Registry lookup.
	if osApp := detectOSApp(spec.target, homeDir, opts); osApp != "" {
		return osApp
	}

	// 2. CLI binaries in PATH & common user bin folders.
	if cli := detectCLIBinary(spec.target, homeDir, opts); cli != "" {
		return cli
	}

	// 3. VS Code / Cursor IDE extensions for Claude Code & Codex desktop users.
	if ext := detectIDEExtension(spec.target, homeDir); ext != "" {
		return ext
	}

	return ""
}

func detectCLIBinary(target Target, homeDir string, opts Options) string {
	names := targetBinaryNames(target)
	for _, name := range names {
		if p, err := exec.LookPath(name); err == nil && pathExists(p) {
			return p
		}
	}

	var binDirs []string
	if homeDir != "" {
		binDirs = append(binDirs,
			filepath.Join(homeDir, ".local", "bin"),
			filepath.Join(homeDir, ".cargo", "bin"),
			filepath.Join(homeDir, ".claude", "local"),
			filepath.Join(homeDir, ".antigravity", "antigravity", "bin"),
			filepath.Join(homeDir, ".npm-global", "bin"),
			filepath.Join(homeDir, ".nvm", "current", "bin"),
		)
	}
	if runtime.GOOS == "windows" {
		if appData := lookupEnv(opts, "APPDATA"); appData != "" {
			binDirs = append(binDirs, filepath.Join(appData, "npm"))
		}
		if localAppData := lookupEnv(opts, "LOCALAPPDATA"); localAppData != "" {
			binDirs = append(binDirs,
				filepath.Join(localAppData, "Microsoft", "WindowsApps"),
				filepath.Join(localAppData, "pnpm"),
			)
		}
	} else {
		binDirs = append(binDirs, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin")
	}

	for _, dir := range binDirs {
		if found := findMatchingBinaryInDir(target, dir); found != "" {
			return found
		}
	}
	return ""
}

func detectIDEExtension(target Target, homeDir string) string {
	if homeDir == "" {
		return ""
	}
	var prefixes []string
	switch target {
	case TargetClaude:
		prefixes = []string{"anthropic.claude-code-"}
	case TargetCodex:
		prefixes = []string{"openai.chatgpt-"}
	default:
		return ""
	}
	extRoots := []string{
		filepath.Join(homeDir, ".vscode", "extensions"),
		filepath.Join(homeDir, ".vscode-insiders", "extensions"),
		filepath.Join(homeDir, ".cursor", "extensions"),
		filepath.Join(homeDir, ".antigravity", "extensions"),
	}
	for _, root := range extRoots {
		entries, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if !entry.IsDir() {
				continue
			}
			lower := strings.ToLower(entry.Name())
			for _, prefix := range prefixes {
				if strings.HasPrefix(lower, prefix) {
					return filepath.Join(root, entry.Name())
				}
			}
		}
	}
	return ""
}

func targetBinaryNames(target Target) []string {
	if runtime.GOOS == "windows" {
		switch target {
		case TargetClaude:
			return []string{"claude.exe", "claude.cmd", "claude"}
		case TargetCodex:
			return []string{"Codex.exe", "codex.exe", "codex.cmd", "codex"}
		case TargetAntigravity:
			return []string{"Antigravity.exe", "agy.exe", "antigravity.exe", "agy.cmd", "agy"}
		case TargetWorkBuddy:
			return []string{"WorkBuddy AI.exe", "workbuddy-ai.exe", "WorkBuddy.exe", "workbuddy.exe", "CodeBuddy.exe", "codebuddy.exe"}
		case TargetCursor:
			return []string{"Cursor.exe", "cursor.exe", "cursor.cmd", "cursor"}
		}
	}
	switch target {
	case TargetClaude:
		return []string{"claude"}
	case TargetCodex:
		return []string{"codex"}
	case TargetAntigravity:
		return []string{"agy", "antigravity"}
	case TargetWorkBuddy:
		return []string{"workbuddy-ai", "workbuddy", "codebuddy"}
	case TargetCursor:
		return []string{"cursor"}
	}
	return nil
}

func targetAppKeywords(target Target) []string {
	switch target {
	case TargetClaude:
		return []string{"claude code", "claude"}
	case TargetCodex:
		return []string{"codex"}
	case TargetAntigravity:
		return []string{"antigravity"}
	case TargetWorkBuddy:
		return []string{"workbuddy ai", "workbuddy-ai", "workbuddy", "codebuddy"}
	case TargetCursor:
		return []string{"cursor"}
	default:
		return nil
	}
}

func findMatchingBinaryInDir(target Target, dir string) string {
	for _, name := range targetBinaryNames(target) {
		p := filepath.Join(dir, name)
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			return p
		}
	}
	// Also check one level below common Electron/Windows layouts (e.g. WorkBuddy AI/WorkBuddy AI.exe, resources/app)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			for _, name := range targetBinaryNames(target) {
				if strings.EqualFold(entry.Name(), name) {
					return filepath.Join(dir, entry.Name())
				}
			}
		}
	}
	return ""
}

func findAppInDirectory(target Target, root string) string {
	if !isDir(root) {
		return ""
	}
	if bin := findMatchingBinaryInDir(target, root); bin != "" {
		return bin
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return ""
	}
	keywords := targetAppKeywords(target)
	for _, kw := range keywords {
		for _, entry := range entries {
			name := entry.Name()
			lower := strings.ToLower(name)
			if !strings.Contains(lower, kw) {
				continue
			}
			full := filepath.Join(root, name)
			if strings.HasSuffix(lower, ".app") && entry.IsDir() {
				return full
			}
			if !entry.IsDir() && (strings.HasSuffix(lower, ".exe") || strings.EqualFold(name, kw)) {
				return full
			}
			if entry.IsDir() {
				if bin := findMatchingBinaryInDir(target, full); bin != "" {
					return bin
				}
			}
		}
	}
	return ""
}

// DeepScanTargets performs a bounded full-disk / Spotlight scan to discover relocated
// AI applications and configuration directories, returning DoctorItems plus newly
// discovered overrides for targets not already in opts.Overrides.
func DeepScanTargets(ctx context.Context, opts Options) ([]DoctorItem, map[Target]TargetOverride, error) {
	opts.EnableDiscovery = true
	opts.DeepScan = true

	homeDir, targets, err := resolveBaseOptions(opts)
	if err != nil {
		return nil, nil, err
	}

	scanned := runDeepOSScan(ctx, homeDir, targets, opts)

	mergedOverrides := make(map[Target]TargetOverride, len(opts.Overrides)+len(scanned))
	for t, ov := range opts.Overrides {
		mergedOverrides[t] = ov
	}
	discovered := make(map[Target]TargetOverride)
	for _, t := range targets {
		m, ok := scanned[t]
		if !ok {
			continue
		}
		existing := mergedOverrides[t]
		if existing.IsCustom {
			// Respect user-entered custom path unless missing.
			if existing.AppPath == "" && m.AppPath != "" {
				existing.AppPath = m.AppPath
			}
			if existing.ConfigPath == "" && m.ConfigPath != "" {
				existing.ConfigPath = m.ConfigPath
			}
			mergedOverrides[t] = existing
			continue
		}
		if m.AppPath != "" || m.ConfigPath != "" {
			ov := TargetOverride{
				AppPath:    m.AppPath,
				ConfigPath: m.ConfigPath,
				IsCustom:   false,
			}
			mergedOverrides[t] = ov
			discovered[t] = ov
		}
	}

	opts.Overrides = mergedOverrides
	items, err := Doctor(opts)
	return items, discovered, err
}

func walkBoundedDeepScan(
	ctx context.Context,
	roots []string,
	maxDepth int,
	targets []Target,
	found map[Target]deepScanMatch,
) {
	wanted := make(map[Target]bool, len(targets))
	for _, t := range targets {
		wanted[t] = true
	}

	matchBin := make(map[string]Target)
	for _, t := range targets {
		for _, name := range targetBinaryNames(t) {
			ln := strings.ToLower(name)
			// Avoid matching bare short names inside random directories on Windows.
			if runtime.GOOS == "windows" && !strings.HasSuffix(ln, ".exe") && !strings.HasSuffix(ln, ".cmd") {
				continue
			}
			if _, exists := matchBin[ln]; !exists {
				matchBin[ln] = t
			}
		}
	}

	for _, root := range roots {
		if ctx.Err() != nil {
			return
		}
		if !isDir(root) {
			continue
		}
		cleanRoot := filepath.Clean(root)
		baseDepth := pathDepth(cleanRoot)

		_ = filepath.WalkDir(cleanRoot, func(p string, d fs.DirEntry, walkErr error) error {
			if ctx.Err() != nil {
				return filepath.SkipAll
			}
			if walkErr != nil {
				if d != nil && d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			name := d.Name()
			lower := strings.ToLower(name)

			if d.IsDir() {
				if strings.Contains(strings.ToLower(p), ".model-reporter") {
					return filepath.SkipDir
				}
				if deepScanSkipDirs[lower] && !sameLocalPath(p, cleanRoot) {
					return filepath.SkipDir
				}
				if runtime.GOOS == "darwin" && strings.HasSuffix(lower, ".app") {
					if t, ok := matchMacAppName(name); ok && wanted[t] {
						cur := found[t]
						if cur.AppPath == "" || (t == TargetWorkBuddy && isWorkBuddyIntlAppPath(p) && !isWorkBuddyIntlAppPath(cur.AppPath)) {
							cur.AppPath = p
							found[t] = cur
						}
					}
					return filepath.SkipDir
				}

				if cfgTarget, cfgFile := matchConfigDirEntry(name, p); cfgTarget != "" && wanted[cfgTarget] {
					if cfgTarget == TargetAntigravity && strings.EqualFold(name, ".gemini") {
						cfgFile = filepath.Join(p, "config", "hooks.json")
					}
					spec, ok := findSpec(cfgTarget)
					if ok && (pathExists(cfgFile) || hasAgentConfigDirFootprint(spec, filepath.Dir(cfgFile), cfgFile)) {
						cur := found[cfgTarget]
						if cur.ConfigPath == "" || (cfgTarget == TargetWorkBuddy && isWorkBuddyIntlConfigPath(cfgFile) && !isWorkBuddyIntlConfigPath(cur.ConfigPath)) {
							cur.ConfigPath = cfgFile
							found[cfgTarget] = cur
						}
					}
					return filepath.SkipDir
				}

				if pathDepth(p)-baseDepth >= maxDepth {
					return filepath.SkipDir
				}
				return nil
			}

			if t, ok := matchBin[lower]; ok && wanted[t] {
				// Skip installer binaries or tiny helper scripts unless genuine file.
				if strings.Contains(lower, "agent-flow") || strings.Contains(lower, "agent-reporter") {
					return nil
				}
				cur := found[t]
				if cur.AppPath == "" || (t == TargetWorkBuddy && isWorkBuddyIntlAppPath(p) && !isWorkBuddyIntlAppPath(cur.AppPath)) {
					cur.AppPath = p
					found[t] = cur
				}
			}
			return nil
		})
	}
}

func matchMacAppName(dirName string) (Target, bool) {
	lower := strings.ToLower(dirName)
	switch {
	case strings.Contains(lower, "workbuddy") || strings.Contains(lower, "codebuddy"):
		return TargetWorkBuddy, true
	case strings.Contains(lower, "antigravity"):
		return TargetAntigravity, true
	case strings.Contains(lower, "cursor"):
		return TargetCursor, true
	case strings.Contains(lower, "codex"):
		return TargetCodex, true
	case strings.Contains(lower, "claude"):
		return TargetClaude, true
	default:
		return "", false
	}
}

func matchConfigDirEntry(dirName, fullPath string) (Target, string) {
	switch strings.ToLower(dirName) {
	case ".claude":
		return TargetClaude, filepath.Join(fullPath, "settings.json")
	case ".codex":
		return TargetCodex, filepath.Join(fullPath, "hooks.json")
	case ".gemini":
		return TargetAntigravity, filepath.Join(fullPath, "config", "hooks.json")
	case ".workbuddy-ai":
		return TargetWorkBuddy, filepath.Join(fullPath, "settings.json")
	case ".workbuddy", ".codebuddy":
		return TargetWorkBuddy, filepath.Join(fullPath, "settings.json")
	case ".cursor":
		return TargetCursor, filepath.Join(fullPath, "hooks.json")
	default:
		return "", ""
	}
}

func pathDepth(p string) int {
	clean := filepath.Clean(p)
	if clean == "." || clean == string(filepath.Separator) {
		return 0
	}
	return len(strings.Split(filepath.ToSlash(clean), "/"))
}

func isDir(p string) bool {
	if strings.TrimSpace(p) == "" {
		return false
	}
	info, err := os.Stat(p)
	return err == nil && info.IsDir()
}

func pathExists(p string) bool {
	if strings.TrimSpace(p) == "" {
		return false
	}
	_, err := os.Stat(p)
	return err == nil
}

func sameLocalPath(a, b string) bool {
	ca := filepath.Clean(strings.TrimSpace(a))
	cb := filepath.Clean(strings.TrimSpace(b))
	if runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}
