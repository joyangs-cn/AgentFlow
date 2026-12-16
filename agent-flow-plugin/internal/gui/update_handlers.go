package gui

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"

	"modelreporter/agent-flow/internal/authcli"
	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/i18n"
	"modelreporter/agent-flow/internal/updater"
)

type updateManager struct {
	srv *Server

	mu         sync.Mutex
	inProgress bool
	progress   updater.UpdateProgress
	lastCheck  *updater.DesktopCheckResult
	httpClient *http.Client
}

func newUpdateManager(srv *Server) *updateManager {
	return &updateManager{
		srv: srv,
		progress: updater.UpdateProgress{
			Status: "idle",
		},
	}
}

func (um *updateManager) snapshot() (bool, updater.UpdateProgress, *updater.DesktopCheckResult) {
	um.mu.Lock()
	defer um.mu.Unlock()
	var chk *updater.DesktopCheckResult
	if um.lastCheck != nil {
		cp := *um.lastCheck
		chk = &cp
	}
	return um.inProgress, um.progress, chk
}

func (um *updateManager) setProgress(p updater.UpdateProgress) {
	um.mu.Lock()
	um.progress = p
	um.mu.Unlock()
}

type releaseNoteHighlight struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type releaseNoteItem struct {
	Version    string                 `json:"version"`
	Date       string                 `json:"date"`
	Tag        string                 `json:"tag"`
	Summary    string                 `json:"summary"`
	Highlights []releaseNoteHighlight `json:"highlights"`
}

func normalizeReleaseVersion(v string) string {
	return strings.TrimPrefix(strings.ToLower(strings.TrimSpace(v)), "v")
}

func fetchMatchingReleaseNote(ctx context.Context, client *http.Client, serverURL, targetVersion string) *releaseNoteItem {
	base := strings.TrimRight(strings.TrimSpace(serverURL), "/")
	targetNorm := normalizeReleaseVersion(targetVersion)
	if base == "" || targetNorm == "" {
		return nil
	}
	if client == nil {
		client = &http.Client{Timeout: 3 * time.Second}
	}
	reqCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, base+"/api/release-notes", nil)
	if err != nil {
		return nil
	}
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}

	var payload struct {
		Releases []releaseNoteItem `json:"releases"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return nil
	}
	for i := range payload.Releases {
		item := payload.Releases[i]
		if normalizeReleaseVersion(item.Version) == targetNorm || normalizeReleaseVersion(item.Tag) == targetNorm {
			return &item
		}
	}
	return nil
}

func (s *Server) handleUpdateCheck(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if s.updater == nil {
		writeError(w, http.StatusInternalServerError, "updater unavailable")
		return
	}

	cfg, _ := config.LoadFrom(s.homeDir)
	serverURL := strings.TrimSpace(cfg.ServerURL)
	if serverURL == "" {
		serverURL = config.DefaultServerURL
	}

	check, err := updater.CheckDesktopUpdate(r.Context(), updater.DesktopCheckOptions{
		ServerURL:      serverURL,
		CurrentVersion: s.version,
		HTTPClient:     s.updater.httpClient,
	})
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}

	targetVer := check.CurrentVersion
	if check.HasUpdate && strings.TrimSpace(check.RemoteVersion) != "" {
		targetVer = check.RemoteVersion
	}
	releaseNotes := fetchMatchingReleaseNote(r.Context(), s.updater.httpClient, serverURL, targetVer)

	s.updater.mu.Lock()
	s.updater.lastCheck = &check
	inProg := s.updater.inProgress
	prog := s.updater.progress
	s.updater.mu.Unlock()

	resp := map[string]any{
		"ok":          true,
		"check":       check,
		"in_progress": inProg,
		"progress":    prog,
	}
	if releaseNotes != nil {
		resp["release_notes"] = releaseNotes
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleUpdateApply(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if s.updater == nil {
		writeError(w, http.StatusInternalServerError, "updater unavailable")
		return
	}

	var body struct {
		Force bool `json:"force"`
	}
	_ = decodeJSONBody(r, &body)

	s.updater.mu.Lock()
	if s.updater.inProgress {
		prog := s.updater.progress
		s.updater.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":          true,
			"started":     false,
			"in_progress": true,
			"progress":    prog,
		})
		return
	}
	s.updater.inProgress = true
	s.updater.progress = updater.UpdateProgress{
		Status:  "checking",
		Percent: 0,
		Message: i18n.Pick("正在准备更新...", "Preparing update..."),
	}
	httpClient := s.updater.httpClient
	s.updater.mu.Unlock()

	cfg, _ := config.LoadFrom(s.homeDir)
	serverURL := strings.TrimSpace(cfg.ServerURL)
	if serverURL == "" {
		serverURL = config.DefaultServerURL
	}

	go func(force bool, srvURL string, client *http.Client) {
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Minute)
		defer cancel()

		res, err := updater.ApplyDesktopUpdate(ctx, updater.DesktopApplyOptions{
			ServerURL:      srvURL,
			CurrentVersion: s.version,
			UserHome:       s.userHome,
			HomeDir:        s.homeDir,
			Force:          force,
			HTTPClient:     client,
			OnProgress: func(p updater.UpdateProgress) {
				s.updater.setProgress(p)
				s.Broadcast("app_update_progress", p)
			},
		})

		s.updater.mu.Lock()
		s.updater.inProgress = false
		if res.Check.Platform != "" {
			chk := res.Check
			s.updater.lastCheck = &chk
		}
		if err != nil {
			errProg := updater.UpdateProgress{
				Status:        "error",
				Error:         err.Error(),
				Message:       err.Error(),
				RemoteVersion: res.Check.RemoteVersion,
			}
			s.updater.progress = errProg
			s.updater.mu.Unlock()
			s.Broadcast("app_update_progress", errProg)
			return
		}
		s.updater.mu.Unlock()

		if res.Restarting && !res.ManualInstallOpened && s.onQuit != nil {
			onQuit := s.onQuit
			time.Sleep(450 * time.Millisecond)
			onQuit()
		}
	}(body.Force, serverURL, httpClient)

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"started":     true,
		"in_progress": true,
	})
}

func (s *Server) handleUpdateOpenDownload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		URL string `json:"url"`
	}
	_ = decodeJSONBody(r, &body)

	targetURL := strings.TrimSpace(body.URL)
	if targetURL == "" && s.updater != nil {
		_, _, chk := s.updater.snapshot()
		if chk != nil {
			targetURL = chk.DownloadURL
		}
	}
	if targetURL == "" {
		cfg, _ := config.LoadFrom(s.homeDir)
		base := strings.TrimRight(strings.TrimSpace(cfg.ServerURL), "/")
		if base == "" {
			base = config.DefaultServerURL
		}
		targetURL = base
	}
	openFn := s.openBrowser
	if openFn == nil {
		openFn = authcli.OpenSystemBrowser
	}
	if err := openFn(targetURL); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "url": targetURL})
}
