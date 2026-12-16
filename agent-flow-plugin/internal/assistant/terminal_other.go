//go:build !darwin && !windows

package assistant

import (
	"context"
	"fmt"
	"os/exec"
	"syscall"

	"modelreporter/agent-flow/internal/i18n"
)

func loginScriptExtension() string {
	return ".sh"
}

func openTerminalWithScript(_ context.Context, scriptPath string, _ EngineID, loginCmd string) (string, error) {
	type termCandidate struct {
		bin  string
		args []string
	}
	candidates := []termCandidate{
		{bin: "x-terminal-emulator", args: []string{"-e", "bash", scriptPath}},
		{bin: "gnome-terminal", args: []string{"--", "bash", scriptPath}},
		{bin: "konsole", args: []string{"-e", "bash", scriptPath}},
		{bin: "xfce4-terminal", args: []string{"-e", "bash " + posixSingleQuote(scriptPath)}},
		{bin: "alacritty", args: []string{"-e", "bash", scriptPath}},
		{bin: "kitty", args: []string{"bash", scriptPath}},
		{bin: "xterm", args: []string{"-e", "bash", scriptPath}},
	}

	for _, cand := range candidates {
		path, err := exec.LookPath(cand.bin)
		if err != nil || path == "" {
			continue
		}
		cmd := exec.Command(path, cand.args...)
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		if startErr := cmd.Start(); startErr == nil {
			return cand.bin, nil
		}
	}
	return "", fmt.Errorf(i18n.Pick("未检测到可用的桌面终端程序，请手动打开终端并执行: %s", "no supported desktop terminal found; please open a terminal manually and run: %s"), loginCmd)
}
