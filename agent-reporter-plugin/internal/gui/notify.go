package gui

import (
	"bytes"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"modelreporter/agent-reporter/internal/config"
	"modelreporter/agent-reporter/internal/installer"
)

const notifyHTTPTimeout = 80 * time.Millisecond

// spawnPromptSession is replaceable in unit tests to verify fallback invocation without spawning subprocesses.
var spawnPromptSession = defaultSpawnPromptSession

// NotifyHookConsent notifies the running local GUI daemon about a pending hook session
// within <=80ms. If no local GUI daemon is reachable, it detached-spawns
// `agent-reporter prompt-session --session-key <key>` as a fallback.
func NotifyHookConsent(homeDir, sessionKey, title, projectPath string) error {
	key := strings.TrimSpace(sessionKey)
	if key == "" {
		return nil
	}

	if tryNotifyRunningGUI(homeDir, key, title, projectPath) {
		return nil
	}

	return spawnPromptSession(homeDir, key)
}

func tryNotifyRunningGUI(homeDir, sessionKey, title, projectPath string) bool {
	cfg, err := LoadGUIConfig(homeDir)
	if err != nil {
		return false
	}
	baseURL := strings.TrimRight(strings.TrimSpace(cfg.URL), "/")
	if baseURL == "" || strings.TrimSpace(cfg.Token) == "" {
		return false
	}

	payload, err := json.Marshal(map[string]string{
		"session_key":  sessionKey,
		"title":        title,
		"project_path": projectPath,
	})
	if err != nil {
		return false
	}

	req, err := http.NewRequest(http.MethodPost, baseURL+"/api/local/notify/consent", bytes.NewReader(payload))
	if err != nil {
		return false
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Local-Token", cfg.Token)

	client := &http.Client{Timeout: notifyHTTPTimeout}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	return resp.StatusCode >= 200 && resp.StatusCode < 300
}

func defaultSpawnPromptSession(homeDir, sessionKey string) error {
	exe, err := resolveCLIBinaryPath()
	if err != nil || strings.TrimSpace(exe) == "" {
		if runtime.GOOS == "windows" {
			exe = "agent-reporter.exe"
		} else {
			exe = "agent-reporter"
		}
	} else {
		exe = filepath.Clean(exe)
	}

	if runtime.GOOS == "windows" {
		for _, candidate := range []string{
			filepath.Join(filepath.Dir(exe), "agent-reporter-gui.exe"),
			installer.StableGUIBinaryPath("", homeDir),
		} {
			if info, statErr := os.Stat(candidate); statErr == nil && !info.IsDir() {
				exe = candidate
				break
			}
		}
	}

	cmd := exec.Command(exe, "prompt-session", "--session-key", sessionKey)
	if strings.TrimSpace(homeDir) != "" {
		env := os.Environ()
		env = append(env, config.EnvHome+"="+homeDir)
		cmd.Env = env
	}
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	configureDetachedCmd(cmd)
	return cmd.Start()
}
