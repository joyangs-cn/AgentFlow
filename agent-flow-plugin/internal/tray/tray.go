package tray

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"strings"

	"modelreporter/agent-flow/internal/i18n"
)

// Callbacks defines user actions triggered from the native system tray UI.
type Callbacks struct {
	OnOpenMain        func(tab string)
	OnOpenConsent     func(sessionKey string)
	OnSetUploadMode   func(mode string)
	OnTogglePause     func()
	OnToggleAutoStart func()
	OnQuit            func()
}

// State reflects the live status displayed by the tray icon and menu.
type State struct {
	PendingCount int
	QueueCount   int
	UploadMode   string
	Paused       bool
	AutoStart    bool
	ServerOnline bool
	Language     string
}

// Controller manages the native system tray lifecycle and window launching.
type Controller interface {
	Run(ctx context.Context) error
	UpdateState(st State)
	PopupConsent(sessionKey, title, projectPath string)
	OpenAppWindow(url string, width, height int, floating bool) error
}

// New creates a platform-specific tray Controller.
func New(localURL, localToken string, cb Callbacks) Controller {
	return newController(strings.TrimRight(strings.TrimSpace(localURL), "/"), strings.TrimSpace(localToken), cb)
}

func buildAppURL(localURL, localToken, tab, view, sessionKey string) string {
	base := strings.TrimRight(strings.TrimSpace(localURL), "/")
	if base == "" {
		return ""
	}
	u, err := url.Parse(base + "/")
	if err != nil {
		return base + "/"
	}
	q := u.Query()
	if localToken != "" {
		q.Set("token", localToken)
	}
	if view != "" {
		q.Set("view", view)
	}
	if sessionKey != "" {
		q.Set("session_key", sessionKey)
	}
	u.RawQuery = q.Encode()
	if tab != "" {
		u.Fragment = strings.TrimPrefix(tab, "#")
	}
	return u.String()
}

func buildConsentURL(localURL, localToken, sessionKey string) string {
	return buildAppURL(localURL, localToken, "", "consent", sessionKey)
}

func validateAppURL(rawURL string) (string, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", errors.New("url must not be empty")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", err
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return "", fmt.Errorf("unsupported url scheme %q", parsed.Scheme)
	}
	return trimmed, nil
}

// ConsentWindowTitle returns the localized native title for consent popups.
func ConsentWindowTitle() string {
	return i18n.Pick(consentWindowTitleZH, consentWindowTitleEN)
}

func isEnglishState(lang string) bool {
	if norm := i18n.Normalize(lang); norm != "" {
		return norm == i18n.LangEN
	}
	return i18n.IsEnglish()
}

func formatTrayTooltip(st State) string {
	en := isEnglishState(st.Language)
	status := "离线"
	if en {
		status = "Offline"
	}
	if st.ServerOnline {
		status = "在线"
		if en {
			status = "Online"
		}
	}
	if st.Paused {
		status = "已暂停"
		if en {
			status = "Paused"
		}
	}
	mode := st.UploadMode
	if mode == "" {
		mode = "ask"
	}
	if en {
		tip := fmt.Sprintf("ModelReporter (%s) · Mode:%s", status, mode)
		if st.PendingCount > 0 {
			tip += fmt.Sprintf(" · Pending:%d", st.PendingCount)
		}
		if st.QueueCount > 0 {
			tip += fmt.Sprintf(" · Queue:%d", st.QueueCount)
		}
		return tip
	}
	tip := fmt.Sprintf("ModelReporter (%s) · 策略:%s", status, mode)
	if st.PendingCount > 0 {
		tip += fmt.Sprintf(" · 待确认:%d", st.PendingCount)
	}
	if st.QueueCount > 0 {
		tip += fmt.Sprintf(" · 队列:%d", st.QueueCount)
	}
	return tip
}

func invokeOpenMain(cb Callbacks, tab string) {
	if cb.OnOpenMain != nil {
		go cb.OnOpenMain(tab)
	}
}

func invokeOpenConsent(cb Callbacks, sessionKey string) {
	if cb.OnOpenConsent != nil {
		go cb.OnOpenConsent(sessionKey)
	}
}

func invokeSetUploadMode(cb Callbacks, mode string) {
	if cb.OnSetUploadMode != nil {
		go cb.OnSetUploadMode(mode)
	}
}

func invokeTogglePause(cb Callbacks) {
	if cb.OnTogglePause != nil {
		go cb.OnTogglePause()
	}
}

func invokeToggleAutoStart(cb Callbacks) {
	if cb.OnToggleAutoStart != nil {
		go cb.OnToggleAutoStart()
	}
}

func invokeQuit(cb Callbacks) {
	if cb.OnQuit != nil {
		go cb.OnQuit()
	}
}
