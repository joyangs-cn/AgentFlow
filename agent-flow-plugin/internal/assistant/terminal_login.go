package assistant

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/i18n"
)

// TerminalLoginRequest configures opening a local terminal window to guide user authentication for an AI CLI.
type TerminalLoginRequest struct {
	Engine     EngineID
	BinaryPath string
	UserHome   string
	HomeDir    string
}

// TerminalLoginResult describes the launched terminal login session.
type TerminalLoginResult struct {
	Engine     EngineID `json:"engine"`
	EngineName string   `json:"engine_name"`
	LoginCmd   string   `json:"login_cmd"`
	Terminal   string   `json:"terminal"`
	ScriptPath string   `json:"script_path"`
}

// LaunchEngineLoginTerminal writes a restricted login helper script for a supported AI CLI and
// opens it in the user's native local terminal so interactive OAuth/CLI prompts can complete.
func LaunchEngineLoginTerminal(ctx context.Context, req TerminalLoginRequest) (TerminalLoginResult, error) {
	engine := NormalizeEngineID(string(req.Engine))
	if !IsValidEngine(engine) {
		return TerminalLoginResult{}, fmt.Errorf(i18n.Pick("不支持的本地引擎: %s", "unsupported local engine: %s"), req.Engine)
	}

	binPath := strings.TrimSpace(req.BinaryPath)
	if binPath == "" {
		binPath = FindEngineBinary(engine, req.UserHome)
	}
	if binPath == "" || !isRegularFile(binPath) {
		return TerminalLoginResult{}, fmt.Errorf(i18n.Pick("未检测到本地 %s CLI 可执行文件，请先完成安装", "local %s CLI executable not found; please install it first"), EngineDisplayName(engine))
	}

	loginCmd, _, _, _, ok := EngineLoginSpec(engine)
	if !ok {
		return TerminalLoginResult{}, fmt.Errorf(i18n.Pick("未找到 %s 的登录配置", "login configuration not found for %s"), EngineDisplayName(engine))
	}

	tmpDir := resolveLoginTmpDir(req.HomeDir)
	if err := os.MkdirAll(tmpDir, 0o700); err != nil {
		tmpDir = os.TempDir()
	}
	cleanupStaleLoginScripts(tmpDir)

	enrichedPATH := EnrichedPATH(binPath, req.UserHome)
	var scriptBody string
	if runtime.GOOS == "windows" {
		scriptBody = BuildWindowsLoginScript(engine, binPath, enrichedPATH)
	} else {
		scriptBody = BuildPOSIXLoginScript(engine, binPath, enrichedPATH)
	}

	scriptPath := filepath.Join(tmpDir, fmt.Sprintf("login-%s-%d%s", engine, time.Now().UnixNano(), loginScriptExtension()))
	if err := os.WriteFile(scriptPath, []byte(scriptBody), 0o700); err != nil {
		return TerminalLoginResult{}, fmt.Errorf(i18n.Pick("写入登录引导脚本失败: %w", "failed to write login helper script: %w"), err)
	}

	terminalName, err := openTerminalWithScript(ctx, scriptPath, engine, loginCmd)
	if err != nil {
		return TerminalLoginResult{}, err
	}

	return TerminalLoginResult{
		Engine:     engine,
		EngineName: EngineDisplayName(engine),
		LoginCmd:   loginCmd,
		Terminal:   terminalName,
		ScriptPath: scriptPath,
	}, nil
}

// BuildPOSIXLoginScript builds a shell-escaped bash script that launches the engine's login command.
func BuildPOSIXLoginScript(engine EngineID, binPath, enrichedPATH string) string {
	norm := NormalizeEngineID(string(engine))
	loginCmd, loginArgs, fallbackInteractive, _, _ := EngineLoginSpec(norm)
	displayName := EngineDisplayName(norm)
	if displayName == "" {
		displayName = string(norm)
	}

	var cmdParts []string
	cmdParts = append(cmdParts, posixSingleQuote(binPath))
	for _, a := range loginArgs {
		cmdParts = append(cmdParts, posixSingleQuote(a))
	}
	primaryCmd := strings.Join(cmdParts, " ")

	var sb strings.Builder
	sb.WriteString("#!/usr/bin/env bash\n")
	sb.WriteString("export PATH=")
	sb.WriteString(posixSingleQuote(enrichedPATH))
	sb.WriteString("\n")
	sb.WriteString("unset AGENT_FLOW_INTERNAL\n\n")
	sb.WriteString("echo \"========================================\"\n")
	sb.WriteString("echo ")
	sb.WriteString(posixSingleQuote(i18n.Pickf(" AgentFlow · %s 登录引导", " AgentFlow - %s Sign-In Guide", displayName)))
	sb.WriteString("\n")
	if loginCmd != "" {
		sb.WriteString("echo ")
		sb.WriteString(posixSingleQuote(i18n.Pickf(" 执行命令: %s", " Running: %s", loginCmd)))
		sb.WriteString("\n")
	}
	sb.WriteString("echo \"========================================\"\n")
	sb.WriteString("echo \"\"\n\n")
	sb.WriteString(primaryCmd)
	sb.WriteString("\n")
	sb.WriteString("rc=$?\n")
	if fallbackInteractive && len(loginArgs) > 0 {
		sb.WriteString("if [ \"$rc\" -ne 0 ]; then\n")
		sb.WriteString("  echo \"\"\n")
		sb.WriteString(i18n.Pick(
			"  echo \"登录子命令退出码为 $rc，正在启动交互模式（按提示完成登录或输入 /login）...\"\n",
			"  echo \"Login subcommand exited with code $rc, launching interactive mode (follow prompts or type /login)...\"\n",
		))
		sb.WriteString("  ")
		sb.WriteString(posixSingleQuote(binPath))
		sb.WriteString("\n")
		sb.WriteString("  rc=$?\n")
		sb.WriteString("fi\n")
	}
	sb.WriteString("\necho \"\"\n")
	sb.WriteString("if [ \"$rc\" -eq 0 ]; then\n")
	sb.WriteString(i18n.Pick(
		"  echo \"✓ 登录流程已完成，可关闭此窗口，返回 AgentFlow 点击「已完成登录，立即重试」。\"\n",
		"  echo \"✓ Sign-in finished. You can close this window and click 'I've Signed In, Retry' in AgentFlow.\"\n",
	))
	sb.WriteString("else\n")
	sb.WriteString(i18n.Pick(
		"  echo \"⚠ 命令退出码为 $rc，请检查终端提示信息；如仍未登录，可在下方手动执行登录命令。\"\n",
		"  echo \"⚠ Command exited with code $rc. Check the terminal output above; if still not signed in, run the login command manually.\"\n",
	))
	sb.WriteString("fi\n")
	sb.WriteString(i18n.Pick(
		"read -r -p \"按回车键结束...\" _ || true\n",
		"read -r -p \"Press Enter to close...\" _ || true\n",
	))
	return sb.String()
}

// BuildWindowsLoginScript builds a CRLF Windows batch script that launches the engine's login command.
func BuildWindowsLoginScript(engine EngineID, binPath, enrichedPATH string) string {
	norm := NormalizeEngineID(string(engine))
	loginCmd, loginArgs, fallbackInteractive, _, _ := EngineLoginSpec(norm)
	displayName := EngineDisplayName(norm)
	if displayName == "" {
		displayName = string(norm)
	}

	escapedBin := batchSafeToken(binPath)
	invokePrefix := ""
	lowerBin := strings.ToLower(strings.TrimSpace(binPath))
	if strings.HasSuffix(lowerBin, ".cmd") || strings.HasSuffix(lowerBin, ".bat") {
		invokePrefix = "call "
	}

	var argParts []string
	for _, a := range loginArgs {
		argParts = append(argParts, batchSafeToken(a))
	}
	primaryCmd := fmt.Sprintf(`%s"%s"`, invokePrefix, escapedBin)
	if len(argParts) > 0 {
		primaryCmd += " " + strings.Join(argParts, " ")
	}

	var lines []string
	lines = append(lines,
		"@echo off",
		"chcp 65001 >nul",
		fmt.Sprintf("title AgentFlow - %s", batchSafeText(displayName)+i18n.Pick(" 登录引导", " Sign-In Guide")),
		fmt.Sprintf(`set "PATH=%s"`, batchSafeText(enrichedPATH)),
		"set AGENT_FLOW_INTERNAL=",
		"echo ========================================",
		fmt.Sprintf("echo  AgentFlow - %s", batchSafeText(displayName)+i18n.Pick(" 登录引导", " Sign-In Guide")),
	)
	if loginCmd != "" {
		lines = append(lines, fmt.Sprintf("echo  %s%s", i18n.Pick("执行命令: ", "Running: "), batchSafeText(loginCmd)))
	}
	lines = append(lines,
		"echo ========================================",
		"echo.",
		primaryCmd,
		"set \"RC=%ERRORLEVEL%\"",
	)
	if fallbackInteractive && len(loginArgs) > 0 {
		lines = append(lines,
			"if not \"%RC%\"==\"0\" (",
			"  echo.",
			i18n.Pick(
				"  echo 登录子命令返回错误，正在启动交互界面（请按提示输入 /login 或完成授权）...",
				"  echo Login subcommand returned an error, launching interactive mode - type /login or follow prompts...",
			),
			fmt.Sprintf(`  %s"%s"`, invokePrefix, escapedBin),
			"  set \"RC=%ERRORLEVEL%\"",
			")",
		)
	}
	lines = append(lines,
		"echo.",
		"if \"%RC%\"==\"0\" (",
		i18n.Pick(
			"  echo [OK] 登录流程已完成，可关闭此窗口并返回 AgentFlow 点击「已完成登录，立即重试」。",
			"  echo [OK] Sign-in finished. Close this window and click \"I've Signed In, Retry\" in AgentFlow.",
		),
		") else (",
		i18n.Pick(
			"  echo [!] 登录命令退出码 %RC%，请参考上方提示信息排查后重试。",
			"  echo [!] Login command exited with code %RC%. Review the output above and try again.",
		),
		")",
		"pause",
	)
	return strings.Join(lines, "\r\n") + "\r\n"
}

func posixSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'"'"'`) + "'"
}

func batchSafeToken(s string) string {
	clean := strings.ReplaceAll(s, `"`, "")
	clean = strings.ReplaceAll(clean, "\r", "")
	clean = strings.ReplaceAll(clean, "\n", "")
	return strings.ReplaceAll(clean, "%", "%%")
}

func batchSafeText(s string) string {
	clean := batchSafeToken(s)
	for _, bad := range []string{"&", "|", "<", ">", "^"} {
		clean = strings.ReplaceAll(clean, bad, " ")
	}
	return clean
}

func resolveLoginTmpDir(homeDir string) string {
	if trimmed := strings.TrimSpace(homeDir); trimmed != "" {
		return filepath.Join(filepath.Clean(trimmed), "tmp")
	}
	if defHome, err := config.HomeDir(); err == nil && strings.TrimSpace(defHome) != "" {
		return filepath.Join(defHome, "tmp")
	}
	return os.TempDir()
}

func cleanupStaleLoginScripts(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-1 * time.Hour)
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if !strings.HasPrefix(name, "login-") {
			continue
		}
		info, err := entry.Info()
		if err == nil && info.ModTime().Before(cutoff) {
			_ = os.Remove(filepath.Join(dir, name))
		}
	}
}
