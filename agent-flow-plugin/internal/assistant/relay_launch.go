package assistant

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/i18n"
	"modelreporter/agent-flow/internal/installer"
)

// RelayLaunchTarget describes one AI agent target available for one-click relay continuation.
type RelayLaunchTarget struct {
	ID                EngineID `json:"id"`
	Name              string   `json:"name"`
	CLIAvailable      bool     `json:"cli_available"`
	CLIPath           string   `json:"cli_path,omitempty"`
	IDEAvailable      bool     `json:"ide_available"`
	IDEPath           string   `json:"ide_path,omitempty"`
	Available         bool     `json:"available"`
	SupportsPromptArg bool     `json:"supports_prompt_arg"`
	DefaultMode       string   `json:"default_mode"` // "cli" | "ide"
	MCPConfigured     bool     `json:"mcp_configured"`
	MCPStatus         string   `json:"mcp_status"`
}

// RelayLaunchRequest configures launching a target AI agent to continue a shared relay.
type RelayLaunchRequest struct {
	Agent            EngineID
	Mode             string // "auto" | "cli" | "ide"
	ProjectDir       string
	CreateDir        bool
	WriteHandoffFile bool
	GitInit          bool
	Prompt           string
	ShareID          string
	Title            string
	DetectedAppPath  string
	UserHome         string
	HomeDir          string
}

// RelayLaunchResult describes the executed relay continuation launch.
type RelayLaunchResult struct {
	Agent          EngineID `json:"agent"`
	AgentName      string   `json:"agent_name"`
	Mode           string   `json:"mode"` // "cli" | "ide"
	Launcher       string   `json:"launcher"`
	ProjectDir     string   `json:"project_dir,omitempty"`
	DirCreated     bool     `json:"dir_created,omitempty"`
	HandoffFile    string   `json:"handoff_file,omitempty"`
	GitInitialized bool     `json:"git_initialized,omitempty"`
	PromptFile     string   `json:"prompt_file,omitempty"`
	PromptInjected bool     `json:"prompt_injected"`
	ScriptPath     string   `json:"script_path,omitempty"`
}

// Replaceable in tests.
var (
	relayOpenTerminalFn = openTerminalWithScript
	relayOpenIDEFn      = openRelayIDEApp
)

// DetectRelayLaunchTargets probes local CLI executables, IDE app bundles, and MCP status for all 5 agents.
func DetectRelayLaunchTargets(userHome string, mcpItems []installer.MCPStatusItem, hookItems []installer.DoctorItem) []RelayLaunchTarget {
	mcpByID := make(map[EngineID]installer.MCPStatusItem, len(mcpItems))
	for _, it := range mcpItems {
		mcpByID[NormalizeEngineID(string(it.Target))] = it
	}
	hookByID := make(map[EngineID]installer.DoctorItem, len(hookItems))
	for _, it := range hookItems {
		hookByID[NormalizeEngineID(string(it.Target))] = it
	}

	out := make([]RelayLaunchTarget, 0, len(AllEngines))
	for _, id := range AllEngines {
		cliPath := FindEngineBinary(id, userHome)
		cliAvail := cliPath != ""
		idePath := findRelayIDEBinaryOrApp(id, userHome, hookByID[id].AppPath)
		ideAvail := idePath != ""

		supportsPrompt := relaySupportsPromptArg(id)
		defaultMode := "cli"
		if id == EngineCursor && ideAvail && !cliAvail {
			defaultMode = "ide"
		} else if id == EngineAntigravity && ideAvail && !cliAvail {
			defaultMode = "ide"
		} else if !cliAvail && ideAvail {
			defaultMode = "ide"
		}

		mcpSt := mcpByID[id]
		mcpStatus := mcpSt.Status
		if mcpStatus == "" {
			mcpStatus = installer.MCPStatusNotInstalled
		}

		out = append(out, RelayLaunchTarget{
			ID:                id,
			Name:              EngineDisplayName(id),
			CLIAvailable:      cliAvail,
			CLIPath:           cliPath,
			IDEAvailable:      ideAvail,
			IDEPath:           idePath,
			Available:         cliAvail || ideAvail,
			SupportsPromptArg: supportsPrompt && cliAvail,
			DefaultMode:       defaultMode,
			MCPConfigured:     mcpStatus == installer.MCPStatusConfigured,
			MCPStatus:         mcpStatus,
		})
	}
	return out
}

func relaySupportsPromptArg(id EngineID) bool {
	switch NormalizeEngineID(string(id)) {
	case EngineClaude, EngineCodex, EngineCursor, EngineWorkBuddy:
		return true
	default:
		return false
	}
}

func findRelayIDEBinaryOrApp(id EngineID, userHome, detectedAppPath string) string {
	switch id {
	case EngineCursor:
		if p := lookupExecutable("cursor", commonBinDirs(userHome)); p != "" {
			return p
		}
		if detectedAppPath != "" && pathExistsLocal(detectedAppPath) {
			return detectedAppPath
		}
		return findMacOSAppBundle("Cursor.app", userHome)
	case EngineAntigravity:
		if p := FindEngineBinary(EngineAntigravity, userHome); p != "" {
			return p
		}
		if detectedAppPath != "" && pathExistsLocal(detectedAppPath) {
			return detectedAppPath
		}
		return findMacOSAppBundle("Antigravity.app", userHome)
	case EngineWorkBuddy:
		if detectedAppPath != "" && pathExistsLocal(detectedAppPath) {
			return detectedAppPath
		}
		for _, appName := range []string{"WorkBuddy AI.app", "WorkBuddy.app", "CodeBuddy.app"} {
			if p := findMacOSAppBundle(appName, userHome); p != "" {
				return p
			}
		}
	case EngineClaude:
		if detectedAppPath != "" && pathExistsLocal(detectedAppPath) && strings.HasSuffix(strings.ToLower(detectedAppPath), ".app") {
			return detectedAppPath
		}
	}
	if runtime.GOOS == "windows" {
		localAppData := os.Getenv("LOCALAPPDATA")
		if localAppData == "" && userHome != "" {
			localAppData = filepath.Join(userHome, "AppData", "Local")
		}
		if localAppData != "" {
			var relCandidates []string
			switch id {
			case EngineCursor:
				relCandidates = []string{filepath.Join("Programs", "cursor", "Cursor.exe")}
			case EngineAntigravity:
				relCandidates = []string{filepath.Join("Programs", "Antigravity", "Antigravity.exe")}
			case EngineWorkBuddy:
				relCandidates = []string{
					filepath.Join("Programs", "WorkBuddy AI", "WorkBuddy AI.exe"),
					filepath.Join("Programs", "WorkBuddy", "WorkBuddy.exe"),
					filepath.Join("Programs", "CodeBuddy", "CodeBuddy.exe"),
				}
			}
			for _, rel := range relCandidates {
				p := filepath.Join(localAppData, rel)
				if pathExistsLocal(p) {
					return p
				}
			}
		}
	}
	return ""
}

func findMacOSAppBundle(appName, userHome string) string {
	if runtime.GOOS != "darwin" {
		return ""
	}
	candidates := []string{
		filepath.Join("/Applications", appName),
	}
	if userHome != "" {
		candidates = append(candidates, filepath.Join(userHome, "Applications", appName))
	}
	for _, p := range candidates {
		if st, err := os.Stat(p); err == nil && st.IsDir() {
			return p
		}
	}
	return ""
}

func pathExistsLocal(p string) bool {
	if strings.TrimSpace(p) == "" {
		return false
	}
	_, err := os.Stat(p)
	return err == nil
}

// LaunchRelayTarget writes the relay prompt to a 0600 temp file and opens the chosen AI agent
// (CLI in native terminal or IDE app window) at ProjectDir so the user can continue seamlessly.
func LaunchRelayTarget(ctx context.Context, req RelayLaunchRequest) (RelayLaunchResult, error) {
	agent := NormalizeEngineID(string(req.Agent))
	if !IsValidEngine(agent) {
		return RelayLaunchResult{}, fmt.Errorf(i18n.Pick("不支持的目标 AI 工具: %s", "unsupported target AI tool: %s"), req.Agent)
	}

	projectDir := strings.TrimSpace(req.ProjectDir)
	if projectDir == "" {
		return RelayLaunchResult{}, fmt.Errorf(i18n.Pick("请先选择或新建目标项目文件夹后再启动续跑", "please select or create a target project directory before launching"))
	}
	if projectDir == "~" || strings.HasPrefix(projectDir, "~/") || strings.HasPrefix(projectDir, `~\`) {
		baseHome := strings.TrimSpace(req.UserHome)
		if baseHome == "" {
			if h, hErr := os.UserHomeDir(); hErr == nil {
				baseHome = h
			}
		}
		if baseHome != "" {
			rel := strings.TrimPrefix(projectDir, "~")
			rel = strings.TrimLeft(rel, `/\`)
			if rel == "" {
				projectDir = baseHome
			} else {
				projectDir = filepath.Join(baseHome, filepath.FromSlash(strings.ReplaceAll(rel, `\`, "/")))
			}
		}
	}
	if cleaned, err := filepath.Abs(projectDir); err == nil {
		projectDir = cleaned
	}

	dirCreated := false
	st, statErr := os.Stat(projectDir)
	if statErr != nil {
		if os.IsNotExist(statErr) && req.CreateDir {
			if mkErr := os.MkdirAll(projectDir, 0o755); mkErr != nil {
				return RelayLaunchResult{}, fmt.Errorf(i18n.Pick("创建目标项目目录失败: %w", "failed to create target project directory: %w"), mkErr)
			}
			dirCreated = true
		} else {
			return RelayLaunchResult{}, fmt.Errorf(i18n.Pick("指定的项目目录不存在: %s（可勾选自动创建或重新选择）", "project directory does not exist: %s (enable auto-create or choose another folder)"), projectDir)
		}
	} else if !st.IsDir() {
		return RelayLaunchResult{}, fmt.Errorf(i18n.Pick("指定路径不是文件夹: %s", "specified path is not a directory: %s"), projectDir)
	}

	gitInitialized := false
	if req.GitInit && !pathExistsLocal(filepath.Join(projectDir, ".git")) {
		if gitBin, gErr := exec.LookPath("git"); gErr == nil && gitBin != "" {
			if cmdErr := exec.CommandContext(ctx, gitBin, "init", projectDir).Run(); cmdErr == nil {
				gitInitialized = true
			}
		}
	}

	tmpDir := resolveRelayPromptDir(req.HomeDir)
	if err := os.MkdirAll(tmpDir, 0o700); err != nil {
		tmpDir = os.TempDir()
	}
	cleanupStaleRelayFiles(tmpDir)

	promptText := strings.TrimSpace(req.Prompt)
	promptFile := ""
	if promptText != "" {
		safeShare := sanitizeFileToken(req.ShareID)
		promptFile = filepath.Join(tmpDir, fmt.Sprintf("relay-%s-%d.prompt.txt", safeShare, time.Now().UnixNano()))
		if err := os.WriteFile(promptFile, []byte(promptText+"\n"), 0o600); err != nil {
			return RelayLaunchResult{}, fmt.Errorf(i18n.Pick("写入接力提示词文件失败: %w", "failed to write relay prompt file: %w"), err)
		}
	}

	handoffFile := ""
	if req.WriteHandoffFile && promptText != "" {
		afDir := filepath.Join(projectDir, ".agentflow")
		if mkErr := os.MkdirAll(afDir, 0o700); mkErr == nil {
			targetDoc := filepath.Join(afDir, "relay-handoff.md")
			docTitle := strings.TrimSpace(req.Title)
			if docTitle == "" {
				docTitle = "AgentFlow Relay Handoff"
			}
			var doc strings.Builder
			doc.WriteString("# " + docTitle + "\n\n")
			if strings.TrimSpace(req.ShareID) != "" {
				doc.WriteString("- Share ID: `" + strings.TrimSpace(req.ShareID) + "`\n")
			}
			doc.WriteString("- Project Dir: `" + projectDir + "`\n\n")
			doc.WriteString("## MCP Handoff Prompt\n\n```text\n" + promptText + "\n```\n")
			if wErr := os.WriteFile(targetDoc, []byte(doc.String()), 0o600); wErr == nil {
				handoffFile = targetDoc
			}
		}
	}

	cliPath := FindEngineBinary(agent, req.UserHome)
	idePath := findRelayIDEBinaryOrApp(agent, req.UserHome, req.DetectedAppPath)
	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if mode == "" || mode == "auto" {
		if cliPath != "" {
			mode = "cli"
		} else if idePath != "" {
			mode = "ide"
		} else {
			mode = "cli"
		}
	}

	if mode == "ide" {
		if idePath == "" {
			return RelayLaunchResult{}, fmt.Errorf(i18n.Pick("未检测到本地 %s IDE 应用，请改用终端 CLI 或手动打开", "local %s IDE app not found; try terminal CLI or open manually"), EngineDisplayName(agent))
		}
		launcher, err := relayOpenIDEFn(ctx, agent, idePath, projectDir)
		if err != nil {
			return RelayLaunchResult{}, err
		}
		return RelayLaunchResult{
			Agent:          agent,
			AgentName:      EngineDisplayName(agent),
			Mode:           "ide",
			Launcher:       launcher,
			ProjectDir:     projectDir,
			DirCreated:     dirCreated,
			HandoffFile:    handoffFile,
			GitInitialized: gitInitialized,
			PromptFile:     promptFile,
			PromptInjected: false,
		}, nil
	}

	// CLI mode in native terminal.
	if cliPath == "" || !isRegularFile(cliPath) {
		if idePath != "" {
			launcher, err := relayOpenIDEFn(ctx, agent, idePath, projectDir)
			if err != nil {
				return RelayLaunchResult{}, err
			}
			return RelayLaunchResult{
				Agent:          agent,
				AgentName:      EngineDisplayName(agent),
				Mode:           "ide",
				Launcher:       launcher,
				ProjectDir:     projectDir,
				DirCreated:     dirCreated,
				HandoffFile:    handoffFile,
				GitInitialized: gitInitialized,
				PromptFile:     promptFile,
				PromptInjected: false,
			}, nil
		}
		return RelayLaunchResult{}, fmt.Errorf(i18n.Pick("未检测到本地 %s CLI 可执行文件，请先完成安装", "local %s CLI executable not found; please install it first"), EngineDisplayName(agent))
	}

	enrichedPATH := EnrichedPATH(cliPath, req.UserHome)
	injectPrompt := promptFile != "" && relaySupportsPromptArg(agent) && runtime.GOOS != "windows"
	var scriptBody string
	if runtime.GOOS == "windows" {
		scriptBody = BuildWindowsRelayScript(agent, cliPath, enrichedPATH, projectDir, promptFile, req.Title)
	} else {
		scriptBody = BuildPOSIXRelayScript(agent, cliPath, enrichedPATH, projectDir, promptFile, req.Title)
	}

	scriptPath := filepath.Join(tmpDir, fmt.Sprintf("launch-%s-%d%s", agent, time.Now().UnixNano(), loginScriptExtension()))
	if err := os.WriteFile(scriptPath, []byte(scriptBody), 0o700); err != nil {
		return RelayLaunchResult{}, fmt.Errorf(i18n.Pick("写入续跑启动脚本失败: %w", "failed to write relay launch script: %w"), err)
	}

	launcherName, err := relayOpenTerminalFn(ctx, scriptPath, agent, EngineDisplayName(agent))
	if err != nil {
		return RelayLaunchResult{}, err
	}
	return RelayLaunchResult{
		Agent:          agent,
		AgentName:      EngineDisplayName(agent),
		Mode:           "cli",
		Launcher:       launcherName,
		ProjectDir:     projectDir,
		DirCreated:     dirCreated,
		HandoffFile:    handoffFile,
		GitInitialized: gitInitialized,
		PromptFile:     promptFile,
		PromptInjected: injectPrompt,
		ScriptPath:     scriptPath,
	}, nil
}

// BuildPOSIXRelayScript generates a shell-safe bash script that cd's into projectDir and launches the agent.
func BuildPOSIXRelayScript(agent EngineID, binPath, enrichedPATH, projectDir, promptFile, title string) string {
	norm := NormalizeEngineID(string(agent))
	displayName := EngineDisplayName(norm)
	if displayName == "" {
		displayName = string(norm)
	}
	header := strings.TrimSpace(title)
	if header == "" {
		header = displayName
	}

	var sb strings.Builder
	sb.WriteString("#!/usr/bin/env bash\n")
	sb.WriteString("export PATH=")
	sb.WriteString(posixSingleQuote(enrichedPATH))
	sb.WriteString("\n")
	sb.WriteString("unset AGENT_FLOW_INTERNAL\n\n")
	if strings.TrimSpace(projectDir) != "" {
		sb.WriteString("cd ")
		sb.WriteString(posixSingleQuote(projectDir))
		sb.WriteString(" || exit 1\n")
		sb.WriteString("echo ")
		sb.WriteString(posixSingleQuote(i18n.Pickf("已进入工作目录: %s", "Entered workspace: %s", projectDir)))
		sb.WriteString("\n")
	}
	sb.WriteString("echo \"========================================\"\n")
	sb.WriteString("echo ")
	sb.WriteString(posixSingleQuote(i18n.Pickf(" AgentFlow · 接力续跑 (%s)", " AgentFlow - Resume Relay (%s)", displayName)))
	sb.WriteString("\n")
	sb.WriteString("echo ")
	sb.WriteString(posixSingleQuote(" " + header))
	sb.WriteString("\n")
	if strings.TrimSpace(projectDir) != "" {
		sb.WriteString("echo ")
		sb.WriteString(posixSingleQuote(i18n.Pickf(" 工作目录: %s", " Workspace: %s", projectDir)))
		sb.WriteString("\n")
	}
	if strings.TrimSpace(promptFile) != "" {
		sb.WriteString("echo ")
		sb.WriteString(posixSingleQuote(i18n.Pickf(" 提示词文件: %s（已同时复制到剪贴板）", " Prompt file: %s (also copied to clipboard)", promptFile)))
		sb.WriteString("\n")
	}
	sb.WriteString("echo \"========================================\"\n")
	sb.WriteString("echo \"\"\n\n")

	quotedBin := posixSingleQuote(binPath)
	switch norm {
	case EngineAntigravity:
		if strings.TrimSpace(projectDir) != "" {
			sb.WriteString(quotedBin + " " + posixSingleQuote(projectDir) + "\n")
		} else {
			sb.WriteString(quotedBin + "\n")
		}
	default:
		if strings.TrimSpace(promptFile) != "" && relaySupportsPromptArg(norm) {
			sb.WriteString("PROMPT_TEXT=\"$(cat " + posixSingleQuote(promptFile) + ")\"\n")
			sb.WriteString(quotedBin + " \"$PROMPT_TEXT\"\n")
		} else {
			sb.WriteString(quotedBin + "\n")
		}
	}
	sb.WriteString("\nEXIT_CODE=$?\n")
	sb.WriteString("if [ \"$EXIT_CODE\" -ne 0 ]; then\n")
	sb.WriteString("  echo \"\"\n")
	sb.WriteString("  echo ")
	sb.WriteString(posixSingleQuote(i18n.Pick("会话已结束（退出码非 0），若提示词未自动注入请直接粘贴剪贴板内容。", "Session exited non-zero; paste the copied prompt if it was not auto-injected.")))
	sb.WriteString("\n")
	sb.WriteString("  exec \"${SHELL:-/bin/bash}\" -l\n")
	sb.WriteString("fi\n")
	return sb.String()
}

// BuildWindowsRelayScript generates a safe Windows .cmd launcher script that cd's into projectDir and starts the agent.
func BuildWindowsRelayScript(agent EngineID, binPath, enrichedPATH, projectDir, promptFile, title string) string {
	norm := NormalizeEngineID(string(agent))
	displayName := EngineDisplayName(norm)
	if displayName == "" {
		displayName = string(norm)
	}

	escapeEcho := func(s string) string {
		replacer := strings.NewReplacer("^", "^^", "&", "^&", "|", "^|", "<", "^<", ">", "^>", "%", "%%")
		return replacer.Replace(strings.ReplaceAll(strings.ReplaceAll(s, "\r", " "), "\n", " "))
	}

	var sb strings.Builder
	sb.WriteString("@echo off\r\n")
	sb.WriteString("chcp 65001 >nul\r\n")
	sb.WriteString("set \"PATH=" + strings.ReplaceAll(enrichedPATH, "\"", "") + "\"\r\n")
	sb.WriteString("set \"AGENT_FLOW_INTERNAL=\"\r\n")
	if strings.TrimSpace(projectDir) != "" {
		sb.WriteString("cd /d \"" + strings.ReplaceAll(projectDir, "\"", "") + "\" || exit /b 1\r\n")
	}
	sb.WriteString("echo ========================================\r\n")
	sb.WriteString("echo  AgentFlow - Resume Relay (" + escapeEcho(displayName) + ")\r\n")
	if strings.TrimSpace(title) != "" {
		sb.WriteString("echo  " + escapeEcho(title) + "\r\n")
	}
	if strings.TrimSpace(promptFile) != "" {
		sb.WriteString("echo  Prompt file: " + escapeEcho(promptFile) + "\r\n")
		sb.WriteString("echo  (Prompt is also copied to your clipboard - press Ctrl+V if needed)\r\n")
	}
	sb.WriteString("echo ========================================\r\n")
	sb.WriteString("echo.\r\n")
	sb.WriteString("\"" + strings.ReplaceAll(binPath, "\"", "") + "\"\r\n")
	return sb.String()
}

func openRelayIDEApp(_ context.Context, agent EngineID, idePath, projectDir string) (string, error) {
	if runtime.GOOS == "darwin" && strings.HasSuffix(strings.ToLower(idePath), ".app") {
		args := []string{"-a", idePath}
		if strings.TrimSpace(projectDir) != "" {
			args = append(args, projectDir)
		}
		if err := exec.Command("open", args...).Start(); err != nil {
			return "", fmt.Errorf(i18n.Pick("启动 %s 失败: %w", "failed to open %s: %w"), filepath.Base(idePath), err)
		}
		return strings.TrimSuffix(filepath.Base(idePath), ".app"), nil
	}

	var args []string
	if strings.TrimSpace(projectDir) != "" {
		args = append(args, projectDir)
	}
	if err := exec.Command(idePath, args...).Start(); err != nil {
		return "", fmt.Errorf(i18n.Pick("启动 %s 失败: %w", "failed to launch %s: %w"), EngineDisplayName(agent), err)
	}
	return filepath.Base(idePath), nil
}

func resolveRelayPromptDir(homeDir string) string {
	trimmed := strings.TrimSpace(homeDir)
	if trimmed != "" {
		return filepath.Join(trimmed, "relay-prompts")
	}
	if resolved, err := config.HomeDir(); err == nil && resolved != "" {
		return filepath.Join(resolved, "relay-prompts")
	}
	return filepath.Join(os.TempDir(), "agent-flow-relay-prompts")
}

func sanitizeFileToken(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "share"
	}
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	out := b.String()
	if out == "" {
		return "share"
	}
	if len(out) > 48 {
		return out[:48]
	}
	return out
}

func cleanupStaleRelayFiles(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-7 * 24 * time.Hour)
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		if info.ModTime().Before(cutoff) {
			_ = os.Remove(filepath.Join(dir, e.Name()))
		}
	}
}
