//go:build darwin

package assistant

import (
	"context"
	"fmt"
	"os/exec"

	"modelreporter/agent-flow/internal/i18n"
)

func loginScriptExtension() string {
	return ".command"
}

func openTerminalWithScript(_ context.Context, scriptPath string, _ EngineID, loginCmd string) (string, error) {
	// Strip quarantine if inherited so Terminal.app executes the helper script without Gatekeeper prompts.
	_ = exec.Command("xattr", "-d", "com.apple.quarantine", scriptPath).Run()

	// Use `open -a Terminal` rather than osascript to avoid TCC AppleEvents (-1743) permission issues.
	if err := exec.Command("open", "-a", "Terminal", scriptPath).Start(); err == nil {
		return "Terminal.app", nil
	}
	if err := exec.Command("open", scriptPath).Start(); err == nil {
		return "Terminal.app", nil
	}
	return "", fmt.Errorf(i18n.Pick("无法自动打开 macOS 终端，请手动打开 Terminal 并执行: %s", "cannot open macOS Terminal automatically; please open Terminal manually and run: %s"), loginCmd)
}
