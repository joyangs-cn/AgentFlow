package gui

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"modelreporter/agent-flow/internal/i18n"
)

// pathPickerRunner is replaceable in tests.
var pathPickerRunner = runNativePathPicker

func pickLocalPath(ctx context.Context, kind, title string) (path string, cancelled bool, err error) {
	k := strings.ToLower(strings.TrimSpace(kind))
	switch k {
	case "app", "file", "dir":
	default:
		return "", false, fmt.Errorf("unsupported picker kind %q (expected app|file|dir)", kind)
	}
	t := strings.TrimSpace(title)
	if t == "" {
		switch k {
		case "app":
			t = i18n.Pick("选择 AI 应用位置", "Select AI Application")
		case "file":
			t = i18n.Pick("选择配置文件", "Select Config File")
		case "dir":
			t = i18n.Pick("选择目录", "Select Directory")
		}
	}
	return pathPickerRunner(ctx, k, t)
}

func runNativePathPicker(ctx context.Context, kind, title string) (string, bool, error) {
	switch runtime.GOOS {
	case "windows":
		return runWindowsPathPicker(ctx, kind, title)
	case "darwin":
		return runDarwinPathPicker(ctx, kind, title)
	default:
		return runLinuxPathPicker(ctx, kind, title)
	}
}

func runWindowsPathPicker(ctx context.Context, kind, title string) (string, bool, error) {
	var script string
	if kind == "dir" {
		script = fmt.Sprintf(`
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = %s
$dlg.ShowNewFolderButton = $true
$res = $dlg.ShowDialog($owner)
$owner.Dispose()
if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) {
  Write-Output ("OK:" + $dlg.SelectedPath)
} else {
  Write-Output "CANCEL"
}
`, quotePowerShellSingle(title))
	} else {
		filter := "All Files (*.*)|*.*"
		switch kind {
		case "app":
			filter = "Applications (*.exe;*.cmd;*.bat)|*.exe;*.cmd;*.bat|All Files (*.*)|*.*"
		case "file":
			filter = "JSON Files (*.json)|*.json|All Files (*.*)|*.*"
		}
		script = fmt.Sprintf(`
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = %s
$dlg.Filter = %s
$dlg.Multiselect = $false
$res = $dlg.ShowDialog($owner)
$owner.Dispose()
if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.FileName) {
  Write-Output ("OK:" + $dlg.FileName)
} else {
  Write-Output "CANCEL"
}
`, quotePowerShellSingle(title), quotePowerShellSingle(filter))
	}

	cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-Command", script)
	configureNoWindowCmd(cmd)
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		return "", false, fmt.Errorf(i18n.Pick("打开系统选择器失败: %v (%s)", "failed to open system picker: %v (%s)"), err, strings.TrimSpace(errBuf.String()))
	}

	line := strings.TrimSpace(out.String())
	if strings.HasPrefix(line, "OK:") {
		selected := strings.TrimSpace(strings.TrimPrefix(line, "OK:"))
		if selected == "" {
			return "", true, nil
		}
		return filepath.Clean(selected), false, nil
	}
	return "", true, nil
}

func runDarwinPathPicker(ctx context.Context, kind, title string) (string, bool, error) {
	escapedTitle := escapeAppleScriptString(title)
	var script string
	if kind == "dir" {
		script = fmt.Sprintf(`POSIX path of (choose folder with prompt "%s")`, escapedTitle)
	} else {
		script = fmt.Sprintf(`POSIX path of (choose file with prompt "%s")`, escapedTitle)
	}
	cmd := exec.CommandContext(ctx, "osascript", "-e", script)
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		errText := strings.TrimSpace(errBuf.String())
		if strings.Contains(errText, "-128") || strings.Contains(strings.ToLower(errText), "cancel") {
			return "", true, nil
		}
		return "", false, fmt.Errorf(i18n.Pick("打开 Finder 选择器失败: %v (%s)", "failed to open Finder picker: %v (%s)"), err, errText)
	}
	selected := strings.TrimSpace(out.String())
	if selected == "" {
		return "", true, nil
	}
	return filepath.Clean(selected), false, nil
}

func runLinuxPathPicker(ctx context.Context, kind, title string) (string, bool, error) {
	zenityBin, err := exec.LookPath("zenity")
	if err != nil {
		return "", false, errors.New(i18n.Pick("当前桌面环境未找到 zenity 文件选择器，请直接在输入框粘贴路径", "zenity file picker was not found on this desktop; please paste the path directly"))
	}
	args := []string{"--file-selection", "--title", title}
	if kind == "dir" {
		args = append(args, "--directory")
	}
	cmd := exec.CommandContext(ctx, zenityBin, args...)
	var out bytes.Buffer
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
			return "", true, nil
		}
		return "", false, fmt.Errorf(i18n.Pick("打开文件选择器失败: %w", "failed to open file picker: %w"), err)
	}
	selected := strings.TrimSpace(out.String())
	if selected == "" {
		return "", true, nil
	}
	return filepath.Clean(selected), false, nil
}

func escapeAppleScriptString(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	return s
}
