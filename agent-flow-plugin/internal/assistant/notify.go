package assistant

import (
	"fmt"
	"os/exec"
	"runtime"
	"strconv"
	"strings"

	"modelreporter/agent-flow/internal/i18n"
)

var notifyDesktopFunc = defaultNotifyDesktop

// NotifyDesktop sends a best-effort non-blocking desktop notification.
func NotifyDesktop(title, subtitle, body string) {
	if notifyDesktopFunc != nil {
		notifyDesktopFunc(title, subtitle, body)
	}
}

func defaultNotifyDesktop(title, subtitle, body string) {
	t := strings.TrimSpace(title)
	if t == "" {
		t = i18n.Pick("AgentFlow AI 助手", "AgentFlow AI Assistant")
	}
	sub := strings.TrimSpace(subtitle)
	msg := strings.TrimSpace(body)

	switch runtime.GOOS {
	case "darwin":
		script := fmt.Sprintf(
			`display notification %s with title %s subtitle %s`,
			strconv.Quote(msg),
			strconv.Quote(t),
			strconv.Quote(sub),
		)
		cmd := exec.Command("osascript", "-e", script)
		_ = cmd.Start()
		go func() {
			if cmd.Process != nil {
				_ = cmd.Wait()
			}
		}()

	case "linux":
		if _, err := exec.LookPath("notify-send"); err == nil {
			summary := t
			if sub != "" {
				summary = t + " · " + sub
			}
			cmd := exec.Command("notify-send", summary, msg)
			_ = cmd.Start()
			go func() {
				if cmd.Process != nil {
					_ = cmd.Wait()
				}
			}()
		}

	case "windows":
		// Best-effort non-blocking Windows balloon/toast notification via PowerShell.
		psTitle := escapePSString(t)
		psBody := escapePSString(strings.TrimSpace(sub + " " + msg))
		script := fmt.Sprintf(
			`Add-Type -AssemblyName System.Windows.Forms; $n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(5000, '%s', '%s', [System.Windows.Forms.ToolTipIcon]::Info); Start-Sleep -Milliseconds 300; $n.Dispose()`,
			psTitle, psBody,
		)
		cmd := exec.Command("powershell", "-NoProfile", "-WindowStyle", "Hidden", "-Command", script)
		configureNoWindowCmd(cmd)
		_ = cmd.Start()
		go func() {
			if cmd.Process != nil {
				_ = cmd.Wait()
			}
		}()
	}
}

func escapePSString(s string) string {
	return strings.ReplaceAll(strings.TrimSpace(s), "'", "''")
}
