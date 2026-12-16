//go:build !windows && !darwin

package tray

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"

	"modelreporter/agent-flow/internal/i18n"
)

type otherController struct {
	localURL   string
	localToken string
	cb         Callbacks

	mu    sync.Mutex
	state State
}

func newController(localURL, localToken string, cb Callbacks) Controller {
	return &otherController{
		localURL:   localURL,
		localToken: localToken,
		cb:         cb,
	}
}

func (c *otherController) Run(ctx context.Context) error {
	<-ctx.Done()
	return nil
}

func (c *otherController) UpdateState(st State) {
	c.mu.Lock()
	c.state = st
	c.mu.Unlock()
}

func (c *otherController) PopupConsent(sessionKey, title, projectPath string) {
	if os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" {
		return
	}
	if notifySend, err := exec.LookPath("notify-send"); err == nil {
		body := strings.TrimSpace(title)
		if projectPath != "" {
			if body != "" {
				body += " · " + filepath.Base(projectPath)
			} else {
				body = filepath.Base(projectPath)
			}
		}
		if body == "" {
			body = i18n.Pick("新 AI 会话待确认上传", "New AI session waiting for upload consent")
		}
		cmd := exec.Command(notifySend, "AgentFlow", body)
		if err := cmd.Start(); err == nil {
			go func() { _ = cmd.Wait() }()
		}
	}
	if consentURL := buildConsentURL(c.localURL, c.localToken, sessionKey); consentURL != "" {
		_ = c.OpenAppWindow(consentURL, 470, 390, true)
	}
}

func (c *otherController) OpenAppWindow(targetURL string, width, height int, _ bool) error {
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

	for _, name := range []string{"google-chrome", "chromium", "chromium-browser", "microsoft-edge"} {
		if bin, err := exec.LookPath(name); err == nil {
			cmd := exec.Command(bin, "--app="+validURL, fmt.Sprintf("--window-size=%d,%d", width, height))
			if err := cmd.Start(); err == nil {
				go func() { _ = cmd.Wait() }()
				return nil
			}
		}
	}

	xdgOpen, err := exec.LookPath("xdg-open")
	if err != nil {
		return err
	}
	cmd := exec.Command(xdgOpen, validURL)
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}
