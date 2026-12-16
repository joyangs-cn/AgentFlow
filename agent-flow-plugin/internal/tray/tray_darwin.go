//go:build darwin

package tray

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"modelreporter/agent-flow/internal/i18n"
)

type darwinController struct {
	localURL   string
	localToken string
	cb         Callbacks

	mu        sync.Mutex
	state     State
	appProc   *exec.Cmd
	appExited chan struct{}
}

func newController(localURL, localToken string, cb Callbacks) Controller {
	return &darwinController{
		localURL:   localURL,
		localToken: localToken,
		cb:         cb,
	}
}

func (c *darwinController) Run(ctx context.Context) error {
	binPath := findMacOSAppBinary()
	if binPath != "" && !isMacOSAppRunning() {
		args := []string{}
		if c.localURL != "" {
			args = append(args, "--url", c.localURL)
		}
		if c.localToken != "" {
			args = append(args, "--token", c.localToken)
		}
		cmd := exec.Command(binPath, args...)
		if pref := i18n.ConfiguredLanguage(); pref != "" {
			cmd.Env = append(os.Environ(), "MODEL_REPORTER_LANG="+pref)
		}
		if err := cmd.Start(); err == nil {
			exited := make(chan struct{})
			c.mu.Lock()
			c.appProc = cmd
			c.appExited = exited
			c.mu.Unlock()
			go func() {
				_ = cmd.Wait()
				close(exited)
				invokeQuit(c.cb)
			}()
		}
	}

	c.mu.Lock()
	exited := c.appExited
	c.mu.Unlock()

	if exited != nil {
		select {
		case <-ctx.Done():
			c.terminateAppProc()
		case <-exited:
		}
		return nil
	}

	<-ctx.Done()
	return nil
}

func (c *darwinController) terminateAppProc() {
	c.mu.Lock()
	cmd := c.appProc
	c.mu.Unlock()
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Signal(os.Interrupt)
	}
}

func (c *darwinController) UpdateState(st State) {
	c.mu.Lock()
	c.state = st
	c.mu.Unlock()
}

func (c *darwinController) PopupConsent(sessionKey, title, projectPath string) {
	// If the native macOS menu bar app is running, it subscribes to SSE and presents
	// the floating NSPanel itself; avoid opening a duplicate browser window.
	if isMacOSAppRunning() {
		return
	}

	displayTitle := strings.TrimSpace(title)
	if displayTitle == "" {
		displayTitle = i18n.Pick("新 AI 会话待确认上传", "New AI session waiting for upload consent")
	}
	subtitle := filepath.Base(strings.TrimSpace(projectPath))
	if subtitle == "." || subtitle == "/" {
		subtitle = ""
	}
	script := fmt.Sprintf(
		`display notification %s with title "AgentFlow" subtitle %s`,
		strconv.Quote(displayTitle),
		strconv.Quote(subtitle),
	)
	_ = exec.Command("osascript", "-e", script).Start()

	if consentURL := buildConsentURL(c.localURL, c.localToken, sessionKey); consentURL != "" {
		_ = c.OpenAppWindow(consentURL, 470, 390, true)
	}
}

func (c *darwinController) OpenAppWindow(targetURL string, width, height int, floating bool) error {
	validURL, err := validateAppURL(targetURL)
	if err != nil {
		return err
	}
	if width <= 0 {
		width = 1120
	}
	if height <= 0 {
		height = 760
	}

	chromeBrowsers := []string{
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
		"/Applications/Chromium.app/Contents/MacOS/Chromium",
	}
	for _, bin := range chromeBrowsers {
		if info, err := os.Stat(bin); err == nil && !info.IsDir() {
			args := []string{
				"--app=" + validURL,
				fmt.Sprintf("--window-size=%d,%d", width, height),
			}
			if floating {
				args = append(args, "--new-window")
			}
			cmd := exec.Command(bin, args...)
			if err := cmd.Start(); err == nil {
				go func() { _ = cmd.Wait() }()
				return nil
			}
		}
	}

	cmd := exec.Command("open", validURL)
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

func findMacOSAppBinary() string {
	candidates := []string{}
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		candidates = append(candidates,
			filepath.Join(exeDir, "AgentFlow"),
			filepath.Join(exeDir, "AgentFlow.app", "Contents", "MacOS", "AgentFlow"),
			filepath.Join(exeDir, "..", "macos", "AgentFlow.app", "Contents", "MacOS", "AgentFlow"),
		)
	}
	if home, err := os.UserHomeDir(); err == nil {
		candidates = append(candidates,
			filepath.Join(home, "Applications", "AgentFlow.app", "Contents", "MacOS", "AgentFlow"),
		)
	}
	candidates = append(candidates, "/Applications/AgentFlow.app/Contents/MacOS/AgentFlow")

	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && !info.IsDir() {
			return c
		}
	}
	return ""
}

func isMacOSAppRunning() bool {
	if exe, err := os.Executable(); err == nil {
		// If we were launched from inside AgentFlow.app/Contents/MacOS, check parent process.
		sibling := filepath.Join(filepath.Dir(exe), "AgentFlow")
		if info, statErr := os.Stat(sibling); statErr == nil && !info.IsDir() {
			out, cmdErr := exec.Command("ps", "-p", strconv.Itoa(os.Getppid()), "-o", "comm=").Output()
			if cmdErr == nil && strings.Contains(string(out), "AgentFlow") {
				return true
			}
		}
	}
	err := exec.Command("pgrep", "-x", "AgentFlow").Run()
	return err == nil
}
