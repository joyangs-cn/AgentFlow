//go:build windows

package assistant

import (
	"context"
	"fmt"
	"os/exec"
	"syscall"

	"modelreporter/agent-flow/internal/i18n"
)

const winCreateNewConsole = 0x00000010

func loginScriptExtension() string {
	return ".cmd"
}

func openTerminalWithScript(_ context.Context, scriptPath string, _ EngineID, loginCmd string) (string, error) {
	if wtPath, err := exec.LookPath("wt.exe"); err == nil && wtPath != "" {
		cmd := exec.Command(wtPath, "new-tab", "cmd.exe", "/K", scriptPath)
		if startErr := cmd.Start(); startErr == nil {
			return "Windows Terminal", nil
		}
	}

	cmd := exec.Command("cmd.exe", "/K", scriptPath)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: winCreateNewConsole,
	}
	if err := cmd.Start(); err == nil {
		return "Command Prompt", nil
	}
	return "", fmt.Errorf(i18n.Pick("无法自动打开 Windows 终端，请手动打开终端并执行: %s", "cannot open Windows terminal automatically; please open a terminal manually and run: %s"), loginCmd)
}
