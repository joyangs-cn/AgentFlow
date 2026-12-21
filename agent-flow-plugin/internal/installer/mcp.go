package installer

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"modelreporter/agent-flow/internal/i18n"
)

const (
	// MCPServerName is the canonical MCP server key written to local AI tools.
	MCPServerName = "agentflow"
	// LegacyMCPServerName is recognized during status checks, migration, and uninstall.
	LegacyMCPServerName = "agent-flow"

	MCPStatusConfigured   = "configured"
	MCPStatusOutdated     = "outdated"
	MCPStatusNotInstalled = "not_installed"
)

// MCPOptions configures MCPStatus, InstallMCP, UninstallMCP, and SyncInstalledMCP.
type MCPOptions struct {
	HomeDir          string
	Targets          []Target
	Endpoint         string
	APIKey           string
	DryRun           bool
	Overrides        map[Target]TargetOverride
	RequireDetected  bool
	EnableDiscovery  bool
	SkipAppDiscovery bool
	DeepScan         bool
	AppSearchDirs    []string
	Env              map[string]string
}

// MCPStatusItem reports MCP configuration status for one AI coding agent target.
// Raw API keys are intentionally excluded from this DTO.
type MCPStatusItem struct {
	Target        Target   `json:"target"`
	ConfigPath    string   `json:"config_path"`
	ConfigPaths   []string `json:"config_paths,omitempty"`
	Detected      bool     `json:"detected"`
	Installed     bool     `json:"installed"`
	Status        string   `json:"status"`
	ConfiguredURL string   `json:"configured_url,omitempty"`
	TokenMatches  bool     `json:"token_matches"`
	ServerName    string   `json:"server_name,omitempty"`
	Disabled      bool     `json:"disabled,omitempty"`
	AgentDisabled bool     `json:"agent_disabled,omitempty"`
	Detail        string   `json:"detail"`
}

// MCPActionResult describes the outcome of InstallMCP or UninstallMCP for one target.
type MCPActionResult struct {
	Target     Target `json:"target"`
	ConfigPath string `json:"config_path"`
	Status     string `json:"status"`
	BackupPath string `json:"backup_path,omitempty"`
	Message    string `json:"message"`
}

type mcpInspection struct {
	Installed     bool
	ConfiguredURL string
	TokenMatches  bool
	HasAuth       bool
	ServerName    string
	Disabled      bool
	Outdated      bool
	Detail        string
}

// BuildMCPEndpoint derives the Streamable HTTP /mcp endpoint from a base server URL.
func BuildMCPEndpoint(serverURL string) string {
	base := strings.TrimRight(strings.TrimSpace(serverURL), "/")
	if base == "" {
		return ""
	}
	if strings.HasSuffix(strings.ToLower(base), "/mcp") {
		return base
	}
	return base + "/mcp"
}

func (o MCPOptions) toInstallerOptions() Options {
	return Options{
		HomeDir:          o.HomeDir,
		Targets:          o.Targets,
		DryRun:           o.DryRun,
		Overrides:        o.Overrides,
		RequireDetected:  o.RequireDetected,
		EnableDiscovery:  o.EnableDiscovery,
		SkipAppDiscovery: o.SkipAppDiscovery,
		DeepScan:         o.DeepScan,
		AppSearchDirs:    o.AppSearchDirs,
		Env:              o.Env,
	}
}

func normalizeMCPEndpoint(raw string) string {
	return strings.TrimRight(strings.TrimSpace(raw), "/")
}

func expectedAuthHeader(apiKey string) string {
	clean := strings.TrimSpace(apiKey)
	if clean == "" {
		return ""
	}
	return "Bearer " + clean
}

// MCPStatus inspects each requested target's native MCP configuration file(s).
func MCPStatus(opts MCPOptions) ([]MCPStatusItem, error) {
	instOpts := opts.toInstallerOptions()
	homeDir, targets, err := resolveBaseOptions(instOpts)
	if err != nil {
		return nil, err
	}

	expectedEndpoint := normalizeMCPEndpoint(opts.Endpoint)
	expectedAuth := expectedAuthHeader(opts.APIKey)

	items := make([]MCPStatusItem, 0, len(targets))
	for _, t := range targets {
		spec, ok := findSpec(t)
		if !ok {
			return items, fmt.Errorf(i18n.Pick("未知工具 %q", "unknown target %q"), t)
		}
		items = append(items, inspectTargetMCPStatus(spec, homeDir, instOpts, expectedEndpoint, expectedAuth))
	}
	return items, nil
}

// InstallMCP writes or updates the AgentFlow MCP server configuration across targets.
func InstallMCP(opts MCPOptions) ([]MCPActionResult, error) {
	endpoint := normalizeMCPEndpoint(opts.Endpoint)
	if endpoint == "" {
		return nil, errors.New(i18n.Pick("MCP 服务端地址不能为空", "MCP server endpoint cannot be empty"))
	}

	instOpts := opts.toInstallerOptions()
	homeDir, targets, err := resolveBaseOptions(instOpts)
	if err != nil {
		return nil, err
	}

	apiKey := strings.TrimSpace(opts.APIKey)
	results := make([]MCPActionResult, 0, len(targets))
	for _, t := range targets {
		spec, ok := findSpec(t)
		if !ok {
			return results, fmt.Errorf(i18n.Pick("未知工具 %q", "unknown target %q"), t)
		}
		res, err := installMCPTarget(spec, homeDir, instOpts, endpoint, apiKey, opts.DryRun)
		results = append(results, res)
		if err != nil {
			return results, err
		}
	}
	return results, nil
}

// UninstallMCP removes agentflow (and legacy agent-flow) MCP entries from each target's config file(s).
func UninstallMCP(opts MCPOptions) ([]MCPActionResult, error) {
	instOpts := opts.toInstallerOptions()
	homeDir, targets, err := resolveBaseOptions(instOpts)
	if err != nil {
		return nil, err
	}

	results := make([]MCPActionResult, 0, len(targets))
	for _, t := range targets {
		spec, ok := findSpec(t)
		if !ok {
			return results, fmt.Errorf(i18n.Pick("未知工具 %q", "unknown target %q"), t)
		}
		res, err := uninstallMCPTarget(spec, homeDir, instOpts, opts.DryRun)
		results = append(results, res)
		if err != nil {
			return results, err
		}
	}
	return results, nil
}

// SyncInstalledMCP refreshes only targets where AgentFlow MCP is already installed and outdated.
func SyncInstalledMCP(opts MCPOptions) ([]MCPActionResult, error) {
	if normalizeMCPEndpoint(opts.Endpoint) == "" {
		return nil, nil
	}
	statuses, err := MCPStatus(opts)
	if err != nil {
		return nil, err
	}
	var toSync []Target
	for _, st := range statuses {
		if st.Installed && st.Status == MCPStatusOutdated {
			toSync = append(toSync, st.Target)
		}
	}
	if len(toSync) == 0 {
		return nil, nil
	}
	syncOpts := opts
	syncOpts.Targets = toSync
	syncOpts.RequireDetected = false
	return InstallMCP(syncOpts)
}

func resolveMCPConfigPaths(spec targetSpec, homeDir string, instOpts Options, det targetResolution) []string {
	var paths []string
	seenReal := make(map[string]bool)
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		clean := filepath.Clean(p)
		key := canonicalPathKey(clean)
		if seenReal[key] {
			return
		}
		seenReal[key] = true
		paths = append(paths, clean)
	}

	ov := instOpts.Overrides[spec.target]
	customCfg := strings.TrimSpace(ov.ConfigPath)

	switch spec.target {
	case TargetClaude:
		if customCfg != "" {
			if strings.EqualFold(filepath.Base(customCfg), ".claude.json") {
				add(customCfg)
			} else if isDir(customCfg) {
				add(filepath.Join(customCfg, ".claude.json"))
			} else if strings.EqualFold(filepath.Base(customCfg), "settings.json") && strings.EqualFold(filepath.Base(filepath.Dir(customCfg)), ".claude") {
				inClaudeDir := filepath.Join(filepath.Dir(customCfg), ".claude.json")
				if pathExists(inClaudeDir) {
					add(inClaudeDir)
				} else {
					add(filepath.Join(filepath.Dir(filepath.Dir(customCfg)), ".claude.json"))
				}
			} else {
				add(filepath.Join(filepath.Dir(customCfg), ".claude.json"))
			}
		}
		if envDir := lookupEnv(instOpts, "CLAUDE_CONFIG_DIR"); envDir != "" {
			if strings.EqualFold(filepath.Base(envDir), ".claude.json") {
				add(envDir)
			} else {
				add(filepath.Join(envDir, ".claude.json"))
			}
		}
		if len(paths) == 0 && homeDir != "" {
			add(filepath.Join(homeDir, ".claude.json"))
		}

	case TargetCodex:
		if customCfg != "" {
			if strings.HasSuffix(strings.ToLower(customCfg), ".toml") {
				add(customCfg)
			} else if isDir(customCfg) {
				add(filepath.Join(customCfg, "config.toml"))
			} else {
				add(filepath.Join(filepath.Dir(customCfg), "config.toml"))
			}
		}
		if envDir := lookupEnv(instOpts, "CODEX_HOME"); envDir != "" {
			add(filepath.Join(envDir, "config.toml"))
		}
		if len(paths) == 0 && homeDir != "" {
			add(filepath.Join(homeDir, ".codex", "config.toml"))
		}

	case TargetAntigravity:
		if customCfg != "" {
			add(resolveAntigravityMCPFile(customCfg))
		}
		if envDir := lookupEnv(instOpts, "ANTIGRAVITY_CONFIG_DIR", "GEMINI_CONFIG_DIR"); envDir != "" {
			add(resolveAntigravityMCPFile(envDir))
		}
		if len(paths) == 0 && homeDir != "" {
			add(filepath.Join(homeDir, ".gemini", "config", "mcp_config.json"))
		}
		if homeDir != "" {
			legacyPath := filepath.Join(homeDir, ".gemini", "antigravity", "mcp_config.json")
			if pathExists(legacyPath) {
				add(legacyPath)
			}
		}

	case TargetCursor:
		if customCfg != "" {
			if strings.EqualFold(filepath.Base(customCfg), "mcp.json") {
				add(customCfg)
			} else if isDir(customCfg) {
				add(filepath.Join(customCfg, "mcp.json"))
			} else {
				add(filepath.Join(filepath.Dir(customCfg), "mcp.json"))
			}
		}
		if envDir := lookupEnv(instOpts, "CURSOR_CONFIG_DIR"); envDir != "" {
			add(filepath.Join(envDir, "mcp.json"))
		}
		if len(paths) == 0 && homeDir != "" {
			add(filepath.Join(homeDir, ".cursor", "mcp.json"))
		}

	case TargetWorkBuddy:
		addDir := func(dir string, isCodeBuddy bool) {
			dir = filepath.Clean(strings.TrimSpace(dir))
			if dir == "" || dir == "." {
				return
			}
			primaryName := "mcp.json"
			altName := ".mcp.json"
			if isCodeBuddy || strings.Contains(strings.ToLower(filepath.ToSlash(dir)), ".codebuddy") {
				primaryName = ".mcp.json"
				altName = "mcp.json"
			}
			add(filepath.Join(dir, primaryName))
			if pathExists(filepath.Join(dir, altName)) {
				add(filepath.Join(dir, altName))
			}
		}

		if customCfg != "" {
			base := strings.ToLower(filepath.Base(customCfg))
			if base == "mcp.json" || base == ".mcp.json" {
				add(customCfg)
			} else if strings.HasSuffix(base, ".json") {
				addDir(filepath.Dir(customCfg), strings.Contains(strings.ToLower(filepath.ToSlash(customCfg)), ".codebuddy"))
			} else {
				addDir(customCfg, strings.Contains(strings.ToLower(filepath.ToSlash(customCfg)), ".codebuddy"))
			}
		}
		if envDir := lookupEnv(instOpts, "WORKBUDDY_CONFIG_DIR", "CODEBUDDY_CONFIG_DIR"); envDir != "" {
			if strings.HasSuffix(strings.ToLower(envDir), ".json") {
				addDir(filepath.Dir(envDir), strings.Contains(strings.ToLower(filepath.ToSlash(envDir)), ".codebuddy"))
			} else {
				addDir(envDir, strings.Contains(strings.ToLower(filepath.ToSlash(envDir)), ".codebuddy"))
			}
		}
		if homeDir != "" {
			intlDir := filepath.Join(homeDir, ".workbuddy-ai")
			domDir := filepath.Join(homeDir, ".workbuddy")
			cbDir := filepath.Join(homeDir, ".codebuddy")
			if isDir(intlDir) || pathExists(filepath.Join(intlDir, "settings.json")) {
				addDir(intlDir, false)
			}
			if isDir(domDir) || pathExists(filepath.Join(domDir, "settings.json")) {
				addDir(domDir, false)
			}
			if isDir(cbDir) || pathExists(filepath.Join(cbDir, "settings.json")) {
				addDir(cbDir, true)
			}
		}
		if len(paths) == 0 {
			if det.ConfigPath != "" {
				addDir(filepath.Dir(det.ConfigPath), strings.Contains(strings.ToLower(filepath.ToSlash(det.ConfigPath)), ".codebuddy"))
			} else if homeDir != "" {
				addDir(filepath.Join(homeDir, ".workbuddy"), false)
			}
		}
	}

	return paths
}

func resolveAntigravityMCPFile(raw string) string {
	clean := filepath.Clean(strings.TrimSpace(raw))
	lower := strings.ToLower(filepath.Base(clean))
	if lower == "mcp_config.json" || lower == "mcp.json" {
		return clean
	}
	if strings.HasSuffix(lower, ".json") {
		dir := filepath.Dir(clean)
		return filepath.Join(dir, "mcp_config.json")
	}
	if pathExists(filepath.Join(clean, "mcp_config.json")) {
		return filepath.Join(clean, "mcp_config.json")
	}
	if strings.EqualFold(filepath.Base(clean), "config") || !isDir(filepath.Join(clean, "config")) {
		if strings.EqualFold(filepath.Base(clean), ".gemini") {
			return filepath.Join(clean, "config", "mcp_config.json")
		}
		return filepath.Join(clean, "mcp_config.json")
	}
	return filepath.Join(clean, "config", "mcp_config.json")
}

func canonicalPathKey(p string) string {
	clean := filepath.Clean(p)
	if resolved, err := filepath.EvalSymlinks(clean); err == nil && resolved != "" {
		clean = resolved
	} else if dirResolved, dErr := filepath.EvalSymlinks(filepath.Dir(clean)); dErr == nil && dirResolved != "" {
		clean = filepath.Join(dirResolved, filepath.Base(clean))
	}
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		return strings.ToLower(clean)
	}
	return clean
}

func resolveWriteTargetPath(cfgPath string) (string, bool, error) {
	clean := filepath.Clean(strings.TrimSpace(cfgPath))
	if clean == "" {
		return "", false, errors.New("empty config path")
	}
	info, lErr := os.Lstat(clean)
	if lErr == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			if resolved, rErr := filepath.EvalSymlinks(clean); rErr == nil && resolved != "" {
				_, stErr := os.Stat(resolved)
				return resolved, stErr == nil, nil
			}
			if rawTarget, rlErr := os.Readlink(clean); rlErr == nil && rawTarget != "" {
				if !filepath.IsAbs(rawTarget) {
					rawTarget = filepath.Join(filepath.Dir(clean), rawTarget)
				}
				rawTarget = filepath.Clean(rawTarget)
				_, stErr := os.Stat(rawTarget)
				return rawTarget, stErr == nil, nil
			}
		}
		return clean, true, nil
	}
	if !errors.Is(lErr, os.ErrNotExist) {
		return "", false, lErr
	}
	if dirResolved, dErr := filepath.EvalSymlinks(filepath.Dir(clean)); dErr == nil && dirResolved != "" {
		return filepath.Join(dirResolved, filepath.Base(clean)), false, nil
	}
	return clean, false, nil
}

func atomicWriteSensitiveFile(cfgPath string, content []byte, rawExisting []byte, existed bool) (string, error) {
	targetPath, _, err := resolveWriteTargetPath(cfgPath)
	if err != nil {
		return "", err
	}
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", fmt.Errorf("create dir %s: %w", dir, err)
	}

	backupPath := ""
	if existed {
		backupPath = targetPath + ".bak"
		if err := os.WriteFile(backupPath, rawExisting, 0o600); err != nil {
			return "", fmt.Errorf("write backup %s: %w", backupPath, err)
		}
	}

	tmpFile, err := os.CreateTemp(dir, "."+filepath.Base(targetPath)+".tmp-*")
	if err != nil {
		return backupPath, fmt.Errorf("create temp %s: %w", targetPath, err)
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := func() { _ = os.Remove(tmpPath) }

	if err := tmpFile.Chmod(0o600); err != nil {
		_ = tmpFile.Close()
		cleanupTmp()
		return backupPath, fmt.Errorf("chmod temp %s: %w", targetPath, err)
	}
	if _, err := tmpFile.Write(content); err != nil {
		_ = tmpFile.Close()
		cleanupTmp()
		return backupPath, fmt.Errorf("write temp %s: %w", targetPath, err)
	}
	if err := tmpFile.Close(); err != nil {
		cleanupTmp()
		return backupPath, fmt.Errorf("close temp %s: %w", targetPath, err)
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		cleanupTmp()
		return backupPath, fmt.Errorf("rename %s: %w", targetPath, err)
	}
	return backupPath, nil
}

func inspectTargetMCPStatus(
	spec targetSpec,
	homeDir string,
	instOpts Options,
	expectedEndpoint string,
	expectedAuth string,
) MCPStatusItem {
	det := resolveTargetDetection(spec, homeDir, instOpts)
	paths := resolveMCPConfigPaths(spec, homeDir, instOpts, det)
	primary := ""
	if len(paths) > 0 {
		primary = paths[0]
	}

	item := MCPStatusItem{
		Target:      spec.target,
		ConfigPath:  primary,
		ConfigPaths: paths,
		Detected:    det.Detected,
		Status:      MCPStatusNotInstalled,
	}

	if len(paths) == 0 {
		item.Detail = i18n.Pick("未定位 MCP 配置文件路径", "unable to resolve MCP config path")
		return item
	}

	var firstResult *mcpInspection
	allPathsConfigured := true
	anyInstalled := false
	anyOutdated := false

	for i, p := range paths {
		ins := inspectSingleMCPFile(spec, p, expectedEndpoint, expectedAuth)
		if ins.Installed {
			anyInstalled = true
			if ins.Outdated {
				anyOutdated = true
			}
		} else if i == 0 || pathExists(p) || (spec.target == TargetWorkBuddy && isDir(filepath.Dir(p))) {
			allPathsConfigured = false
		}
		if firstResult == nil || (!firstResult.Installed && ins.Installed) {
			copyIns := ins
			firstResult = &copyIns
		}
	}

	if firstResult != nil {
		item.Installed = anyInstalled
		item.ConfiguredURL = firstResult.ConfiguredURL
		item.TokenMatches = firstResult.TokenMatches
		item.ServerName = firstResult.ServerName
		item.Disabled = firstResult.Disabled
		item.Detail = firstResult.Detail
	}

	if item.Installed {
		item.Detected = true
		if anyOutdated || !allPathsConfigured {
			item.Status = MCPStatusOutdated
			if !allPathsConfigured {
				item.Detail = i18n.Pick("部分版本或配置尚未同步最新 MCP 配置", "some editions are missing up-to-date MCP configuration")
			}
		} else {
			item.Status = MCPStatusConfigured
		}
	} else if item.Detail == "" {
		item.Detail = i18n.Pick("尚未配置 agentflow MCP", "agentflow MCP not configured")
	}

	return item
}

func inspectSingleMCPFile(spec targetSpec, cfgPath, expectedEndpoint, expectedAuth string) mcpInspection {
	if _, err := os.Stat(cfgPath); errors.Is(err, os.ErrNotExist) {
		return mcpInspection{
			Detail: i18n.Pick("尚未配置 agentflow MCP", "agentflow MCP not configured"),
		}
	}
	if spec.target == TargetCodex {
		return inspectCodexTOMLMCP(cfgPath, expectedEndpoint, expectedAuth)
	}
	return inspectJSONMCP(spec, cfgPath, expectedEndpoint, expectedAuth)
}

func inspectJSONMCP(spec targetSpec, cfgPath, expectedEndpoint, expectedAuth string) mcpInspection {
	root, _, _, err := readConfigObject(cfgPath)
	if err != nil {
		return mcpInspection{Detail: err.Error()}
	}
	servers, _ := root["mcpServers"].(map[string]any)
	if len(servers) == 0 {
		return mcpInspection{
			Detail: i18n.Pick("尚未配置 agentflow MCP", "agentflow MCP not configured"),
		}
	}

	var entry map[string]any
	serverName := ""
	for _, candidate := range []string{MCPServerName, LegacyMCPServerName} {
		if m, ok := servers[candidate].(map[string]any); ok {
			entry = m
			serverName = candidate
			break
		}
	}
	if entry == nil {
		return mcpInspection{
			Detail: i18n.Pick("尚未配置 agentflow MCP", "agentflow MCP not configured"),
		}
	}

	urlVal := strings.TrimSpace(asString(entry["url"]))
	serverURLVal := strings.TrimSpace(asString(entry["serverUrl"]))
	configuredURL := urlVal
	if spec.target == TargetAntigravity && serverURLVal != "" {
		configuredURL = serverURLVal
	} else if configuredURL == "" {
		configuredURL = serverURLVal
	}
	disabled, _ := entry["disabled"].(bool)

	authHeader := extractHeaderAuthorization(entry["headers"])
	tokenMatches := true
	if expectedAuth != "" {
		tokenMatches = authHeader == expectedAuth
	}

	outdated := false
	switch {
	case disabled:
		outdated = true
	case (spec.target == TargetClaude || spec.target == TargetWorkBuddy) && strings.TrimSpace(asString(entry["type"])) != "http":
		outdated = true
	case expectedEndpoint != "" && normalizeMCPEndpoint(configuredURL) != expectedEndpoint:
		outdated = true
	case expectedAuth != "" && !tokenMatches:
		outdated = true
	case spec.target == TargetAntigravity && serverURLVal == "":
		outdated = true
	}

	detail := buildMCPStatusDetail(configuredURL, disabled, outdated, expectedEndpoint, tokenMatches, expectedAuth)
	return mcpInspection{
		Installed:     true,
		ConfiguredURL: configuredURL,
		TokenMatches:  tokenMatches,
		HasAuth:       authHeader != "",
		ServerName:    serverName,
		Disabled:      disabled,
		Outdated:      outdated,
		Detail:        detail,
	}
}

func extractHeaderAuthorization(raw any) string {
	headers, ok := raw.(map[string]any)
	if !ok {
		return ""
	}
	for k, v := range headers {
		if strings.EqualFold(strings.TrimSpace(k), "Authorization") {
			return strings.TrimSpace(asString(v))
		}
	}
	return ""
}

func asString(v any) string {
	s, ok := v.(string)
	if ok {
		return s
	}
	return ""
}

func buildMCPStatusDetail(configuredURL string, disabled, outdated bool, expectedEndpoint string, tokenMatches bool, expectedAuth string) string {
	if disabled {
		return i18n.Pick("agentflow MCP 当前处于禁用状态", "agentflow MCP is currently disabled")
	}
	if outdated {
		if expectedEndpoint != "" && normalizeMCPEndpoint(configuredURL) != expectedEndpoint {
			return i18n.Pickf("MCP 地址与当前服务端不一致（%s）", "MCP endpoint differs from current server (%s)", configuredURL)
		}
		if expectedAuth != "" && !tokenMatches {
			return i18n.Pick("MCP 鉴权密钥需更新同步", "MCP authorization token needs sync")
		}
		return i18n.Pick("MCP 配置需要更新", "MCP configuration needs update")
	}
	if configuredURL != "" {
		return i18n.Pickf("已配置 MCP (%s)", "MCP configured (%s)", configuredURL)
	}
	return i18n.Pick("已配置 MCP", "MCP configured")
}

func installMCPTarget(
	spec targetSpec,
	homeDir string,
	instOpts Options,
	endpoint string,
	apiKey string,
	dryRun bool,
) (MCPActionResult, error) {
	det := resolveTargetDetection(spec, homeDir, instOpts)
	paths := resolveMCPConfigPaths(spec, homeDir, instOpts, det)
	primary := ""
	if len(paths) > 0 {
		primary = paths[0]
	}
	res := MCPActionResult{
		Target:     spec.target,
		ConfigPath: primary,
	}

	if instOpts.RequireDetected && !det.Detected {
		err := &targetNotDetectedError{target: spec.target}
		res.Status = "not_detected"
		res.Message = err.Error()
		return res, err
	}
	if len(paths) == 0 {
		err := fmt.Errorf(i18n.Pick("无法确定 %s 的 MCP 配置路径", "unable to resolve MCP config path for %s"), spec.target)
		res.Status = "error"
		res.Message = err.Error()
		return res, err
	}

	anyChanged := false
	anyExisted := false
	firstBackup := ""

	for i, p := range paths {
		changed, existed, backupPath, err := installSingleMCPFile(spec, p, endpoint, apiKey, dryRun)
		if err != nil {
			res.ConfigPath = p
			res.Status = "error"
			res.Message = err.Error()
			return res, err
		}
		if existed {
			anyExisted = true
		}
		if changed {
			anyChanged = true
		}
		if i == 0 || (firstBackup == "" && backupPath != "") {
			if backupPath != "" {
				firstBackup = backupPath
			}
		}
	}

	if dryRun {
		res.Status = "dry-run"
		if anyChanged {
			res.Message = i18n.Pickf("将在 %s 写入 agentflow MCP 配置", "would write agentflow MCP config at %s", primary)
		} else {
			res.Message = i18n.Pick("agentflow MCP 已是最新配置", "agentflow MCP already up to date")
		}
		return res, nil
	}

	res.BackupPath = firstBackup
	switch {
	case !anyChanged:
		res.Status = "unchanged"
		res.Message = i18n.Pick("agentflow MCP 已是最新配置", "agentflow MCP already up to date")
	case anyExisted:
		res.Status = "updated"
		res.Message = i18n.Pick("已更新 agentflow MCP 配置", "updated agentflow MCP config")
	default:
		res.Status = "installed"
		res.Message = i18n.Pick("已安装 agentflow MCP 配置", "installed agentflow MCP config")
	}
	return res, nil
}

func installSingleMCPFile(spec targetSpec, cfgPath, endpoint, apiKey string, dryRun bool) (changed bool, existed bool, backupPath string, err error) {
	if spec.target == TargetCodex {
		return installCodexTOMLMCP(cfgPath, endpoint, apiKey, dryRun)
	}
	return installJSONMCP(spec, cfgPath, endpoint, apiKey, dryRun)
}

func installJSONMCP(spec targetSpec, cfgPath, endpoint, apiKey string, dryRun bool) (changed bool, existed bool, backupPath string, err error) {
	targetPath, _, err := resolveWriteTargetPath(cfgPath)
	if err != nil {
		return false, false, "", err
	}
	root, rawExisting, fileExisted, err := readConfigObject(targetPath)
	if err != nil {
		return false, fileExisted, "", err
	}

	servers, ok := root["mcpServers"].(map[string]any)
	if !ok || servers == nil {
		servers = make(map[string]any)
	}
	desired := buildDesiredJSONMCPEntry(spec.target, endpoint, apiKey)

	existingEntry, hasCanonical := servers[MCPServerName].(map[string]any)
	_, hasLegacy := servers[LegacyMCPServerName]
	if !hasLegacy && hasCanonical && jsonMCPEntryMatches(spec.target, existingEntry, endpoint, apiKey) {
		return false, fileExisted, "", nil
	}

	if dryRun {
		return true, fileExisted, "", nil
	}

	if hasLegacy {
		delete(servers, LegacyMCPServerName)
	}
	servers[MCPServerName] = desired
	root["mcpServers"] = servers

	encoded, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return false, fileExisted, "", fmt.Errorf("marshal %s: %w", cfgPath, err)
	}
	encoded = append(encoded, '\n')

	backupPath, err = atomicWriteSensitiveFile(cfgPath, encoded, rawExisting, fileExisted)
	return true, fileExisted, backupPath, err
}

func buildDesiredJSONMCPEntry(target Target, endpoint, apiKey string) map[string]any {
	entry := make(map[string]any)
	switch target {
	case TargetAntigravity:
		entry["serverUrl"] = endpoint
	case TargetCursor:
		entry["url"] = endpoint
	default: // TargetClaude, TargetWorkBuddy
		entry["type"] = "http"
		entry["url"] = endpoint
	}
	if auth := expectedAuthHeader(apiKey); auth != "" {
		entry["headers"] = map[string]any{
			"Authorization": auth,
		}
	}
	return entry
}

func jsonMCPEntryMatches(target Target, entry map[string]any, endpoint, apiKey string) bool {
	if entry == nil {
		return false
	}
	if disabled, ok := entry["disabled"].(bool); ok && disabled {
		return false
	}
	switch target {
	case TargetAntigravity:
		if normalizeMCPEndpoint(asString(entry["serverUrl"])) != endpoint {
			return false
		}
	case TargetCursor:
		if normalizeMCPEndpoint(asString(entry["url"])) != endpoint {
			return false
		}
	default:
		if strings.TrimSpace(asString(entry["type"])) != "http" {
			return false
		}
		if normalizeMCPEndpoint(asString(entry["url"])) != endpoint {
			return false
		}
	}
	expectedAuth := expectedAuthHeader(apiKey)
	gotAuth := extractHeaderAuthorization(entry["headers"])
	if expectedAuth == "" {
		return gotAuth == ""
	}
	return gotAuth == expectedAuth
}

func uninstallMCPTarget(spec targetSpec, homeDir string, instOpts Options, dryRun bool) (MCPActionResult, error) {
	det := resolveTargetDetection(spec, homeDir, instOpts)
	paths := resolveMCPConfigPaths(spec, homeDir, instOpts, det)
	if spec.target == TargetAntigravity && homeDir != "" {
		extra := filepath.Join(homeDir, ".gemini", "antigravity", "mcp_config.json")
		if pathExists(extra) {
			dup := false
			for _, p := range paths {
				if canonicalPathKey(p) == canonicalPathKey(extra) {
					dup = true
					break
				}
			}
			if !dup {
				paths = append(paths, extra)
			}
		}
	}

	primary := ""
	if len(paths) > 0 {
		primary = paths[0]
	}
	res := MCPActionResult{
		Target:     spec.target,
		ConfigPath: primary,
	}

	anyChanged := false
	anyExisted := false
	firstBackup := ""
	firstChangedPath := ""

	for i, p := range paths {
		changed, existed, backupPath, err := uninstallSingleMCPFile(spec, p, dryRun)
		if err != nil {
			if i == 0 || !errors.Is(err, os.ErrNotExist) {
				res.ConfigPath = p
				res.Status = "error"
				res.Message = err.Error()
				return res, err
			}
			continue
		}
		if existed {
			anyExisted = true
		}
		if changed {
			anyChanged = true
			if firstChangedPath == "" {
				firstChangedPath = p
			}
			if firstBackup == "" && backupPath != "" {
				firstBackup = backupPath
			}
		}
	}

	if firstChangedPath != "" {
		res.ConfigPath = firstChangedPath
	}

	if !anyChanged {
		res.Status = "not_installed"
		if !anyExisted {
			res.Message = i18n.Pick("MCP 配置文件不存在", "MCP config file does not exist")
		} else {
			res.Message = i18n.Pick("未找到 agentflow MCP 配置", "no agentflow MCP config found")
		}
		return res, nil
	}

	if dryRun {
		res.Status = "dry-run"
		res.Message = i18n.Pickf("将从 %s 移除 agentflow MCP 配置", "would remove agentflow MCP config from %s", res.ConfigPath)
		return res, nil
	}

	res.Status = "uninstalled"
	res.BackupPath = firstBackup
	res.Message = i18n.Pick("已移除 agentflow MCP 配置", "removed agentflow MCP config")
	return res, nil
}

func uninstallSingleMCPFile(spec targetSpec, cfgPath string, dryRun bool) (changed bool, existed bool, backupPath string, err error) {
	if _, statErr := os.Stat(cfgPath); errors.Is(statErr, os.ErrNotExist) {
		return false, false, "", nil
	}
	if spec.target == TargetCodex {
		return uninstallCodexTOMLMCP(cfgPath, dryRun)
	}
	return uninstallJSONMCP(cfgPath, dryRun)
}

func uninstallJSONMCP(cfgPath string, dryRun bool) (changed bool, existed bool, backupPath string, err error) {
	targetPath, _, err := resolveWriteTargetPath(cfgPath)
	if err != nil {
		return false, false, "", err
	}
	root, rawExisting, fileExisted, err := readConfigObject(targetPath)
	if err != nil || !fileExisted {
		return false, fileExisted, "", err
	}
	servers, ok := root["mcpServers"].(map[string]any)
	if !ok || servers == nil {
		return false, true, "", nil
	}

	_, hasCanonical := servers[MCPServerName]
	_, hasLegacy := servers[LegacyMCPServerName]
	if !hasCanonical && !hasLegacy {
		return false, true, "", nil
	}
	if dryRun {
		return true, true, "", nil
	}

	delete(servers, MCPServerName)
	delete(servers, LegacyMCPServerName)
	root["mcpServers"] = servers

	encoded, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return false, true, "", fmt.Errorf("marshal %s: %w", cfgPath, err)
	}
	encoded = append(encoded, '\n')
	backupPath, err = atomicWriteSensitiveFile(cfgPath, encoded, rawExisting, true)
	return true, true, backupPath, err
}

// ---- Lossless Codex config.toml MCP Helpers ----

func inspectCodexTOMLMCP(cfgPath, expectedEndpoint, expectedAuth string) mcpInspection {
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		return mcpInspection{Detail: err.Error()}
	}

	trimmed := bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	normalized := strings.ReplaceAll(string(trimmed), "\r\n", "\n")
	lines := strings.Split(normalized, "\n")

	type codexFound struct {
		url      string
		auth     string
		disabled bool
		present  bool
	}
	foundByName := map[string]*codexFound{
		MCPServerName:       {},
		LegacyMCPServerName: {},
	}

	curServer := ""
	curSubtable := ""
	for _, line := range lines {
		if isTomlArrayTableHeader(line) {
			curServer = ""
			curSubtable = ""
			continue
		}
		if parts, ok := parseTomlSectionHeader(line); ok {
			if name, isSub, subName, match := matchTargetMCPTomlSection(parts); match {
				curServer = name
				if isSub {
					curSubtable = subName
				} else {
					curSubtable = ""
				}
				foundByName[name].present = true
			} else {
				curServer = ""
				curSubtable = ""
			}
			continue
		}
		if curServer == "" {
			continue
		}
		k, rawVal, ok := parseTomlKeyRawValue(line)
		if !ok {
			continue
		}
		rec := foundByName[curServer]
		if curSubtable == "" {
			switch k {
			case "url":
				if s, sOk := parseTomlStringValue(rawVal); sOk {
					rec.url = strings.TrimSpace(s)
				}
			case "http_headers":
				if auth := extractAuthFromTomlInlineTable(rawVal); auth != "" {
					rec.auth = auth
				}
			case "enabled":
				if strings.EqualFold(strings.TrimSpace(rawVal), "false") {
					rec.disabled = true
				}
			case "disabled":
				if strings.EqualFold(strings.TrimSpace(rawVal), "true") {
					rec.disabled = true
				}
			}
		} else if curSubtable == "http_headers" {
			if strings.EqualFold(k, "Authorization") {
				if s, sOk := parseTomlStringValue(rawVal); sOk {
					rec.auth = strings.TrimSpace(s)
				}
			}
		}
	}

	var chosen *codexFound
	chosenName := ""
	for _, candidate := range []string{MCPServerName, LegacyMCPServerName} {
		if rec := foundByName[candidate]; rec != nil && rec.present {
			chosen = rec
			chosenName = candidate
			break
		}
	}
	if chosen == nil {
		return mcpInspection{
			Detail: i18n.Pick("尚未配置 agentflow MCP", "agentflow MCP not configured"),
		}
	}

	tokenMatches := true
	if expectedAuth != "" {
		tokenMatches = chosen.auth == expectedAuth
	}
	outdated := chosen.disabled ||
		(expectedEndpoint != "" && normalizeMCPEndpoint(chosen.url) != expectedEndpoint) ||
		(expectedAuth != "" && !tokenMatches)

	return mcpInspection{
		Installed:     true,
		ConfiguredURL: chosen.url,
		TokenMatches:  tokenMatches,
		HasAuth:       chosen.auth != "",
		ServerName:    chosenName,
		Disabled:      chosen.disabled,
		Outdated:      outdated,
		Detail:        buildMCPStatusDetail(chosen.url, chosen.disabled, outdated, expectedEndpoint, tokenMatches, expectedAuth),
	}
}

func installCodexTOMLMCP(cfgPath, endpoint, apiKey string, dryRun bool) (changed bool, existed bool, backupPath string, err error) {
	targetPath, _, err := resolveWriteTargetPath(cfgPath)
	if err != nil {
		return false, false, "", err
	}

	raw, err := os.ReadFile(targetPath)
	fileExisted := true
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return false, false, "", fmt.Errorf("read %s: %w", cfgPath, err)
		}
		fileExisted = false
		raw = nil
	}

	if fileExisted {
		ins := inspectCodexTOMLMCP(targetPath, endpoint, expectedAuthHeader(apiKey))
		if ins.Installed && !ins.Outdated && ins.ServerName == MCPServerName && (apiKey != "" || !ins.HasAuth) {
			// Ensure no duplicate legacy block exists.
			if !hasTomlMCPServerBlock(raw, LegacyMCPServerName) {
				return false, true, "", nil
			}
		}
	}

	if dryRun {
		return true, fileExisted, "", nil
	}

	updated := buildUpdatedCodexTOML(raw, endpoint, apiKey, true)
	backupPath, err = atomicWriteSensitiveFile(cfgPath, updated, raw, fileExisted)
	return true, fileExisted, backupPath, err
}

func uninstallCodexTOMLMCP(cfgPath string, dryRun bool) (changed bool, existed bool, backupPath string, err error) {
	targetPath, _, err := resolveWriteTargetPath(cfgPath)
	if err != nil {
		return false, false, "", err
	}
	raw, err := os.ReadFile(targetPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, false, "", nil
		}
		return false, false, "", fmt.Errorf("read %s: %w", cfgPath, err)
	}

	if !hasTomlMCPServerBlock(raw, MCPServerName) && !hasTomlMCPServerBlock(raw, LegacyMCPServerName) {
		return false, true, "", nil
	}
	if dryRun {
		return true, true, "", nil
	}

	updated := buildUpdatedCodexTOML(raw, "", "", false)
	backupPath, err = atomicWriteSensitiveFile(cfgPath, updated, raw, true)
	return true, true, backupPath, err
}

func hasTomlMCPServerBlock(raw []byte, serverName string) bool {
	trimmed := bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	normalized := strings.ReplaceAll(string(trimmed), "\r\n", "\n")
	for _, line := range strings.Split(normalized, "\n") {
		if parts, ok := parseTomlSectionHeader(line); ok {
			if name, _, _, match := matchTargetMCPTomlSection(parts); match && name == serverName {
				return true
			}
		}
	}
	return false
}

func buildUpdatedCodexTOML(raw []byte, endpoint, apiKey string, insert bool) []byte {
	newline := "\n"
	if bytes.Contains(raw, []byte("\r\n")) {
		newline = "\r\n"
	}

	trimmed := bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	normalized := strings.ReplaceAll(string(trimmed), "\r\n", "\n")
	var lines []string
	if len(bytes.TrimSpace(trimmed)) > 0 {
		lines = strings.Split(normalized, "\n")
	}

	kept := make([]string, 0, len(lines)+4)
	inTargetSection := false
	insertIdx := -1

	for _, line := range lines {
		if isTomlArrayTableHeader(line) {
			inTargetSection = false
			kept = append(kept, line)
			continue
		}
		if parts, ok := parseTomlSectionHeader(line); ok {
			if _, _, _, match := matchTargetMCPTomlSection(parts); match {
				if insertIdx < 0 {
					insertIdx = len(kept)
				}
				inTargetSection = true
				continue
			}
			inTargetSection = false
		}
		if inTargetSection {
			continue
		}
		kept = append(kept, line)
	}

	if insert {
		block := []string{
			"[mcp_servers." + MCPServerName + "]",
			"url = " + strconv.Quote(endpoint),
		}
		if auth := expectedAuthHeader(apiKey); auth != "" {
			block = append(block, fmt.Sprintf(`http_headers = { "Authorization" = %s }`, strconv.Quote(auth)))
		}

		if insertIdx >= 0 && insertIdx <= len(kept) {
			out := make([]string, 0, len(kept)+len(block)+2)
			out = append(out, kept[:insertIdx]...)
			if len(out) > 0 && strings.TrimSpace(out[len(out)-1]) != "" {
				out = append(out, "")
			}
			out = append(out, block...)
			rest := kept[insertIdx:]
			if len(rest) > 0 && strings.TrimSpace(rest[0]) != "" {
				out = append(out, "")
			}
			out = append(out, rest...)
			kept = out
		} else {
			for len(kept) > 0 && strings.TrimSpace(kept[len(kept)-1]) == "" {
				kept = kept[:len(kept)-1]
			}
			if len(kept) > 0 {
				kept = append(kept, "")
			}
			kept = append(kept, block...)
		}
	}

	// Trim trailing extra blank lines and end with a single newline when non-empty.
	for len(kept) > 0 && strings.TrimSpace(kept[len(kept)-1]) == "" {
		kept = kept[:len(kept)-1]
	}
	if len(kept) == 0 {
		return []byte{}
	}
	return []byte(strings.Join(kept, newline) + newline)
}

func stripTomlCommentRespectingQuotes(line string) string {
	var inSingle, inDouble, escaped bool
	for i := 0; i < len(line); i++ {
		ch := line[i]
		if escaped {
			escaped = false
			continue
		}
		if inDouble && ch == '\\' {
			escaped = true
			continue
		}
		if !inSingle && ch == '"' {
			inDouble = !inDouble
			continue
		}
		if !inDouble && ch == '\'' {
			inSingle = !inSingle
			continue
		}
		if !inSingle && !inDouble && ch == '#' {
			return strings.TrimSpace(line[:i])
		}
	}
	return strings.TrimSpace(line)
}

func isTomlArrayTableHeader(line string) bool {
	t := stripTomlCommentRespectingQuotes(line)
	return strings.HasPrefix(t, "[[") && strings.HasSuffix(t, "]]")
}

func parseTomlSectionHeader(line string) ([]string, bool) {
	t := stripTomlCommentRespectingQuotes(line)
	if !strings.HasPrefix(t, "[") || !strings.HasSuffix(t, "]") || strings.HasPrefix(t, "[[") {
		return nil, false
	}
	inner := strings.TrimSpace(t[1 : len(t)-1])
	if inner == "" {
		return nil, false
	}
	var parts []string
	var cur strings.Builder
	var inSingle, inDouble, escaped bool
	for i := 0; i < len(inner); i++ {
		ch := inner[i]
		if escaped {
			cur.WriteByte(ch)
			escaped = false
			continue
		}
		if inDouble && ch == '\\' {
			escaped = true
			continue
		}
		if !inSingle && ch == '"' {
			inDouble = !inDouble
			continue
		}
		if !inDouble && ch == '\'' {
			inSingle = !inSingle
			continue
		}
		if !inSingle && !inDouble && ch == '.' {
			seg := strings.TrimSpace(cur.String())
			if seg == "" {
				return nil, false
			}
			parts = append(parts, seg)
			cur.Reset()
			continue
		}
		cur.WriteByte(ch)
	}
	seg := strings.TrimSpace(cur.String())
	if seg == "" {
		return nil, false
	}
	parts = append(parts, seg)
	return parts, true
}

func matchTargetMCPTomlSection(parts []string) (serverName string, isSubtable bool, subName string, ok bool) {
	if len(parts) < 2 || parts[0] != "mcp_servers" {
		return "", false, "", false
	}
	if parts[1] != MCPServerName && parts[1] != LegacyMCPServerName {
		return "", false, "", false
	}
	if len(parts) == 2 {
		return parts[1], false, "", true
	}
	return parts[1], true, parts[2], true
}

func parseTomlKeyRawValue(line string) (key string, rawVal string, ok bool) {
	t := stripTomlCommentRespectingQuotes(line)
	if t == "" {
		return "", "", false
	}
	var inSingle, inDouble, escaped bool
	eqIdx := -1
	for i := 0; i < len(t); i++ {
		ch := t[i]
		if escaped {
			escaped = false
			continue
		}
		if inDouble && ch == '\\' {
			escaped = true
			continue
		}
		if !inSingle && ch == '"' {
			inDouble = !inDouble
			continue
		}
		if !inDouble && ch == '\'' {
			inSingle = !inSingle
			continue
		}
		if !inSingle && !inDouble && ch == '=' {
			eqIdx = i
			break
		}
	}
	if eqIdx <= 0 {
		return "", "", false
	}
	rawKey := strings.TrimSpace(t[:eqIdx])
	if k, kOk := parseTomlStringValue(rawKey); kOk {
		key = k
	} else {
		key = rawKey
	}
	rawVal = strings.TrimSpace(t[eqIdx+1:])
	return key, rawVal, key != ""
}

func parseTomlStringValue(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		if unq, err := strconv.Unquote(s); err == nil {
			return unq, true
		}
		return s[1 : len(s)-1], true
	}
	if len(s) >= 2 && s[0] == '\'' && s[len(s)-1] == '\'' {
		return s[1 : len(s)-1], true
	}
	return "", false
}

func extractAuthFromTomlInlineTable(raw string) string {
	s := strings.TrimSpace(raw)
	if !strings.HasPrefix(s, "{") || !strings.HasSuffix(s, "}") {
		return ""
	}
	inner := strings.TrimSpace(s[1 : len(s)-1])
	if inner == "" {
		return ""
	}
	var parts []string
	var cur strings.Builder
	var inSingle, inDouble, escaped bool
	for i := 0; i < len(inner); i++ {
		ch := inner[i]
		if escaped {
			cur.WriteByte(ch)
			escaped = false
			continue
		}
		if inDouble && ch == '\\' {
			cur.WriteByte(ch)
			escaped = true
			continue
		}
		if !inSingle && ch == '"' {
			inDouble = !inDouble
		} else if !inDouble && ch == '\'' {
			inSingle = !inSingle
		} else if !inSingle && !inDouble && ch == ',' {
			parts = append(parts, cur.String())
			cur.Reset()
			continue
		}
		cur.WriteByte(ch)
	}
	parts = append(parts, cur.String())

	for _, part := range parts {
		k, v, ok := parseTomlKeyRawValue(part)
		if ok && strings.EqualFold(strings.TrimSpace(k), "Authorization") {
			if val, sOk := parseTomlStringValue(v); sOk {
				return strings.TrimSpace(val)
			}
		}
	}
	return ""
}
