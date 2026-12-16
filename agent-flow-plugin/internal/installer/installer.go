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

// ErrTargetNotDetected indicates RequireDetected was set and no app or config dir was found.
var ErrTargetNotDetected = errors.New("target not detected")

type targetNotDetectedError struct {
	target Target
}

func (e *targetNotDetectedError) Error() string {
	return i18n.Pickf(
		"未检测到 %s 的应用或配置目录，请先点击「全盘扫描检测」或「指定位置」后再连接",
		"No application or config directory detected for %s. Please click \"Deep Scan\" or \"Specify Location\" first.",
		e.target,
	)
}

func (e *targetNotDetectedError) Unwrap() error {
	return ErrTargetNotDetected
}

// Target identifies a supported AI coding agent whose hook configuration can
// be managed by the installer.
type Target string

const (
	TargetClaude      Target = "claude-code"
	TargetCodex       Target = "codex"
	TargetAntigravity Target = "antigravity"
	TargetWorkBuddy   Target = "workbuddy"
	TargetCursor      Target = "cursor"
)

// Options configures Install, Uninstall, and Doctor operations.
type Options struct {
	BinaryPath       string
	HomeDir          string
	Targets          []Target
	DryRun           bool
	Overrides        map[Target]TargetOverride
	RequireDetected  bool
	EnableDiscovery  bool
	SkipAppDiscovery bool
	DeepScan         bool
	AppSearchDirs    []string
	Env              map[string]string
}

// ActionResult describes the outcome of Install or Uninstall for one target.
type ActionResult struct {
	Target     Target
	ConfigPath string
	Status     string
	BackupPath string
	Message    string
}

// DoctorItem reports the installation state and discovered locations of one target.
type DoctorItem struct {
	Target           Target
	ConfigPath       string
	ConfigPaths      []string
	AppPath          string
	Variant          string
	Detected         bool
	IsCustom         bool
	CustomAppPath    string
	CustomConfigPath string
	Installed        bool
	BinaryMissing    bool
	Detail           string
}

type layoutKind int

const (
	layoutMatcher layoutKind = iota
	layoutAntigravity
	layoutCursor
)

type targetSpec struct {
	target        Target
	relConfigPath []string
	layout        layoutKind
	topKey        string
	events        []string
}

var targetSpecs = []targetSpec{
	{
		target:        TargetClaude,
		relConfigPath: []string{".claude", "settings.json"},
		layout:        layoutMatcher,
		topKey:        "hooks",
		events:        []string{"UserPromptSubmit", "Stop"},
	},
	{
		target:        TargetCodex,
		relConfigPath: []string{".codex", "hooks.json"},
		layout:        layoutMatcher,
		topKey:        "hooks",
		events:        []string{"UserPromptSubmit", "Stop"},
	},
	{
		target:        TargetAntigravity,
		relConfigPath: []string{".gemini", "config", "hooks.json"},
		layout:        layoutAntigravity,
		topKey:        "model-reporter",
		events:        []string{"PreInvocation", "Stop"},
	},
	{
		target:        TargetWorkBuddy,
		relConfigPath: []string{".workbuddy", "settings.json"},
		layout:        layoutMatcher,
		topKey:        "hooks",
		events:        []string{"UserPromptSubmit", "Stop", "SessionEnd"},
	},
	{
		target:        TargetCursor,
		relConfigPath: []string{".cursor", "hooks.json"},
		layout:        layoutCursor,
		topKey:        "hooks",
		events:        []string{"beforeSubmitPrompt", "afterAgentResponse", "stop"},
	},
}

// AllTargets returns all supported agent targets in canonical order.
func AllTargets() []Target {
	out := make([]Target, len(targetSpecs))
	for i, spec := range targetSpecs {
		out[i] = spec.target
	}
	return out
}

// ParseTargets parses a comma-separated list of targets (or "all"/empty for all targets).
func ParseTargets(raw string) ([]Target, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.EqualFold(trimmed, "all") {
		return AllTargets(), nil
	}

	parts := strings.Split(trimmed, ",")
	seen := make(map[Target]bool, len(parts))
	out := make([]Target, 0, len(parts))

	for _, part := range parts {
		token := strings.ToLower(strings.TrimSpace(part))
		if token == "" {
			continue
		}
		if token == "all" {
			return AllTargets(), nil
		}
		t := Target(token)
		if _, ok := findSpec(t); !ok {
			return nil, fmt.Errorf(i18n.Pick("未知工具 %q（支持: claude-code, codex, antigravity, workbuddy, cursor, all）", "unknown target %q (supported: claude-code, codex, antigravity, workbuddy, cursor, all)"), token)
		}
		if !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}

	if len(out) == 0 {
		return nil, errors.New(i18n.Pick("未指定有效工具", "no valid targets specified"))
	}
	return out, nil
}

// Install merges agent-flow hook entries into each target's native config file.
func Install(opts Options) ([]ActionResult, error) {
	homeDir, targets, err := resolveBaseOptions(opts)
	if err != nil {
		return nil, err
	}
	binaryPath := resolveBinaryPath(opts.BinaryPath)

	results := make([]ActionResult, 0, len(targets))
	for _, t := range targets {
		spec, ok := findSpec(t)
		if !ok {
			return results, fmt.Errorf(i18n.Pick("未知工具 %q", "unknown target %q"), t)
		}
		res, err := installTarget(spec, homeDir, binaryPath, opts)
		results = append(results, res)
		if err != nil {
			return results, err
		}
	}
	return results, nil
}

// Uninstall removes only agent-flow hook entries from each target's config file.
func Uninstall(opts Options) ([]ActionResult, error) {
	homeDir, targets, err := resolveBaseOptions(opts)
	if err != nil {
		return nil, err
	}

	results := make([]ActionResult, 0, len(targets))
	for _, t := range targets {
		spec, ok := findSpec(t)
		if !ok {
			return results, fmt.Errorf(i18n.Pick("未知工具 %q", "unknown target %q"), t)
		}
		res, err := uninstallTarget(spec, homeDir, opts)
		results = append(results, res)
		if err != nil {
			return results, err
		}
	}
	return results, nil
}

// Doctor inspects each target's configuration and reports installation status.
func Doctor(opts Options) ([]DoctorItem, error) {
	homeDir, targets, err := resolveBaseOptions(opts)
	if err != nil {
		return nil, err
	}

	items := make([]DoctorItem, 0, len(targets))
	for _, t := range targets {
		spec, ok := findSpec(t)
		if !ok {
			return items, fmt.Errorf(i18n.Pick("未知工具 %q", "unknown target %q"), t)
		}
		items = append(items, doctorTarget(spec, homeDir, opts))
	}
	return items, nil
}

func resolveBaseOptions(opts Options) (string, []Target, error) {
	homeDir := strings.TrimSpace(opts.HomeDir)
	if homeDir == "" {
		var err error
		homeDir, err = os.UserHomeDir()
		if err != nil {
			return "", nil, fmt.Errorf(i18n.Pick("获取用户主目录失败: %w", "resolve user home dir: %w"), err)
		}
	}

	targets := opts.Targets
	if len(targets) == 0 {
		targets = AllTargets()
	} else {
		dedup := make([]Target, 0, len(targets))
		seen := make(map[Target]bool, len(targets))
		for _, t := range targets {
			norm := Target(strings.ToLower(strings.TrimSpace(string(t))))
			if _, ok := findSpec(norm); !ok {
				return "", nil, fmt.Errorf(i18n.Pick("未知工具 %q", "unknown target %q"), t)
			}
			if !seen[norm] {
				seen[norm] = true
				dedup = append(dedup, norm)
			}
		}
		targets = dedup
	}

	return homeDir, targets, nil
}

func resolveBinaryPath(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed != "" {
		return trimmed
	}
	if exe, err := os.Executable(); err == nil && strings.TrimSpace(exe) != "" {
		return exe
	}
	return "agent-flow"
}

func findSpec(t Target) (targetSpec, bool) {
	for _, spec := range targetSpecs {
		if spec.target == t {
			return spec, true
		}
	}
	return targetSpec{}, false
}

func configPathFor(homeDir string, spec targetSpec) string {
	parts := append([]string{homeDir}, spec.relConfigPath...)
	return filepath.Join(parts...)
}

func installTarget(spec targetSpec, homeDir, binaryPath string, opts Options) (ActionResult, error) {
	det := resolveTargetDetection(spec, homeDir, opts)
	cfgPaths := det.ConfigPaths
	if len(cfgPaths) == 0 {
		cfgPaths = []string{configPathFor(homeDir, spec)}
	}
	cfgPath := cfgPaths[0]
	res := ActionResult{
		Target:     spec.target,
		ConfigPath: cfgPath,
	}

	if opts.RequireDetected && !det.Detected {
		err := &targetNotDetectedError{target: spec.target}
		res.Status = "not_detected"
		res.Message = err.Error()
		return res, err
	}

	root, rawExisting, existed, err := readConfigObject(cfgPath)
	if err != nil {
		res.Status = "error"
		res.Message = err.Error()
		return res, err
	}

	changed, err := applyInstall(spec, root, binaryPath)
	if err != nil {
		res.Status = "error"
		res.Message = err.Error()
		return res, err
	}

	var extraStatus string
	if !opts.DryRun && len(cfgPaths) > 1 {
		for _, extraPath := range cfgPaths[1:] {
			secRoot, secRaw, secExisted, secErr := readConfigObject(extraPath)
			if secErr != nil {
				continue
			}
			if secChanged, secApplyErr := applyInstall(spec, secRoot, binaryPath); secApplyErr == nil && secChanged {
				if _, wErr := writeConfigObject(extraPath, secRoot, secRaw, secExisted); wErr == nil {
					if secExisted {
						extraStatus = "updated"
					} else if extraStatus == "" {
						extraStatus = "installed"
					}
				}
			}
		}
	}

	if !opts.DryRun && spec.target == TargetCodex {
		_, _ = ensureCodexHooksFeatureEnabled(filepath.Join(filepath.Dir(cfgPath), "config.toml"), false)
	}

	if !changed {
		if extraStatus != "" {
			res.Status = extraStatus
			res.Message = i18n.Pick("已同步关联配置中的 hooks", "synced secondary config hooks")
			return res, nil
		}
		res.Status = "unchanged"
		res.Message = i18n.Pick("已连接", "already installed")
		return res, nil
	}

	if opts.DryRun {
		res.Status = "dry-run"
		if existed {
			res.Message = i18n.Pickf("将更新 %s（备份于 %s.bak）", "would update %s (backup at %s.bak)", cfgPath, cfgPath)
		} else {
			res.Message = i18n.Pickf("将创建 %s", "would create %s", cfgPath)
		}
		return res, nil
	}

	backupPath, err := writeConfigObject(cfgPath, root, rawExisting, existed)
	if err != nil {
		res.Status = "error"
		res.Message = err.Error()
		return res, err
	}

	res.BackupPath = backupPath
	if existed {
		res.Status = "updated"
		res.Message = i18n.Pick("已合并写入 hooks 到现有配置", "merged hooks into existing config")
	} else {
		res.Status = "installed"
		res.Message = i18n.Pick("已创建配置并写入 hooks", "created config with hooks")
	}
	return res, nil
}

func uninstallSingleConfig(spec targetSpec, cfgPath string, dryRun bool) (changed bool, backupPath string, existed bool, err error) {
	if _, statErr := os.Stat(cfgPath); errors.Is(statErr, os.ErrNotExist) {
		return false, "", false, nil
	}
	root, rawExisting, fileExisted, err := readConfigObject(cfgPath)
	if err != nil {
		return false, "", fileExisted, err
	}
	changed, err = applyUninstall(spec, root)
	if err != nil || !changed || dryRun {
		return changed, "", fileExisted, err
	}
	backupPath, err = writeConfigObject(cfgPath, root, rawExisting, fileExisted)
	return changed, backupPath, fileExisted, err
}

func appendUniquePath(paths []string, candidate string) []string {
	c := strings.TrimSpace(candidate)
	if c == "" {
		return paths
	}
	clean := filepath.Clean(c)
	for _, p := range paths {
		if sameLocalPath(p, clean) {
			return paths
		}
	}
	return append(paths, clean)
}

func allUninstallCandidatePaths(spec targetSpec, homeDir string, det targetResolution) []string {
	var paths []string
	for _, p := range det.ConfigPaths {
		paths = appendUniquePath(paths, p)
	}
	if homeDir != "" {
		paths = appendUniquePath(paths, configPathFor(homeDir, spec))
		if spec.target == TargetWorkBuddy {
			paths = appendUniquePath(paths, filepath.Join(homeDir, ".workbuddy-ai", "settings.json"))
			paths = appendUniquePath(paths, filepath.Join(homeDir, ".workbuddy", "settings.json"))
			paths = appendUniquePath(paths, filepath.Join(homeDir, ".codebuddy", "settings.json"))
		}
	}
	return paths
}

func uninstallTarget(spec targetSpec, homeDir string, opts Options) (ActionResult, error) {
	det := resolveTargetDetection(spec, homeDir, opts)
	candidates := allUninstallCandidatePaths(spec, homeDir, det)
	primaryCfg := configPathFor(homeDir, spec)
	if len(candidates) > 0 {
		primaryCfg = candidates[0]
	}

	res := ActionResult{
		Target:     spec.target,
		ConfigPath: primaryCfg,
	}

	anyChanged := false
	anyExisted := false
	firstBackup := ""
	firstChangedPath := ""

	for i, cfgPath := range candidates {
		changed, backupPath, existed, err := uninstallSingleConfig(spec, cfgPath, opts.DryRun)
		if err != nil {
			if i == 0 || !errors.Is(err, os.ErrNotExist) {
				res.ConfigPath = cfgPath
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
				firstChangedPath = cfgPath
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
			res.Message = i18n.Pick("配置文件不存在", "config file does not exist")
		} else {
			res.Message = i18n.Pick("未找到 agent-flow hooks 配置", "no agent-flow hooks found")
		}
		return res, nil
	}

	if opts.DryRun {
		res.Status = "dry-run"
		res.Message = i18n.Pickf("将从 %s 移除 agent-flow hooks（备份于 %s.bak）", "would remove agent-flow hooks from %s (backup at %s.bak)", res.ConfigPath, res.ConfigPath)
		return res, nil
	}

	res.Status = "uninstalled"
	res.BackupPath = firstBackup
	res.Message = i18n.Pick("已移除 agent-flow hooks", "removed agent-flow hooks")
	return res, nil
}

func doctorSingleConfig(spec targetSpec, cfgPath string) (DoctorItem, bool) {
	item := DoctorItem{
		Target:     spec.target,
		ConfigPath: cfgPath,
	}

	if _, err := os.Stat(cfgPath); errors.Is(err, os.ErrNotExist) {
		item.Detail = i18n.Pick("未找到配置文件", "config file not found")
		return item, true
	}

	root, _, _, err := readConfigObject(cfgPath)
	if err != nil {
		item.Detail = err.Error()
		return item, false
	}

	missing, binaries, err := inspectTarget(spec, root)
	if err != nil {
		item.Detail = err.Error()
		return item, false
	}

	if len(missing) == len(spec.events) {
		item.Detail = i18n.Pick("尚未配置 agent-flow hooks", "agent-flow hooks not configured")
		return item, false
	}
	if len(missing) > 0 {
		item.Detail = i18n.Pickf("缺少以下事件的 hooks：%s", "missing hooks for events: %s", strings.Join(missing, ", "))
		return item, false
	}

	item.Installed = true
	if spec.layout == layoutCursor && !hasValidCursorVersion(root) {
		item.Installed = false
		item.Detail = i18n.Pick("已配置 cursor hooks，但顶层 version < 1 或格式无效", "cursor hooks configured but top-level version < 1 or invalid")
		return item, false
	}

	binSummary := strings.Join(binaries, ", ")
	missingBins := missingBinaryPaths(binaries)
	if len(missingBins) > 0 {
		item.BinaryMissing = true
		item.Detail = i18n.Pickf("已配置全部 %d 个 hooks（警告：未找到可执行文件：%s）", "all %d hooks configured (warning: binary not found: %s)", len(spec.events), strings.Join(missingBins, ", "))
		return item, false
	}
	if binSummary != "" {
		item.Detail = i18n.Pickf("已配置全部 %d 个 hooks（可执行文件：%s）", "all %d hooks configured (binary: %s)", len(spec.events), binSummary)
		return item, false
	}
	item.Detail = i18n.Pickf("已配置全部 %d 个 hooks", "all %d hooks configured", len(spec.events))
	return item, false
}

func doctorTarget(spec targetSpec, homeDir string, opts Options) DoctorItem {
	det := resolveTargetDetection(spec, homeDir, opts)
	checkPaths := allUninstallCandidatePaths(spec, homeDir, det)
	if len(checkPaths) == 0 {
		checkPaths = []string{configPathFor(homeDir, spec)}
	}

	decorate := func(it DoctorItem) DoctorItem {
		it.ConfigPaths = det.ConfigPaths
		it.AppPath = det.AppPath
		it.Variant = det.Variant
		it.Detected = det.Detected || it.Installed
		it.IsCustom = det.IsCustom
		it.CustomAppPath = det.CustomAppPath
		it.CustomConfigPath = det.CustomConfigPath
		return it
	}

	primary, primaryNotFound := doctorSingleConfig(spec, checkPaths[0])
	if primary.Installed {
		return decorate(primary)
	}
	for _, candidate := range checkPaths[1:] {
		if !pathExists(candidate) {
			continue
		}
		alt, _ := doctorSingleConfig(spec, candidate)
		if alt.Installed {
			return decorate(alt)
		}
	}
	// If primary file doesn't exist yet, still surface error/detail from primary (or malformed file if found).
	if primaryNotFound {
		for _, candidate := range checkPaths[1:] {
			if pathExists(candidate) {
				alt, _ := doctorSingleConfig(spec, candidate)
				return decorate(alt)
			}
		}
	}
	return decorate(primary)
}

func applyInstall(spec targetSpec, root map[string]any, binaryPath string) (bool, error) {
	changed := false

	if spec.layout == layoutCursor {
		if ensureCursorVersion(root) {
			changed = true
		}
	}

	section, err := ensureObjectField(root, spec.topKey)
	if err != nil {
		return false, err
	}

	for _, event := range spec.events {
		cmd := formatHookCommand(binaryPath, spec.target, event)
		arr, err := getSliceField(section, event)
		if err != nil {
			return false, fmt.Errorf("%s.%s: %w", spec.topKey, event, err)
		}

		var (
			updated  []any
			evChange bool
		)
		switch spec.layout {
		case layoutMatcher:
			updated, evChange, err = upsertMatcherHook(arr, spec.target, event, cmd)
		case layoutAntigravity:
			updated, evChange, err = upsertFlatHook(arr, spec.target, event, cmd, true)
		case layoutCursor:
			updated, evChange, err = upsertFlatHook(arr, spec.target, event, cmd, false)
		}
		if err != nil {
			return false, fmt.Errorf("%s.%s: %w", spec.topKey, event, err)
		}
		if evChange {
			changed = true
		}
		section[event] = updated
	}

	root[spec.topKey] = section
	return changed, nil
}

func applyUninstall(spec targetSpec, root map[string]any) (bool, error) {
	rawSection, ok := root[spec.topKey]
	if !ok || rawSection == nil {
		return false, nil
	}
	section, ok := rawSection.(map[string]any)
	if !ok {
		return false, fmt.Errorf("expected %q to be a JSON object", spec.topKey)
	}

	changed := false
	for _, event := range spec.events {
		rawArr, exists := section[event]
		if !exists || rawArr == nil {
			continue
		}
		arr, ok := rawArr.([]any)
		if !ok {
			return false, fmt.Errorf("%s.%s: expected JSON array", spec.topKey, event)
		}

		var (
			updated  []any
			evChange bool
			err      error
		)
		switch spec.layout {
		case layoutMatcher:
			updated, evChange, err = removeMatcherHook(arr, spec.target, event)
		case layoutAntigravity, layoutCursor:
			updated, evChange, err = removeFlatHook(arr, spec.target, event)
		}
		if err != nil {
			return false, fmt.Errorf("%s.%s: %w", spec.topKey, event, err)
		}
		if evChange {
			changed = true
			if len(updated) == 0 {
				delete(section, event)
			} else {
				section[event] = updated
			}
		}
	}

	if changed {
		if len(section) == 0 {
			delete(root, spec.topKey)
		} else {
			root[spec.topKey] = section
		}
	}
	return changed, nil
}

func inspectTarget(spec targetSpec, root map[string]any) (missing []string, binaries []string, err error) {
	rawSection, ok := root[spec.topKey]
	if !ok || rawSection == nil {
		return append([]string(nil), spec.events...), nil, nil
	}
	section, ok := rawSection.(map[string]any)
	if !ok {
		return nil, nil, fmt.Errorf("expected %q to be a JSON object", spec.topKey)
	}

	seenBin := make(map[string]bool)
	for _, event := range spec.events {
		rawArr, exists := section[event]
		if !exists || rawArr == nil {
			missing = append(missing, event)
			continue
		}
		arr, ok := rawArr.([]any)
		if !ok {
			return nil, nil, fmt.Errorf("%s.%s: expected JSON array", spec.topKey, event)
		}

		var foundCmd string
		switch spec.layout {
		case layoutMatcher:
			foundCmd = findMatcherHookCommand(arr, spec.target, event)
		case layoutAntigravity, layoutCursor:
			foundCmd = findFlatHookCommand(arr, spec.target, event)
		}
		if foundCmd == "" {
			missing = append(missing, event)
			continue
		}
		bin, _, _, _ := parseAgentFlowHookCommand(foundCmd)
		if bin != "" && !seenBin[bin] {
			seenBin[bin] = true
			binaries = append(binaries, bin)
		}
	}
	return missing, binaries, nil
}

func upsertMatcherHook(arr []any, target Target, event, cmd string) ([]any, bool, error) {
	out := make([]any, 0, len(arr)+1)
	found := false
	changed := false

	for _, rawEntry := range arr {
		entry, ok := rawEntry.(map[string]any)
		if !ok {
			out = append(out, rawEntry)
			continue
		}
		rawHooks, hasHooks := entry["hooks"]
		if !hasHooks {
			out = append(out, rawEntry)
			continue
		}
		hooksSlice, ok := rawHooks.([]any)
		if !ok {
			out = append(out, rawEntry)
			continue
		}

		newHooks := make([]any, 0, len(hooksSlice))
		entryRemoved := false
		entryUpdated := false
		for _, rawHook := range hooksSlice {
			hookObj, ok := rawHook.(map[string]any)
			if !ok {
				newHooks = append(newHooks, rawHook)
				continue
			}
			existingCmd, _ := hookObj["command"].(string)
			if isAgentFlowCommand(existingCmd, target, event) {
				if !found {
					found = true
					existingType, _ := hookObj["type"].(string)
					if existingCmd != cmd || existingType != "command" {
						cloned := cloneMap(hookObj)
						cloned["type"] = "command"
						cloned["command"] = cmd
						newHooks = append(newHooks, cloned)
						changed = true
						entryUpdated = true
					} else {
						newHooks = append(newHooks, hookObj)
					}
				} else {
					// Deduplicate extra agent-flow entries for the same event.
					changed = true
					entryRemoved = true
				}
				continue
			}
			newHooks = append(newHooks, rawHook)
		}

		if entryRemoved && len(newHooks) == 0 {
			continue
		}
		if entryRemoved || entryUpdated {
			clonedEntry := cloneMap(entry)
			clonedEntry["hooks"] = newHooks
			if target == TargetCodex {
				if m, ok := clonedEntry["matcher"].(string); ok && strings.TrimSpace(m) == "" {
					delete(clonedEntry, "matcher")
				}
			}
			out = append(out, clonedEntry)
		} else if target == TargetCodex && found {
			if m, ok := entry["matcher"].(string); ok && strings.TrimSpace(m) == "" {
				clonedEntry := cloneMap(entry)
				delete(clonedEntry, "matcher")
				out = append(out, clonedEntry)
				changed = true
				continue
			}
			out = append(out, rawEntry)
		} else {
			out = append(out, rawEntry)
		}
	}

	if !found {
		group := map[string]any{
			"hooks": []any{
				map[string]any{
					"type":    "command",
					"command": cmd,
				},
			},
		}
		if target != TargetCodex {
			group["matcher"] = ""
		}
		out = append(out, group)
		changed = true
	}

	return out, changed, nil
}

func removeMatcherHook(arr []any, target Target, event string) ([]any, bool, error) {
	out := make([]any, 0, len(arr))
	changed := false

	for _, rawEntry := range arr {
		entry, ok := rawEntry.(map[string]any)
		if !ok {
			out = append(out, rawEntry)
			continue
		}
		rawHooks, hasHooks := entry["hooks"]
		if !hasHooks {
			out = append(out, rawEntry)
			continue
		}
		hooksSlice, ok := rawHooks.([]any)
		if !ok {
			out = append(out, rawEntry)
			continue
		}

		newHooks := make([]any, 0, len(hooksSlice))
		removedHere := false
		for _, rawHook := range hooksSlice {
			hookObj, ok := rawHook.(map[string]any)
			if ok {
				if existingCmd, _ := hookObj["command"].(string); isAgentFlowCommand(existingCmd, target, event) {
					removedHere = true
					changed = true
					continue
				}
			}
			newHooks = append(newHooks, rawHook)
		}

		if removedHere {
			if len(newHooks) == 0 {
				continue
			}
			clonedEntry := cloneMap(entry)
			clonedEntry["hooks"] = newHooks
			out = append(out, clonedEntry)
			continue
		}
		out = append(out, rawEntry)
	}

	return out, changed, nil
}

func findMatcherHookCommand(arr []any, target Target, event string) string {
	for _, rawEntry := range arr {
		entry, ok := rawEntry.(map[string]any)
		if !ok {
			continue
		}
		hooksSlice, ok := entry["hooks"].([]any)
		if !ok {
			continue
		}
		for _, rawHook := range hooksSlice {
			hookObj, ok := rawHook.(map[string]any)
			if !ok {
				continue
			}
			cmd, _ := hookObj["command"].(string)
			if isAgentFlowCommand(cmd, target, event) {
				return cmd
			}
		}
	}
	return ""
}

func upsertFlatHook(arr []any, target Target, event, cmd string, includeType bool) ([]any, bool, error) {
	out := make([]any, 0, len(arr)+1)
	found := false
	changed := false

	for _, rawItem := range arr {
		item, ok := rawItem.(map[string]any)
		if !ok {
			out = append(out, rawItem)
			continue
		}
		existingCmd, _ := item["command"].(string)
		if isAgentFlowCommand(existingCmd, target, event) {
			if !found {
				found = true
				existingType, _ := item["type"].(string)
				needsUpdate := existingCmd != cmd || (includeType && existingType != "command")
				if needsUpdate {
					cloned := cloneMap(item)
					if includeType {
						cloned["type"] = "command"
					}
					cloned["command"] = cmd
					out = append(out, cloned)
					changed = true
				} else {
					out = append(out, item)
				}
			} else {
				changed = true
			}
			continue
		}
		out = append(out, rawItem)
	}

	if !found {
		entry := map[string]any{
			"command": cmd,
		}
		if includeType {
			entry["type"] = "command"
		}
		out = append(out, entry)
		changed = true
	}

	return out, changed, nil
}

func removeFlatHook(arr []any, target Target, event string) ([]any, bool, error) {
	out := make([]any, 0, len(arr))
	changed := false

	for _, rawItem := range arr {
		item, ok := rawItem.(map[string]any)
		if ok {
			if existingCmd, _ := item["command"].(string); isAgentFlowCommand(existingCmd, target, event) {
				changed = true
				continue
			}
		}
		out = append(out, rawItem)
	}

	return out, changed, nil
}

func findFlatHookCommand(arr []any, target Target, event string) string {
	for _, rawItem := range arr {
		item, ok := rawItem.(map[string]any)
		if !ok {
			continue
		}
		cmd, _ := item["command"].(string)
		if isAgentFlowCommand(cmd, target, event) {
			return cmd
		}
	}
	return ""
}

func ensureCursorVersion(root map[string]any) bool {
	if hasValidCursorVersion(root) {
		return false
	}
	root["version"] = 1
	return true
}

func hasValidCursorVersion(root map[string]any) bool {
	raw, exists := root["version"]
	if !exists || raw == nil {
		return false
	}
	switch v := raw.(type) {
	case json.Number:
		if i, err := v.Int64(); err == nil {
			return i >= 1
		}
		if f, err := v.Float64(); err == nil {
			return f >= 1
		}
		return false
	case float64:
		return v >= 1
	case int:
		return v >= 1
	case int64:
		return v >= 1
	default:
		return false
	}
}

func ensureObjectField(parent map[string]any, key string) (map[string]any, error) {
	raw, exists := parent[key]
	if !exists || raw == nil {
		return make(map[string]any), nil
	}
	obj, ok := raw.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("expected %q to be a JSON object", key)
	}
	return obj, nil
}

func getSliceField(parent map[string]any, key string) ([]any, error) {
	raw, exists := parent[key]
	if !exists || raw == nil {
		return nil, nil
	}
	arr, ok := raw.([]any)
	if !ok {
		return nil, fmt.Errorf("expected JSON array")
	}
	return arr, nil
}

func isWindowsFilePath(p string) bool {
	trimmed := strings.TrimSpace(p)
	if len(trimmed) >= 2 && ((trimmed[0] >= 'a' && trimmed[0] <= 'z') || (trimmed[0] >= 'A' && trimmed[0] <= 'Z')) && trimmed[1] == ':' {
		return true
	}
	if strings.HasPrefix(trimmed, `\\`) {
		return true
	}
	return runtime.GOOS == "windows" && strings.Contains(trimmed, `\`)
}

func formatHookCommand(binaryPath string, target Target, event string) string {
	if isWindowsFilePath(binaryPath) {
		switch target {
		case TargetClaude, TargetWorkBuddy:
			slashBin := strings.ReplaceAll(binaryPath, `\`, `/`)
			if strings.ContainsAny(slashBin, " \t") {
				return fmt.Sprintf(`"%s" hook --agent %s --event %s`, slashBin, target, event)
			}
			return fmt.Sprintf(`%s hook --agent %s --event %s`, slashBin, target, event)
		case TargetCursor:
			slashBin := strings.ReplaceAll(binaryPath, `\`, `/`)
			if strings.ContainsAny(slashBin, " \t") {
				psSafe := strings.ReplaceAll(slashBin, `'`, `''`)
				return fmt.Sprintf(`powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "& '%s' hook --agent %s --event %s"`, psSafe, target, event)
			}
			return fmt.Sprintf(`%s hook --agent %s --event %s`, slashBin, target, event)
		default:
			winBin := strings.ReplaceAll(binaryPath, `/`, `\`)
			if strings.ContainsAny(winBin, " \t") {
				return fmt.Sprintf(`"%s" hook --agent %s --event %s`, winBin, target, event)
			}
			return fmt.Sprintf(`%s hook --agent %s --event %s`, winBin, target, event)
		}
	}

	quotedBin := binaryPath
	if strings.ContainsAny(binaryPath, " \t") {
		quotedBin = strconv.Quote(binaryPath)
	}
	return fmt.Sprintf("%s hook --agent %s --event %s", quotedBin, target, event)
}

func parseAgentFlowHookCommand(cmd string) (binPath, gotAgent, gotEvent string, ok bool) {
	trimmed := strings.TrimSpace(cmd)
	if trimmed == "" {
		return "", "", "", false
	}

	// Unwrap PowerShell invocation wrapper generated for spaced Windows Cursor paths:
	// powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "& 'C:/...' hook --agent cursor --event ..."
	if strings.HasPrefix(strings.ToLower(trimmed), "powershell") {
		lower := strings.ToLower(trimmed)
		if idx := strings.Index(lower, "-command"); idx >= 0 {
			after := strings.TrimSpace(trimmed[idx+len("-command"):])
			if len(after) >= 2 && after[0] == '"' && after[len(after)-1] == '"' {
				after = strings.TrimSpace(after[1 : len(after)-1])
			}
			if strings.HasPrefix(after, "&") {
				trimmed = strings.TrimSpace(after[1:])
			}
		}
	}

	bin, rest := splitLeadingToken(trimmed)
	fields := strings.Fields(rest)
	if len(fields) < 5 || fields[0] != "hook" {
		return "", "", "", false
	}
	for i := 1; i+1 < len(fields); i++ {
		switch fields[i] {
		case "--agent":
			gotAgent = fields[i+1]
		case "--event":
			gotEvent = fields[i+1]
		}
	}
	if gotAgent == "" || gotEvent == "" {
		return "", "", "", false
	}
	return bin, gotAgent, gotEvent, true
}

func isAgentFlowCommand(cmd string, target Target, event string) bool {
	_, gotAgent, gotEvent, ok := parseAgentFlowHookCommand(cmd)
	return ok && gotAgent == string(target) && gotEvent == event
}

func splitLeadingToken(cmd string) (string, string) {
	s := strings.TrimSpace(cmd)
	if s == "" {
		return "", ""
	}
	if s[0] == '"' || s[0] == '\'' {
		quote := s[0]
		if quote == '\'' {
			for i := 1; i < len(s); i++ {
				if s[i] == '\'' {
					if i+1 < len(s) && s[i+1] == '\'' {
						i++
						continue
					}
					token := strings.ReplaceAll(s[1:i], `''`, `'`)
					return token, strings.TrimSpace(s[i+1:])
				}
			}
			return s, ""
		}
		if isWindowsFilePath(s[1:]) {
			if end := strings.IndexByte(s[1:], '"'); end >= 0 {
				return s[1 : 1+end], strings.TrimSpace(s[2+end:])
			}
		}
		escaped := false
		for i := 1; i < len(s); i++ {
			if escaped {
				escaped = false
				continue
			}
			if quote == '"' && s[i] == '\\' {
				escaped = true
				continue
			}
			if s[i] == quote {
				token := s[1:i]
				if quote == '"' {
					if unq, err := strconv.Unquote(s[:i+1]); err == nil {
						token = unq
					}
				}
				return token, strings.TrimSpace(s[i+1:])
			}
		}
		return s, ""
	}
	idx := strings.IndexAny(s, " \t")
	if idx < 0 {
		return s, ""
	}
	return s[:idx], strings.TrimSpace(s[idx+1:])
}

func missingBinaryPaths(binaries []string) []string {
	var missing []string
	for _, bin := range binaries {
		if bin == "" {
			continue
		}
		// Skip bare command names resolved via PATH; only stat explicit paths.
		if !strings.ContainsAny(bin, `/\`) {
			continue
		}
		if _, err := os.Stat(bin); err != nil {
			missing = append(missing, bin)
		}
	}
	return missing
}

func readConfigObject(cfgPath string) (map[string]any, []byte, bool, error) {
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return make(map[string]any), nil, false, nil
		}
		return nil, nil, false, fmt.Errorf("read %s: %w", cfgPath, err)
	}

	trimmed := bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	trimmed = bytes.TrimSpace(trimmed)
	if len(trimmed) == 0 {
		return make(map[string]any), raw, true, nil
	}

	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()

	var root map[string]any
	if err := dec.Decode(&root); err != nil {
		return nil, raw, true, fmt.Errorf("parse %s: %w", cfgPath, err)
	}
	if root == nil {
		root = make(map[string]any)
	}
	return root, raw, true, nil
}

func writeConfigObject(cfgPath string, root map[string]any, rawExisting []byte, existed bool) (string, error) {
	dir := filepath.Dir(cfgPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", fmt.Errorf("create dir %s: %w", dir, err)
	}

	backupPath := ""
	perm := os.FileMode(0o644)
	if existed {
		if info, err := os.Stat(cfgPath); err == nil {
			perm = info.Mode().Perm()
		}
		backupPath = cfgPath + ".bak"
		if err := os.WriteFile(backupPath, rawExisting, perm); err != nil {
			return "", fmt.Errorf("write backup %s: %w", backupPath, err)
		}
	}

	encoded, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return "", fmt.Errorf("marshal %s: %w", cfgPath, err)
	}
	encoded = append(encoded, '\n')

	if err := os.WriteFile(cfgPath, encoded, perm); err != nil {
		return backupPath, fmt.Errorf("write %s: %w", cfgPath, err)
	}
	return backupPath, nil
}

func cloneMap(src map[string]any) map[string]any {
	dst := make(map[string]any, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}
